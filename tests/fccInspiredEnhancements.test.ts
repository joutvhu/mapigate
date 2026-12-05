import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  OutputCapMemory,
  parseOutputTokenCap,
  proposeRequestCorrection,
  isRateLimitOrQuotaError,
} from "../src/core/resilience/index.js";
import {
  translateToolSchemaPatterns,
  translateSchemaRegexPattern,
} from "../src/core/adapters/helpers/toolSchemaNormalize.js";
import { NvidiaProvider } from "../src/providers/catalog/nvidia/provider.js";
import { KimiProvider } from "../src/providers/runtime/kimi/provider.js";
import { MimoProvider } from "../src/providers/runtime/mimo/provider.js";
import { toolSchemaMap, extractToolNames } from "../src/core/adapters/helpers/toolArgsRepair.js";
import { translateAnthropicToOpenAi } from "../src/core/adapters/anthropic/requestAnthropicToOpenAi.js";
import { convertResponsesApiFormat } from "../src/core/adapters/responsesAdapter.js";
import { OrderedToolCallBuffer } from "../src/server/proxy/streaming/orderedToolCallBuffer.js";
import { pipeSseStream } from "../src/server/proxy/streaming/sseStreamer.js";
import {
  atomicWriteFileSync,
  readJsonForUpdate,
  stripJsonCommentsAndTrailingCommas,
} from "../src/cli/tools/helpers.js";
import { claudeHandler, claudePath, claudeStatePath } from "../src/cli/tools/definitions/claude/configurator.js";
import type { IProvider, ProviderRequestContext } from "../src/providers/core/types.js";

test("RequestCorrector - parses output token caps and clamps thinking.budget_tokens safely", () => {
  assert.equal(
    parseOutputTokenCap(
      400,
      JSON.stringify({
        error: {
          message: "max_completion_tokens must be less than or equal to 40960",
          param: "max_completion_tokens",
        },
      })
    ),
    40960
  );
  assert.equal(
    parseOutputTokenCap(400, "range of max_tokens should be [1, 8192]"),
    8192
  );
  // Ignores unrelated numeric bounds not bound to output token fields
  assert.equal(
    parseOutputTokenCap(400, "top_k must be less than or equal to 40"),
    null
  );

  const memory = new OutputCapMemory();
  memory.recordCap("groq", "qwen-32b", 8192);
  const body: any = {
    model: "qwen-32b",
    max_tokens: 32000,
    thinking: { type: "enabled", budget_tokens: 16000 },
  };
  assert.equal(memory.clampBody("groq", "qwen-32b", body), true);
  assert.equal(body.max_tokens, 8192);
  assert.equal(body.thinking.budget_tokens, 7168);

  // Verify cap < 2048 removes thinking instead of setting invalid budget_tokens < 1024
  const lowCapBody: any = {
    model: "qwen-32b",
    max_tokens: 4096,
    thinking: { type: "enabled", budget_tokens: 2048 },
  };
  memory.clampBody("groq", "qwen-32b", lowCapBody, 1500);
  assert.equal(lowCapBody.max_tokens, 1500);
  assert.equal("thinking" in lowCapBody, false);
});

test("RequestCorrector - strict reasoning matching and tool_calls[].id cascade", () => {
  // Must NOT falsely strip `reasoning` when error refers to `reasoning_content` or `reasoning block`
  const falseMatch1 = proposeRequestCorrection({
    providerId: "openrouter",
    model: "m1",
    status: 400,
    errorText: "Invalid message: missing reasoning_content in assistant turn",
    sentBody: { model: "m1", reasoning: { effort: "high" } },
    usedSteps: new Set(),
  });
  assert.equal(falseMatch1, null);

  const falseMatch2 = proposeRequestCorrection({
    providerId: "openrouter",
    model: "m1",
    status: 400,
    errorText: "Invalid reasoning block in messages[0]",
    sentBody: { model: "m1", reasoning: { effort: "high" } },
    usedSteps: new Set(),
  });
  assert.equal(falseMatch2, null);

  // Repairs invalid tool_calls[].id and cascades to tool_call_id
  const toolHistory = proposeRequestCorrection({
    providerId: "openai",
    model: "m1",
    status: 400,
    errorText: "Invalid messages[1].id: must contain only letters, digits, '-' or '_'",
    sentBody: {
      model: "m1",
      messages: [
        { role: "assistant", tool_calls: [{ id: "bad/tc:1", type: "function", function: { name: "f", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "bad/tc:1", content: "ok" },
      ],
    },
    usedSteps: new Set(),
  });
  assert.equal(toolHistory?.step, "history_record");
  const newId = toolHistory!.body.messages[0].tool_calls[0].id;
  assert.match(newId, /^rs_[a-f0-9]{24}$/);
  assert.equal(toolHistory!.body.messages[1].tool_call_id, newId);
});

test("pipeSseStream + NvidiaProvider - restores split '_mpg_arg_type' across sealed chunks and preserves chunk metadata", async () => {
  const provider = new NvidiaProvider();
  const chunks: string[] = [];
  const mockRes: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {
      this.headersSent = true;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(data: string) {
      this.headersSent = true;
      chunks.push(data);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    once() {},
    removeListener() {},
  };

  const context: any = {
    req: { body: { tools: [] } },
    res: mockRes,
    targetModel: "meta/llama-3.3-70b-instruct",
    clientFormat: "openai",
    targetFormat: "openai",
    body: {
      model: "meta/llama-3.3-70b-instruct",
      stream: true,
      tools: [
        {
          type: "function",
          function: {
            name: "search_tool",
            parameters: {
              type: "object",
              properties: { type: { type: "string" } },
            },
          },
        },
      ],
    },
    is1mContext: false,
    reqTag: "TEST",
    requestId: "req-nim-split",
    startTime: Date.now(),
    clientTool: "test",
    rawModel: "meta/llama-3.3-70b-instruct",
    rtkStats: { compressedTokens: 0, tokensSaved: 0 },
  };
  context.body = provider.transformRequestBody(context);

  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode(
          'data: {"id":"chatcmpl-orig","created":1700000,"model":"meta/llama-3.3-70b-instruct","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"search_tool","arguments":"{\\"_mpg_arg"}}]},"finish_reason":null}]}\n\n'
        )
      );
      controller.enqueue(
        enc.encode(
          'data: {"id":"chatcmpl-orig","created":1700000,"model":"meta/llama-3.3-70b-instruct","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"_type\\":\\"file\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n'
        )
      );
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  await pipeSseStream(new Response(stream, { status: 200 }), mockRes, context, provider);
  const dataLines = chunks
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(5).trim()));

  const toolChunk = dataLines.find((c) => c.choices?.[0]?.delta?.tool_calls);
  assert.ok(toolChunk);
  assert.equal(toolChunk.id, "chatcmpl-orig");
  assert.equal(toolChunk.model, "meta/llama-3.3-70b-instruct");
  assert.equal(toolChunk.created, 1700000);
  assert.deepEqual(JSON.parse(toolChunk.choices[0].delta.tool_calls[0].function.arguments), {
    type: "file",
  });
});

test("ResponsesAdapter - reusing call_id after failed tool_search_call keeps later completed search", () => {
  const converted = convertResponsesApiFormat({
    model: "gpt-4o",
    input: [
      { type: "tool_search_call", call_id: "ts_reuse", execution: "client", status: "failed", arguments: {} },
      { type: "tool_search_call", call_id: "ts_reuse", execution: "client", status: "completed", arguments: { query: "ok" } },
      {
        type: "tool_search_output",
        call_id: "ts_reuse",
        execution: "client",
        status: "completed",
        tools: [{ type: "function", name: "found_fn", parameters: { type: "object" } }],
      },
    ],
  });
  assert.equal(converted.messages.length, 2);
  assert.equal(converted.messages[0].tool_calls[0].function.name, "tool_search");
  assert.equal(converted.messages[1].tool_call_id, "ts_reuse");
  assert.ok(converted.tools.some((t: any) => t.function?.name === "found_fn"));
});

test("RequestCorrector - strips stream_options, rejected reasoning controls, and repairs history IDs", () => {
  const used = new Set<string>();
  const body = {
    model: "m1",
    reasoning_effort: "high",
    stream_options: { include_usage: true },
    input: [{ id: "bad/id:with spaces", type: "reasoning" }],
  };

  const step1 = proposeRequestCorrection({
    providerId: "openai",
    model: "m1",
    status: 400,
    errorText: "Invalid input[0].id: must contain only letters, digits, '-' or '_'",
    sentBody: body,
    usedSteps: used,
  });
  assert.equal(step1?.step, "history_record");
  assert.match(step1!.body.input[0].id, /^rs_[a-f0-9]{24}$/);

  const step2 = proposeRequestCorrection({
    providerId: "openai",
    model: "m1",
    status: 400,
    errorText: "Unsupported parameter: 'reasoning_effort' is not supported",
    sentBody: step1!.body,
    usedSteps: used,
  });
  assert.equal(step2?.step, "reasoning");
  assert.equal("reasoning_effort" in step2!.body, false);

  const step3 = proposeRequestCorrection({
    providerId: "openai",
    model: "m1",
    status: 400,
    errorText: "Unknown field: stream_options.include_usage is not allowed",
    sentBody: step2!.body,
    usedSteps: used,
  });
  assert.equal(step3?.step, "stream_usage");
  assert.equal("stream_options" in step3!.body, false);
});

test("isRateLimitOrQuotaError - avoids false positives on 400/422 validation errors", () => {
  assert.equal(
    isRateLimitOrQuotaError(400, "Invalid parameter: capacity must be <= 10"),
    false
  );
  assert.equal(
    isRateLimitOrQuotaError(422, "Validation error on field rate_limit_window"),
    false
  );
  assert.equal(
    isRateLimitOrQuotaError(400, "insufficient_quota: your account has run out of tokens"),
    true
  );
});

test("translateSchemaRegexPattern - translates Unicode Cc/Cf/Zl/Zp categories inside negated classes", () => {
  const input = String.raw`[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+`;
  const translated = translateSchemaRegexPattern(input);
  assert.ok(!translated.includes("\\p{"));
  assert.ok(translated.includes("\\u0000-\\u001F"));
  assert.ok(translated.includes("\\u2028"));
  assert.ok(translated.includes("\\u2029"));

  const normalized = translateToolSchemaPatterns({
    type: "object",
    properties: {
      name: { type: "string", pattern: input },
    },
  });
  assert.ok(!normalized.properties.name.pattern.includes("\\p{"));

  // Unsupported non-negated class passes through untouched
  assert.equal(translateSchemaRegexPattern(String.raw`[\p{Cc}]`), String.raw`[\p{Cc}]`);
});

test("NvidiaProvider - strips boolean schemas and aliases/restores 'type' tool parameter", () => {
  const provider = new NvidiaProvider();
  const context: any = {
    targetModel: "meta/llama-3.3-70b-instruct",
    body: {
      model: "meta/llama-3.3-70b-instruct",
      messages: [{ role: "user", content: "find files" }],
      tools: [
        {
          type: "function",
          function: {
            name: "search_tool",
            parameters: {
              type: "object",
              additionalProperties: false,
              properties: {
                type: { type: "string" },
                query: { type: "string" },
              },
              required: ["type", "query"],
            },
          },
        },
      ],
    },
  };

  const transformed = provider.transformRequestBody(context);
  const fnParams = transformed.tools[0].function.parameters;
  assert.equal("additionalProperties" in fnParams, false);
  assert.equal("type" in fnParams.properties, false);
  assert.ok("_mpg_arg_type" in fnParams.properties);
  assert.deepEqual(fnParams.required, ["_mpg_arg_type", "query"]);

  const resp = provider.transformResponseBody(
    {
      choices: [
        {
          message: {
            role: "assistant",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "search_tool",
                  arguments: JSON.stringify({ _mpg_arg_type: "file", query: "foo" }),
                },
              },
            ],
          },
        },
      ],
    },
    context
  );
  const restoredArgs = JSON.parse(resp.choices[0].message.tool_calls[0].function.arguments);
  assert.deepEqual(restoredArgs, { type: "file", query: "foo" });
});

test("Server tool history blocks are preserved as text context in Anthropic/Kimi adapters", () => {
  const anthropicBody = {
    model: "deepseek-chat",
    messages: [
      {
        role: "assistant",
        content: [
          { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "mapigate" } },
          {
            type: "web_search_tool_result",
            tool_use_id: "srv_1",
            content: [{ type: "web_search_result", title: "Mapigate", url: "https://example.com" }],
          },
          { type: "text", text: "Found info." },
        ],
      },
    ],
  };

  const oai = translateAnthropicToOpenAi(anthropicBody);
  assert.ok(oai.messages[0].content.includes("[Earlier web_search call (srv_1)]"));
  assert.ok(oai.messages[0].content.includes("[Earlier web search data]"));
  assert.ok(oai.messages[0].content.includes("Found info."));

  const kimi = new KimiProvider();
  const kimiBody = kimi.transformRequestBody({
    targetModel: "kimi-k2",
    targetFormat: "claude",
    body: anthropicBody,
  } as any);
  assert.equal(kimiBody.messages[0].content[0].type, "text");
  assert.ok(kimiBody.messages[0].content[0].text.includes("Earlier web_search call"));
});

test("ResponsesAdapter - translates client tool_search_call/output and namespace tools", () => {
  const converted = convertResponsesApiFormat({
    model: "gpt-4o",
    input: [
      { type: "message", role: "user", content: "Check weather" },
      {
        type: "tool_search_call",
        call_id: "ts_1",
        execution: "client",
        arguments: { query: "weather" },
      },
      {
        type: "tool_search_output",
        call_id: "ts_1",
        execution: "client",
        status: "completed",
        tools: [
          {
            type: "namespace",
            name: "utils",
            tools: [
              {
                type: "function",
                name: "get_weather",
                parameters: { type: "object", properties: { city: { type: "string" } } },
              },
            ],
          },
        ],
      },
    ],
    tools: [{ type: "tool_search", execution: "client" }],
  });

  assert.equal(converted.messages[1].role, "assistant");
  assert.equal(converted.messages[1].tool_calls[0].function.name, "tool_search");
  assert.equal(converted.messages[2].role, "tool");
  assert.equal(converted.messages[2].tool_call_id, "ts_1");
  assert.ok(converted.tools.some((t: any) => t.function?.name === "get_weather"));
  assert.ok(converted.tools.some((t: any) => t.function?.name === "tool_search"));
});

test("OrderedToolCallBuffer - buffers multi-chunk tool calls, repairs double-encoded args, and discards broken tail", () => {
  const schemas = new Map<string, any>([
    [
      "update_plan",
      {
        type: "object",
        properties: {
          plan: { type: "array", items: { type: "object" } },
        },
      },
    ],
  ]);

  const buffer = new OrderedToolCallBuffer(schemas);
  // 1. Text emits immediately
  const out1 = buffer.feed({
    choices: [{ index: 0, delta: { content: "Checking..." }, finish_reason: null }],
  });
  assert.equal(out1.length, 1);
  assert.equal(out1[0].choices[0].delta.content, "Checking...");

  // 2. Split tool call deltas do not emit prematurely
  assert.equal(
    buffer.feed({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: "call_1", function: { name: "update_plan", arguments: '{"plan":' } }],
          },
          finish_reason: null,
        },
      ],
    }).length,
    0
  );
  assert.equal(
    buffer.feed({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '"[{\\"step\\":\\"done\\"}]"}' } }],
          },
          finish_reason: null,
        },
      ],
    }).length,
    0
  );

  // 3. Seal on finish_reason -> repairs assembled JSON
  const outSealed = buffer.feed({
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
  });
  assert.equal(outSealed.length, 2);
  const parsedArgs = JSON.parse(outSealed[0].choices[0].delta.tool_calls[0].function.arguments);
  assert.equal(Array.isArray(parsedArgs.plan), true);
  assert.equal(parsedArgs.plan[0].step, "done");
  assert.equal(outSealed[1].choices[0].finish_reason, "tool_calls");

  // 4. Truncated tool call on length finish_reason is discarded cleanly
  buffer.feed({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [{ index: 0, id: "call_bad", function: { name: "update_plan", arguments: '{"plan":' } }],
        },
        finish_reason: null,
      },
    ],
  });
  const outTruncated = buffer.feed({
    choices: [{ index: 0, delta: {}, finish_reason: "length" }],
  });
  assert.equal(outTruncated.length, 1);
  assert.equal(outTruncated[0].choices[0].finish_reason, "length");
});

test("pipeSseStream - pre-header safety window catches chunk-2 error after empty role delta", async () => {
  const headers: Record<string, string> = {};
  const chunks: string[] = [];
  const mockRes: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      this.headersSent = true;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(data: string) {
      this.headersSent = true;
      chunks.push(data);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    once() {},
    removeListener() {},
  };

  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode(": keepalive\n\n"));
      controller.enqueue(
        enc.encode('data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n')
      );
      controller.enqueue(
        enc.encode('data: {"error":{"message":"Upstream overloaded","type":"rate_limit_error"}}\n\n')
      );
      controller.close();
    },
  });

  const dummyProvider: IProvider = {
    id: "test",
    name: "Test",
    buildUrl: () => "http://test",
    buildHeaders: () => ({}),
    transformRequestBody: (ctx) => ctx.body,
  };

  const context: ProviderRequestContext = {
    req: {} as any,
    res: mockRes,
    targetModel: "claude-sonnet-4-6",
    clientFormat: "anthropic",
    targetFormat: "openai",
    body: { stream: true },
    is1mContext: false,
    reqTag: "TEST",
    requestId: "req-preheader",
    startTime: Date.now(),
    clientTool: "test",
    rawModel: "claude-sonnet-4-6",
    rtkStats: { compressedTokens: 0, tokensSaved: 0 },
  };

  await assert.rejects(
    async () => {
      await pipeSseStream(new Response(stream, { status: 200 }), mockRes, context, dummyProvider);
    },
    (err: any) => err.status === 429
  );
  assert.equal(mockRes.headersSent, false);
  assert.equal(chunks.length, 0);
});

test("CLI config safety - BOM/JSONC stripping, readJsonForUpdate error guard, and Claude onboarding in ~/.claude.json", async () => {
  const stripped = stripJsonCommentsAndTrailingCommas(
    '\uFEFF{\n  // comment\n  "url": "http://example.com//v1",\n  /* block */\n  "a": 1,\n}'
  );
  assert.deepEqual(JSON.parse(stripped), { url: "http://example.com//v1", a: 1 });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpg-cfg-test-"));
  const badFile = path.join(tmpDir, "broken.json");
  fs.writeFileSync(badFile, "{ invalid json", "utf8");
  assert.throws(() => readJsonForUpdate(badFile), /Invalid JSON/);

  const goodFile = path.join(tmpDir, "atomic.json");
  atomicWriteFileSync(goodFile, JSON.stringify({ ok: true }) + "\n");
  assert.deepEqual(readJsonForUpdate(goodFile), { ok: true });

  // Verify Claude configurator targets ~/.claude.json for hasCompletedOnboarding
  const origHome = process.env.USERPROFILE;
  const origHomeUnix = process.env.HOME;
  try {
    process.env.USERPROFILE = tmpDir;
    process.env.HOME = tmpDir;
    await claudeHandler.apply({
      baseUrl: "http://127.0.0.1:20128",
      apiKey: "mapigate-local",
      model: "claude-sonnet-4-6",
    });

    const settings = JSON.parse(fs.readFileSync(claudePath(), "utf8"));
    const state = JSON.parse(fs.readFileSync(claudeStatePath(), "utf8"));
    assert.equal("hasCompletedOnboarding" in settings, false);
    assert.equal(settings.env.CLAUDE_ENABLE_STREAM_WATCHDOG, "0");
    assert.equal(settings.env.API_TIMEOUT_MS, "2147483647");
    assert.equal(state.hasCompletedOnboarding, true);
  } finally {
    process.env.USERPROFILE = origHome;
    process.env.HOME = origHomeUnix;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("pipeSseStream - openai->openai defers headers on role-only delta and catches chunk-2 error", async () => {
  const chunks: string[] = [];
  const mockRes: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {
      this.headersSent = true;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(data: string) {
      this.headersSent = true;
      chunks.push(data);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    once() {},
    removeListener() {},
  };

  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode('data: {"id":"1","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n')
      );
      controller.enqueue(
        enc.encode('data: {"error":{"message":"Capacity exceeded","type":"rate_limit_error"}}\n\n')
      );
      controller.close();
    },
  });

  const dummyProvider: IProvider = {
    id: "test",
    name: "Test",
    buildUrl: () => "http://test",
    buildHeaders: () => ({}),
    transformRequestBody: (ctx) => ctx.body,
  };

  await assert.rejects(
    async () => {
      await pipeSseStream(
        new Response(stream, { status: 200 }),
        mockRes,
        {
          req: {} as any,
          res: mockRes,
          targetModel: "gpt-4o",
          clientFormat: "openai",
          targetFormat: "openai",
          body: { stream: true },
          is1mContext: false,
          reqTag: "TEST",
          requestId: "req-oai-preheader",
          startTime: Date.now(),
          clientTool: "test",
          rawModel: "gpt-4o",
          rtkStats: { compressedTokens: 0, tokensSaved: 0 },
        },
        dummyProvider
      );
    },
    (err: any) => err.status === 429
  );
  assert.equal(mockRes.headersSent, false);
  assert.equal(chunks.length, 0);
});

test("pipeSseStream + NvidiaProvider - restores alias BEFORE repairToolCalls and never double-transforms non-sealed chunks", async () => {
  const baseProvider = new NvidiaProvider();
  let chunkTransformCalls = 0;
  const spiedProvider: IProvider = {
    id: baseProvider.id,
    name: baseProvider.name,
    buildUrl: (ctx) => baseProvider.buildUrl(ctx),
    buildHeaders: (ctx) => baseProvider.buildHeaders(ctx),
    transformRequestBody: (ctx) => baseProvider.transformRequestBody(ctx),
    transformResponseChunk(chunk, ctx) {
      chunkTransformCalls++;
      return baseProvider.transformResponseChunk(chunk, ctx);
    },
  };

  const chunks: string[] = [];
  const mockRes: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {
      this.headersSent = true;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(data: string) {
      this.headersSent = true;
      chunks.push(data);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    once() {},
    removeListener() {},
  };

  const originalTools = [
    {
      type: "function",
      function: {
        name: "filter_tool",
        parameters: {
          type: "object",
          properties: {
            type: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  ];
  const context: any = {
    req: { body: { tools: originalTools } },
    res: mockRes,
    targetModel: "meta/llama-3.3-70b-instruct",
    clientFormat: "openai",
    targetFormat: "openai",
    body: {
      model: "meta/llama-3.3-70b-instruct",
      stream: true,
      tools: structuredClone(originalTools),
    },
    is1mContext: false,
    reqTag: "TEST",
    requestId: "req-nim-order",
    startTime: Date.now(),
    clientTool: "test",
    rawModel: "meta/llama-3.3-70b-instruct",
    rtkStats: { compressedTokens: 0, tokensSaved: 0 },
  };
  context.body = spiedProvider.transformRequestBody(context);

  // Double-encoded array inside aliased `_mpg_arg_type`, split across 2 deltas, plus 1 text+finish chunk
  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode(
          'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"content":"Ok","tool_calls":[{"index":0,"id":"call_1","function":{"name":"filter_tool","arguments":"{\\"_mpg_arg"}}]},"finish_reason":null}]}\n\n'
        )
      );
      controller.enqueue(
        enc.encode(
          'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"_type\\":\\"[\\\\\\"a\\\\\\",\\\\\\"b\\\\\\"]\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n'
        )
      );
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  await pipeSseStream(new Response(stream, { status: 200 }), mockRes, context, spiedProvider);
  // 2 incoming chunks + 1 sealed tool chunk = 3 calls (nonToolDelta and finish chunk were NOT double-transformed)
  assert.equal(chunkTransformCalls, 3);

  const dataLines = chunks
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(5).trim()));

  const toolChunk = dataLines.find((c) => c.choices?.[0]?.delta?.tool_calls);
  assert.ok(toolChunk);
  const parsedArgs = JSON.parse(toolChunk.choices[0].delta.tool_calls[0].function.arguments);
  // Restored `_mpg_arg_type` -> `type` AND repaired double-encoded JSON string -> string[]
  assert.deepEqual(parsedArgs, { type: ["a", "b"] });
});

test("RequestCorrector - repairRejectedHistoryRecord cascades Anthropic tool_use.id -> tool_result.tool_use_id", () => {
  const fixed = proposeRequestCorrection({
    providerId: "anthropic",
    model: "claude-sonnet-4-6",
    status: 400,
    errorText: "Invalid messages[0].id: must contain only letters, digits, '-' or '_'",
    sentBody: {
      model: "claude-sonnet-4-6",
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "bad/anth:1", name: "bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "bad/anth:1", content: "done" }] },
      ],
    },
    usedSteps: new Set(),
  });
  assert.equal(fixed?.step, "history_record");
  const newId = fixed!.body.messages[0].content[0].id;
  assert.match(newId, /^rs_[a-f0-9]{24}$/);
  assert.equal(fixed!.body.messages[1].content[0].tool_use_id, newId);
});

test("pipeSseStream + OrderedToolCallBuffer - unindexed parallel/sequential tool calls never collide on 0:0", async () => {
  const chunks: string[] = [];
  const mockRes: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {
      this.headersSent = true;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(data: string) {
      this.headersSent = true;
      chunks.push(data);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    once() {},
    removeListener() {},
  };

  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode(
          'data: {"id":"1","choices":[{"index":0,"delta":{"tool_calls":[{"id":"call_a","function":{"name":"tool_a","arguments":"{\\"a\\":"}}]}}]}\n\n'
        )
      );
      controller.enqueue(
        enc.encode(
          'data: {"id":"1","choices":[{"index":0,"delta":{"tool_calls":[{"id":"call_a","function":{"arguments":"1}"}}]}}]}\n\n'
        )
      );
      controller.enqueue(
        enc.encode(
          'data: {"id":"1","choices":[{"index":0,"delta":{"tool_calls":[{"id":"call_b","function":{"name":"tool_b","arguments":"{\\"b\\":2}"}}]}}]}\n\n'
        )
      );
      controller.enqueue(
        enc.encode('data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n')
      );
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  const dummyProvider: IProvider = {
    id: "test",
    name: "Test",
    buildUrl: () => "http://test",
    buildHeaders: () => ({}),
    transformRequestBody: (ctx) => ctx.body,
  };

  await pipeSseStream(
    new Response(stream, { status: 200 }),
    mockRes,
    {
      req: {} as any,
      res: mockRes,
      targetModel: "gpt-4o",
      clientFormat: "openai",
      targetFormat: "openai",
      body: { stream: true },
      is1mContext: false,
      reqTag: "TEST",
      requestId: "req-unindexed",
      startTime: Date.now(),
      clientTool: "test",
      rawModel: "gpt-4o",
      rtkStats: { compressedTokens: 0, tokensSaved: 0 },
    },
    dummyProvider
  );

  const toolCalls = chunks
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(5).trim()))
    .flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);

  assert.equal(toolCalls.length, 2);
  assert.equal(toolCalls[0].function.name, "tool_a");
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), { a: 1 });
  assert.equal(toolCalls[1].function.name, "tool_b");
  assert.deepEqual(JSON.parse(toolCalls[1].function.arguments), { b: 2 });
});

test("MimoProvider - sequential rescued tool calls get monotonic indices across chunks and flush", async () => {
  const provider = new MimoProvider();
  const chunks: string[] = [];
  const mockRes: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {
      this.headersSent = true;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(data: string) {
      this.headersSent = true;
      chunks.push(data);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    once() {},
    removeListener() {},
  };

  const tools = [
    { type: "function", function: { name: "read_file", parameters: { type: "object" } } },
    { type: "function", function: { name: "write_file", parameters: { type: "object" } } },
  ];
  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode(
          'data: {"id":"m1","choices":[{"index":0,"delta":{"content":"<tool_call>{\\"name\\":\\"read_file\\",\\"arguments\\":{\\"path\\":\\"a.ts\\"}}</tool_call>"}}]}\n\n'
        )
      );
      controller.enqueue(
        enc.encode(
          'data: {"id":"m1","choices":[{"index":0,"delta":{"content":"<tool_call>{\\"name\\":\\"write_file\\",\\"arguments\\":{\\"path\\":\\"b.ts\\"}}</tool_call>"}}]}\n\n'
        )
      );
      controller.enqueue(
        enc.encode('data: {"id":"m1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
      );
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  await pipeSseStream(
    new Response(stream, { status: 200 }),
    mockRes,
    {
      req: { body: { tools } } as any,
      res: mockRes,
      targetModel: "mimo-v2-flash",
      clientFormat: "openai",
      targetFormat: "openai",
      body: { stream: true, tools },
      is1mContext: false,
      reqTag: "TEST",
      requestId: "req-mimo-seq",
      startTime: Date.now(),
      clientTool: "test",
      rawModel: "mimo-v2-flash",
      rtkStats: { compressedTokens: 0, tokensSaved: 0 },
    },
    provider
  );

  const toolCalls = chunks
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("data:") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(5).trim()))
    .flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);

  assert.equal(toolCalls.length, 2);
  assert.equal(toolCalls[0].index, 0);
  assert.equal(toolCalls[0].function.name, "read_file");
  assert.equal(toolCalls[1].index, 1);
  assert.equal(toolCalls[1].function.name, "write_file");
});

test("toolSchemaMap & responses stream - supports Responses flat/namespace tools and defers role-only headers", async () => {
  const flatTools = [
    {
      type: "function",
      name: "update_plan",
      parameters: { type: "object", properties: { steps: { type: "array", items: { type: "string" } } } },
    },
    {
      type: "namespace",
      name: "fs",
      tools: [{ type: "function", name: "ls", parameters: { type: "object", properties: {} } }],
    },
  ];
  const schemas = toolSchemaMap(flatTools);
  const names = extractToolNames(flatTools);
  assert.ok(schemas.has("update_plan"));
  assert.ok(schemas.has("ls"));
  assert.deepEqual([...names].sort(), ["ls", "update_plan"]);

  // Verify clientFormat="responses" defers headers on role-only delta so chunk-2 error throws 429
  const chunks: string[] = [];
  const mockRes: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {
      this.headersSent = true;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(data: string) {
      this.headersSent = true;
      chunks.push(data);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    once() {},
    removeListener() {},
  };
  const errStream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode('data: {"id":"r1","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n')
      );
      controller.enqueue(
        enc.encode('data: {"error":{"message":"Rate limit hit","type":"rate_limit_error"}}\n\n')
      );
      controller.close();
    },
  });
  const dummyProvider: IProvider = {
    id: "test",
    name: "Test",
    buildUrl: () => "http://test",
    buildHeaders: () => ({}),
    transformRequestBody: (ctx) => ctx.body,
  };
  await assert.rejects(
    async () => {
      await pipeSseStream(
        new Response(errStream, { status: 200 }),
        mockRes,
        {
          req: { body: { tools: flatTools } } as any,
          res: mockRes,
          targetModel: "gpt-4o",
          clientFormat: "responses",
          targetFormat: "openai",
          body: { stream: true },
          is1mContext: false,
          reqTag: "TEST",
          requestId: "req-resp-preheader",
          startTime: Date.now(),
          clientTool: "test",
          rawModel: "gpt-4o",
          rtkStats: { compressedTokens: 0, tokensSaved: 0 },
        },
        dummyProvider
      );
    },
    (err: any) => err.status === 429
  );
  assert.equal(mockRes.headersSent, false);
  assert.equal(chunks.length, 0);
});

test("RequestCorrector & Nvidia/Responses hardening - Pydantic loc, non-cloneable fail-open, dedup tools, required pruning", () => {
  assert.equal(
    parseOutputTokenCap(
      422,
      JSON.stringify({
        detail: [{ loc: ["body", "max_tokens"], msg: "Input should be less than or equal to 4096" }],
      })
    ),
    4096
  );

  // Non-cloneable body fails open cleanly instead of throwing DataCloneError
  const nonCloneable: any = {
    model: "m1",
    reasoning_effort: "high",
    fn: () => {},
  };
  assert.doesNotThrow(() =>
    proposeRequestCorrection({
      providerId: "openai",
      model: "m1",
      status: 400,
      errorText: "Unsupported parameter: 'reasoning_effort' is not supported",
      sentBody: nonCloneable,
      usedSteps: new Set(),
    })
  );

  // Deduplicate tools across tool_search_output and tools
  const resp = convertResponsesApiFormat({
    model: "gpt-4o",
    input: [
      { type: "message", role: "user", content: "hi" },
      {
        type: "tool_search_call",
        call_id: "ts_dup",
        execution: "client",
        arguments: { query: "weather" },
      },
      {
        type: "tool_search_output",
        call_id: "ts_dup",
        execution: "client",
        tools: [{ type: "function", name: "get_weather", parameters: { type: "object" } }],
      },
    ],
    tools: [{ type: "function", name: "get_weather", parameters: { type: "object" } }],
  });
  assert.equal(resp.tools.filter((t: any) => t.function?.name === "get_weather").length, 1);

  // NvidiaProvider prunes boolean properties from required
  const nvidia = new NvidiaProvider();
  const nimBody = nvidia.transformRequestBody({
    targetModel: "meta/llama-3.3-70b-instruct",
    body: {
      model: "meta/llama-3.3-70b-instruct",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: {
            name: "test_fn",
            parameters: {
              type: "object",
              properties: { flag: true, query: { type: "string" } },
              required: ["flag", "query"],
            },
          },
        },
      ],
    },
  } as any);
  assert.deepEqual(nimBody.tools[0].function.parameters.required, ["query"]);
});

test("pipeSseStream - responses role-only pre-commit flush emits valid Responses events and sequential duplicate-index tool calls", async () => {
  const chunks: string[] = [];
  const mockRes: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {
      this.headersSent = true;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(data: string) {
      this.headersSent = true;
      chunks.push(data);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    once() {},
    removeListener() {},
  };

  const happyStream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode('data: {"id":"r_happy","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n')
      );
      controller.enqueue(
        enc.encode('data: {"id":"r_happy","choices":[{"index":0,"delta":{"content":"Hi!"}}]}\n\n')
      );
      controller.enqueue(
        enc.encode('data: {"id":"r_happy","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
      );
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  const dummyProvider: IProvider = {
    id: "test",
    name: "Test",
    buildUrl: () => "http://test",
    buildHeaders: () => ({}),
    transformRequestBody: (ctx) => ctx.body,
  };

  await pipeSseStream(
    new Response(happyStream, { status: 200 }),
    mockRes,
    {
      req: {} as any,
      res: mockRes,
      targetModel: "gpt-4o",
      clientFormat: "responses",
      targetFormat: "openai",
      body: { stream: true },
      is1mContext: false,
      reqTag: "TEST",
      requestId: "req-resp-happy",
      startTime: Date.now(),
      clientTool: "test",
      rawModel: "gpt-4o",
      rtkStats: { compressedTokens: 0, tokensSaved: 0 },
    },
    dummyProvider
  );

  const output = chunks.join("");
  assert.ok(output.startsWith("event: response.created\n"));
  assert.ok(output.includes('"id":"resp_r_happy"'));
  assert.equal(output.includes('"delta":{"role":"assistant"}'), false);

  // Verify duplicate index:0 tool calls get sequential index 0 -> 1 (not 1000)
  const buf = new OrderedToolCallBuffer();
  buf.feed({
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "a", arguments: "{}" } }] } }],
  });
  buf.feed({
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c2", function: { name: "b", arguments: "{}" } }] } }],
  });
  const sealed = buf.feed({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  assert.equal(sealed[0].choices[0].delta.tool_calls[0].index, 0);
  assert.equal(sealed[1].choices[0].delta.tool_calls[0].index, 1);
});
