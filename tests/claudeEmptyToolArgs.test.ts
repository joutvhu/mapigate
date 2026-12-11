import test from "node:test";
import assert from "node:assert/strict";
import { AnthropicAdapter } from "../src/core/adapters/anthropicAdapter.js";
import { pipeSseStream } from "../src/server/proxy/streaming/sseStreamer.js";
import { pipeBedrockEventStream } from "../src/server/proxy/streaming/bedrockStreamer.js";
import { buildEventStreamFrame } from "../src/mitm/handlers/kiro/state.js";
import type { IProvider, ProviderRequestContext } from "../src/providers/core/types.js";

type ClientFormat = "openai" | "responses" | "anthropic";
type ClaudeEvent = Record<string, any>;

const toolStart = (index: number, id: string, name: string, input: unknown = {}) => ({
  type: "content_block_start",
  index,
  content_block: { type: "tool_use", id, name, input },
});
const toolDelta = (index: number, partial_json: string) => ({
  type: "content_block_delta",
  index,
  delta: { type: "input_json_delta", partial_json },
});
const stop = (index: number) => ({ type: "content_block_stop", index });
const end = [
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
  { type: "message_stop" },
];
const emptyTool = [toolStart(2, "toolu_ping", "ping"), stop(2), ...end];
const interleaved = [
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "first" } },
  stop(0),
  toolStart(2, "toolu_ping", "ping"),
  toolStart(4, "toolu_read", "read"),
  toolDelta(4, '{"path":'),
  stop(2),
  stop(2),
  stop(99),
  toolDelta(4, '"a.txt"}'),
  stop(4),
  ...end,
];

function mockResponse() {
  return {
    chunks: [] as string[],
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {},
    flushHeaders() { this.headersSent = true; },
    write(data: string) { this.headersSent = true; this.chunks.push(data); return true; },
    end() { this.writableEnded = true; },
    once() {},
    removeListener() {},
  };
}

const provider: IProvider = {
  id: "test",
  name: "Test",
  buildUrl: () => "http://test",
  buildHeaders: () => ({}),
  transformRequestBody: (context) => context.body,
};

function contextFor(clientFormat: ClientFormat, res: ReturnType<typeof mockResponse>): ProviderRequestContext {
  return {
    req: { body: { tools: [] } } as any,
    res: res as any,
    targetModel: "claude-test",
    clientFormat,
    targetFormat: "claude",
    body: { stream: true },
    is1mContext: false,
    reqTag: "TEST",
    requestId: "claude-empty-tool",
    startTime: Date.now(),
    clientTool: "test",
    rawModel: "claude-test",
    rtkStats: { compressedTokens: 0, tokensSaved: 0 },
  };
}

function sseInput(events: ClaudeEvent[]): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

async function runSse(clientFormat: ClientFormat, events: ClaudeEvent[]) {
  const res = mockResponse();
  await pipeSseStream(new Response(sseInput(events)), res as any, contextFor(clientFormat, res), provider);
  return res;
}

async function runBedrock(clientFormat: ClientFormat, events: ClaudeEvent[]) {
  const res = mockResponse();
  const frames = events.map((event) => buildEventStreamFrame("chunk", {
    bytes: Buffer.from(JSON.stringify(event)).toString("base64"),
  }));
  await pipeBedrockEventStream(new Response(Buffer.concat(frames)), res as any, contextFor(clientFormat, res), provider);
  return res;
}

function payloads(chunks: string[]): any[] {
  return chunks.join("").split("\n")
    .filter((line) => line.startsWith("data:") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(5).trim()));
}

function openAiCalls(chunks: string[]) {
  const calls = new Map<number, { id: string; name: string; arguments: string; fragments: string[] }>();
  for (const chunk of payloads(chunks)) {
    for (const call of chunk.choices?.[0]?.delta?.tool_calls ?? []) {
      const entry = calls.get(call.index) ?? { id: "", name: "", arguments: "", fragments: [] };
      if (call.id) entry.id = call.id;
      if (call.function?.name) entry.name = call.function.name;
      if (typeof call.function?.arguments === "string") {
        entry.arguments += call.function.arguments;
        if (call.function.arguments) entry.fragments.push(call.function.arguments);
      }
      calls.set(call.index, entry);
    }
  }
  return [...calls.values()];
}

function responseCalls(chunks: string[]) {
  return payloads(chunks).find((event) => event.type === "response.completed")?.response.output
    .filter((item: any) => item.type === "function_call");
}

function checkEmptyOpenAi(chunks: string[]) {
  const calls = openAiCalls(chunks);
  assert.deepEqual(calls, [{ id: "toolu_ping", name: "ping", arguments: "{}", fragments: ["{}"] }]);
  assert.deepEqual(JSON.parse(calls[0].arguments), {});
  assert.ok(chunks.join("").includes("data: [DONE]"));
}

function checkEmptyResponses(chunks: string[]) {
  const events = payloads(chunks);
  assert.deepEqual(responseCalls(chunks).map((call: any) => [call.call_id, call.name, call.arguments]), [
    ["toolu_ping", "ping", "{}"],
  ]);
  const argsDeltas = events.filter((event) => event.type === "response.function_call_arguments.delta");
  assert.deepEqual(argsDeltas.map((event) => event.delta), ["{}"]);
  const done = events.find((event) => event.type === "response.function_call_arguments.done");
  assert.equal(done.arguments, "{}");
}

test("Claude adapter emits empty arguments only when an empty tool block stops", () => {
  const state = AnthropicAdapter.createAnthropicToOpenAiState();
  const requestId = "empty-adapter";
  const start = AnthropicAdapter.anthropicChunkToOpenAiEvent(toolStart(2, "toolu_ping", "ping"), requestId, state);
  assert.equal(openAiCalls(start)[0].arguments, "");
  assert.deepEqual(AnthropicAdapter.anthropicChunkToOpenAiEvent(stop(0), requestId, state), []);
  const stopped = AnthropicAdapter.anthropicChunkToOpenAiEvent(stop(2), requestId, state);
  assert.equal(openAiCalls([...start, ...stopped])[0].arguments, "{}");
  assert.deepEqual(AnthropicAdapter.anthropicChunkToOpenAiEvent(stop(2), requestId, state), []);
});

test("Claude adapter tracks omitted input and empty deltas across independent streams", () => {
  const start = toolStart(0, "toolu_ping", "ping");
  delete (start.content_block as Partial<typeof start.content_block>).input;
  const empty = [start, toolDelta(0, ""), stop(0)];
  const populated = [toolStart(0, "toolu_read", "read"), toolDelta(0, '{"path":"a"}'), stop(0)];
  const chunksA: string[] = [];
  const chunksB: string[] = [];
  for (let i = 0; i < empty.length; i++) {
    chunksA.push(...AnthropicAdapter.anthropicChunkToOpenAiEvent(empty[i], "implicit-empty"));
    chunksB.push(...AnthropicAdapter.anthropicChunkToOpenAiEvent(populated[i], "implicit-input"));
  }
  assert.deepEqual(openAiCalls(chunksA).map((call) => call.arguments), ["{}"]);
  assert.deepEqual(openAiCalls(chunksB).map((call) => call.arguments), ['{"path":"a"}']);
  AnthropicAdapter.anthropicChunkToOpenAiEvent({ type: "message_stop" }, "implicit-empty");
  AnthropicAdapter.anthropicChunkToOpenAiEvent({ type: "message_stop" }, "implicit-input");
});

test("Claude SSE to OpenAI delivers parseable empty tool arguments", async () => {
  checkEmptyOpenAi((await runSse("openai", emptyTool)).chunks);
});

test("Claude SSE to Responses emits empty argument delta and consistent completion", async () => {
  checkEmptyResponses((await runSse("responses", emptyTool)).chunks);
});

test("Claude SSE to OpenAI preserves interleaved tool identity, text and argument fragments", async () => {
  const chunks = (await runSse("openai", interleaved)).chunks;
  assert.deepEqual(openAiCalls(chunks), [
    { id: "toolu_ping", name: "ping", arguments: "{}", fragments: ["{}"] },
    { id: "toolu_read", name: "read", arguments: '{"path":"a.txt"}', fragments: ['{"path":', '"a.txt"}'] },
  ]);
  const events = payloads(chunks);
  assert.equal(events[0].choices[0].delta.content, "first");
  assert.equal(events.at(-1).choices[0].finish_reason, "tool_calls");
});

test("Claude SSE to Responses preserves interleaved tool identity, arguments and order", async () => {
  const chunks = (await runSse("responses", interleaved)).chunks;
  const calls = responseCalls(chunks);
  assert.deepEqual(calls.map((call: any) => [call.call_id, call.name, call.arguments]), [
    ["toolu_ping", "ping", "{}"],
    ["toolu_read", "read", '{"path":"a.txt"}'],
  ]);
  const events = payloads(chunks);
  assert.deepEqual(events.filter((event) => event.type === "response.function_call_arguments.delta")
    .map((event) => [event.item_id, event.delta]), [
      ["fc_toolu_read", '{"path":'],
      ["fc_toolu_ping", "{}"],
      ["fc_toolu_read", '"a.txt"}'],
    ]);
  assert.equal(events.find((event) => event.type === "response.output_text.delta").delta, "first");
});

test("Claude tool blocks with real or incomplete input never gain synthetic empty arguments", () => {
  const state = AnthropicAdapter.createAnthropicToOpenAiState();
  const requestId = "nonempty-adapter";
  const events = [
    toolStart(1, "toolu_input", "provided", { value: 1 }), stop(1),
    toolStart(2, "toolu_partial", "partial"), toolDelta(2, '{"value":'), stop(2),
    toolStart(3, "toolu_null", "unknown", null), stop(3),
  ];
  const chunks = events.flatMap((event) => AnthropicAdapter.anthropicChunkToOpenAiEvent(event, requestId, state));
  assert.deepEqual(openAiCalls(chunks).map((call) => call.arguments), ["", '{"value":', ""]);
});

test("Native Anthropic SSE passes Claude events through without synthetic deltas", async () => {
  const chunks = (await runSse("anthropic", interleaved)).chunks;
  assert.deepEqual(payloads(chunks), interleaved);
});

test("Bedrock Claude stream shares empty tool handling for OpenAI and Responses", async () => {
  checkEmptyOpenAi((await runBedrock("openai", emptyTool)).chunks);
  checkEmptyResponses((await runBedrock("responses", emptyTool)).chunks);
});

test("Bedrock native Anthropic stream passes Claude events through unchanged", async () => {
  const chunks = (await runBedrock("anthropic", interleaved)).chunks;
  assert.deepEqual(payloads(chunks), interleaved);
});

test("Claude initial stream errors retain fallback status and produce no tool arguments", async () => {
  for (const format of ["openai", "responses", "anthropic"] as const) {
    const res = mockResponse();
    const upstream = new Response(sseInput([{ type: "error", error: { type: "rate_limit_error", message: "rate limit" } }]));
    await assert.rejects(
      pipeSseStream(upstream, res as any, contextFor(format, res), provider),
      (error: any) => error.status === 429
    );
    assert.equal(res.headersSent, false);
    assert.deepEqual(res.chunks, []);
  }
});

test("Claude interrupted tool streams do not synthesize arguments without a block stop", async () => {
  for (const format of ["openai", "responses", "anthropic"] as const) {
    const res = mockResponse();
    let first = true;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (first) {
          first = false;
          controller.enqueue(new TextEncoder().encode(sseInput([toolStart(2, "toolu_ping", "ping")])));
        } else {
          controller.error(new Error("upstream interrupted"));
        }
      },
    });
    await assert.rejects(pipeSseStream(new Response(stream), res as any, contextFor(format, res), provider), /upstream interrupted/);
    assert.equal(res.writableEnded, false);
    assert.ok(!res.chunks.join("").includes('"arguments":"{}"'));
    assert.ok(!res.chunks.join("").includes('"partial_json":"{}"'));
    assert.ok(!res.chunks.join("").includes("response.completed"));
  }
});
