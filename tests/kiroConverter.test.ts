import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildKiroPayload, normalizeKiroToolSpecs } from "../src/providers/runtime/kiro/converter.js";

describe("Kiro Converter - OpenAI to CodeWhisperer wire format", () => {
  it("normalizes tool specifications to AWS CodeWhisperer inputSchema format", () => {
    const openAiTools = [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read file contents",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
            },
            required: ["path"],
            additionalProperties: false,
          },
        },
      },
    ];

    const specs = normalizeKiroToolSpecs(openAiTools);
    assert.equal(specs.length, 1);
    assert.equal(specs[0].toolSpecification.name, "read_file");
    assert.equal(specs[0].toolSpecification.description, "Read file contents");
    assert.deepEqual(specs[0].toolSpecification.inputSchema.json, {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    });
    // additionalProperties should be stripped
    assert.equal(specs[0].toolSpecification.inputSchema.json.additionalProperties, undefined);
  });

  it("converts simple user message into valid conversationState payload", () => {
    const body = {
      messages: [
        { role: "system", content: "You are an expert coder" },
        { role: "user", content: "review lại các phân tích xem đúng không" },
      ],
    };

    const payload = buildKiroPayload(body, "claude-sonnet-5.5", {
      providerSpecificData: {
        authMethod: "builder-id",
        profileArn: "arn:aws:codewhisperer:us-east-1:12345:profile/test",
      },
    });

    assert.ok(payload.conversationState, "Must have conversationState");
    assert.equal(payload.conversationState.chatTriggerType, "MANUAL");
    assert.equal(payload.profileArn, "arn:aws:codewhisperer:us-east-1:12345:profile/test");

    const currentMsg = payload.conversationState.currentMessage?.userInputMessage;
    assert.ok(currentMsg, "Must have currentMessage.userInputMessage");
    assert.equal(currentMsg.modelId, "claude-sonnet-5.5");
    assert.equal(currentMsg.origin, "AI_EDITOR");
    assert.ok(currentMsg.content.includes("<instructions>\nYou are an expert coder\n</instructions>"));
    assert.ok(currentMsg.content.includes("review lại các phân tích xem đúng không"));
  });

  it("converts multi-turn conversation with assistant tool calls and user tool results", () => {
    const body = {
      messages: [
        { role: "user", content: "Check git status" },
        {
          role: "assistant",
          content: "Let me run git status",
          tool_calls: [
            {
              id: "call_abc123",
              type: "function",
              function: {
                name: "execute_pwsh",
                arguments: '{"command":"git status"}',
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_abc123",
          content: "On branch main, working tree clean",
        },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "execute_pwsh",
            description: "Run command",
            parameters: {
              type: "object",
              properties: { command: { type: "string" } },
            },
          },
        },
      ],
    };

    const payload = buildKiroPayload(body, "claude-sonnet-5.5");
    const cs = payload.conversationState;

    assert.equal(cs.history.length, 2);
    // Turn 1 in history: user
    assert.equal(cs.history[0].userInputMessage.content, "Check git status");
    // Turn 2 in history: assistant with toolUses
    assert.equal(cs.history[1].assistantResponseMessage.toolUses.length, 1);
    assert.equal(cs.history[1].assistantResponseMessage.toolUses[0].name, "execute_pwsh");

    // Current message: tool result
    const currentMsg = cs.currentMessage.userInputMessage;
    assert.ok(currentMsg.userInputMessageContext?.toolResults);
    assert.equal(currentMsg.userInputMessageContext.toolResults.length, 1);
    assert.equal(currentMsg.userInputMessageContext.toolResults[0].toolUseId, "call_abc123");
    assert.equal(currentMsg.userInputMessageContext.toolResults[0].content[0].text, "On branch main, working tree clean");

    // Tools attached to current context
    assert.equal(currentMsg.userInputMessageContext.tools.length, 1);
    assert.equal(currentMsg.userInputMessageContext.tools[0].toolSpecification.name, "execute_pwsh");
  });

  it("assembles fragmented toolUseEvent chunks and emits valid tool call sequence with finish_reason tool_calls", async () => {
    const { executeKiro } = await import("../src/providers/runtime/kiro/executor.js");
    const { buildEventStreamFrame } = await import("../src/mitm/handlers/kiro/state.js");

    // Construct mock frames from AWS CodeWhisperer
    const frame1 = buildEventStreamFrame("assistantResponseEvent", { content: "Searching code..." });
    // Frame 2: Init frame (name + toolUseId, no input)
    const frame2 = buildEventStreamFrame("toolUseEvent", { toolUseId: "call_grep_1", name: "grep_search" });
    // Frame 3: Input fragment 1
    const frame3 = buildEventStreamFrame("toolUseEvent", { toolUseId: "call_grep_1", input: '{"query":' });
    // Frame 4: Input fragment 2
    const frame4 = buildEventStreamFrame("toolUseEvent", { toolUseId: "call_grep_1", input: '"test"}' });

    const fullBinaryStream = Buffer.concat([frame1, frame2, frame3, frame4]);

    const originalFetch = global.fetch;
    const prevCreateRespEnv = process.env.MAPIGATE_KIRO_CREATE_RESPONSE;
    process.env.MAPIGATE_KIRO_CREATE_RESPONSE = "off";
    global.fetch = async () =>
      new Response(fullBinaryStream, {
        status: 200,
        headers: { "Content-Type": "application/vnd.amazon.eventstream" },
      });

    try {
      const writtenChunks: string[] = [];
      const mockRes: any = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        setHeader() {},
        flushHeaders() {},
        write(chunk: string) {
          writtenChunks.push(chunk);
          return true;
        },
        end() {
          this.writableEnded = true;
        },
      };

      const result = await executeKiro({
        req: {} as any,
        res: mockRes,
        clientFormat: "openai",
        targetModel: "claude-sonnet-5.5",
        targetFormat: "openai",
        body: { stream: true, messages: [{ role: "user", content: "search test" }] },
        requestId: "test_req_123",
        startTime: Date.now(),
      });

      assert.equal(result.ok, true);
      assert.equal(result.status, 200);

      const parsedChunks = writtenChunks
        .map((str) => str.trim())
        .filter((str) => str.startsWith("data: ") && str !== "data: [DONE]")
        .map((str) => JSON.parse(str.slice(6)));

      // 1. Text chunk
      const textChunk = parsedChunks.find((c) => c.choices?.[0]?.delta?.content === "Searching code...");
      assert.ok(textChunk, "Must contain assistantResponse text chunk");

      // 2. Tool call init chunk must have arguments: "" (NEVER "{}")
      const initToolChunk = parsedChunks.find((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "grep_search");
      assert.ok(initToolChunk, "Must emit tool call init chunk");
      assert.equal(initToolChunk.choices[0].delta.tool_calls[0].id, "call_grep_1");
      assert.equal(initToolChunk.choices[0].delta.tool_calls[0].function.arguments, "");

      // 3. Full arguments chunk must assemble fragments
      const argsToolChunk = parsedChunks.find(
        (c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments === '{"query":"test"}'
      );
      assert.ok(argsToolChunk, "Must assemble input chunks into valid JSON argument");

      // 4. Terminal chunk must have finish_reason: "tool_calls"
      const finishChunk = parsedChunks.find((c) => c.choices?.[0]?.finish_reason === "tool_calls");
      assert.ok(finishChunk, "Must emit finish_reason: tool_calls when tool was called");

      // 5. Must conclude with data: [DONE]
      assert.ok(writtenChunks.some((w) => w.includes("data: [DONE]")));
    } finally {
      if (prevCreateRespEnv === undefined) {
        delete process.env.MAPIGATE_KIRO_CREATE_RESPONSE;
      } else {
        process.env.MAPIGATE_KIRO_CREATE_RESPONSE = prevCreateRespEnv;
      }
      global.fetch = originalFetch;
    }
  });

  it("sends x-amzn-kiro-origin: AI_EDITOR and x-amzn-kiro-profile headers in executeKiroCreateResponse", async () => {
    const { executeKiroCreateResponse } = await import("../src/providers/runtime/kiro/createResponse.js");
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: any = null;

    const mockRes: any = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader() {},
      flushHeaders() {},
      status() { return this; },
      json() { return this; },
      write() { return true; },
      end() { this.writableEnded = true; },
    };

    const result = await executeKiroCreateResponse({
      context: {
        req: {} as any,
        res: mockRes,
        clientFormat: "openai",
        targetModel: "claude-sonnet-5.5",
        targetFormat: "openai",
        body: { stream: false, messages: [{ role: "user", content: "hello" }] },
        requestId: "test_create_resp_1",
        startTime: Date.now(),
      },
      upstreamModel: "claude-sonnet-5.5",
      region: "us-east-1",
      headers: { Authorization: "Bearer test-token" },
      effectiveProxy: "",
      isStreaming: false,
      profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/test",
      fetchFn: async (_url: any, init: any) => {
        capturedHeaders = init.headers;
        capturedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            id: "resp_1",
            output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        );
      },
    });

    assert.equal(result.ok, true);
    assert.equal(capturedHeaders["x-amzn-kiro-origin"], "AI_EDITOR");
    assert.equal(capturedHeaders["x-amzn-kiro-profile"], "arn:aws:codewhisperer:us-east-1:123456789012:profile/test");
    assert.equal(capturedBody.origin, undefined);
  });

  it("strips GAR-only headers and preserves metadata/reasoning in executeKiroCreateResponse", async () => {
    const { executeKiroCreateResponse } = await import("../src/providers/runtime/kiro/createResponse.js");
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: any = null;

    const mockRes: any = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader() {},
      flushHeaders() {},
      status() { return this; },
      json() { return this; },
      write() { return true; },
      end() { this.writableEnded = true; },
    };

    const result = await executeKiroCreateResponse({
      context: {
        req: {} as any,
        res: mockRes,
        clientFormat: "openai",
        targetModel: "claude-opus-5.5",
        targetFormat: "openai",
        body: {
          stream: false,
          messages: [{ role: "user", content: "hi" }],
          reasoning_effort: "high",
          metadata: { "kiro:conversation_id": "conv-123" },
        },
        requestId: "test_create_resp_headers",
        startTime: Date.now(),
      },
      upstreamModel: "claude-opus-5.5",
      region: "us-east-1",
      headers: {
        Authorization: "Bearer test-token",
        "x-amz-sso-bearer": "test-token",
        "x-amz-user-agent": "aws-sdk-js/3.0.0",
        "x-amzn-codewhisperer-machine-id": "kiro-desktop",
        "x-amzn-codewhisperer-profile-arn": "arn:aws:codewhisperer:us-east-1:123456789012:profile/test",
        "x-amzn-kiro-agent-mode": "spec",
        "X-Amz-Target": "AmazonCodeWhispererStreamingService.GenerateAssistantResponse",
      },
      effectiveProxy: "",
      isStreaming: false,
      profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/test",
      fetchFn: async (_url: any, init: any) => {
        capturedHeaders = init.headers;
        capturedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            id: "resp_2",
            output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    assert.equal(result.ok, true);
    assert.equal(capturedHeaders["x-amzn-kiro-client-attribution"], "kiro-ide");
    assert.equal(capturedHeaders["x-amzn-codewhisperer-optout"], "true");
    assert.equal(capturedHeaders["x-amzn-kiro-attempt"], "1;max=3");
    assert.equal(capturedHeaders["x-amz-sso-bearer"], undefined);
    assert.equal(capturedHeaders["x-amz-user-agent"], undefined);
    assert.equal(capturedHeaders["x-amzn-codewhisperer-machine-id"], undefined);
    assert.equal(capturedHeaders["x-amzn-codewhisperer-profile-arn"], undefined);
    assert.equal(capturedHeaders["x-amzn-kiro-agent-mode"], undefined);
    assert.equal(capturedHeaders["X-Amz-Target"], undefined);
    assert.deepEqual(capturedBody.metadata, { "kiro:conversation_id": "conv-123" });
    assert.deepEqual(capturedBody.reasoning, { effort: "high" });
  });

  it("defers headers and fails over on in-band SSE error or empty stream in streamKiroCreateResponse", async () => {
    const { executeKiroCreateResponse } = await import("../src/providers/runtime/kiro/createResponse.js");

    // Case 1: In-band response.failed with rate_limit_exceeded after response.created
    const failedSse = [
      'data: {"type":"kiro:keep_alive"}\n\n',
      'data: {"type":"response.created","response":{"id":"r1","status":"in_progress"}}\n\n',
      'data: {"type":"response.failed","response":{"id":"r1","status":"failed","error":{"type":"too_many_requests","code":"rate_limit_exceeded","message":"Rate limit exceeded"}}}\n\n',
    ].join("");

    let wroteAfterCreated = false;
    let headersFlushed = false;
    const mockRes1: any = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader() { this.headersSent = true; },
      flushHeaders() { headersFlushed = true; },
      write() { wroteAfterCreated = true; return true; },
      end() { this.writableEnded = true; },
    };

    const failResult = await executeKiroCreateResponse({
      context: {
        req: { headers: {}, body: {} } as any,
        res: mockRes1,
        clientFormat: "responses",
        targetModel: "claude-opus-5.5",
        targetFormat: "kiro",
        body: { stream: true, messages: [{ role: "user", content: "hi" }] },
        requestId: "test_sse_fail",
        startTime: Date.now(),
      },
      upstreamModel: "claude-opus-5.5",
      region: "us-east-1",
      headers: { Authorization: "Bearer test-token" },
      effectiveProxy: "",
      isStreaming: true,
      retryDelayMs: 0,
      fetchFn: async () =>
        new Response(failedSse, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    });

    assert.equal(failResult.ok, false);
    assert.equal(failResult.status, 429);
    assert.equal(failResult.error, "Rate limit exceeded");
    assert.equal(headersFlushed, false, "Must NOT flush headers before content arrives");
    assert.equal(wroteAfterCreated, false, "Must NOT write partial SSE to client on pre-content failure");

    // Case 2: Empty 200 stream (IN 0 / OUT 0) must return ok: false so combo falls back
    const emptySse = [
      'data: {"type":"response.created","response":{"id":"r2","status":"in_progress"}}\n\n',
      'data: {"type":"response.completed","response":{"id":"r2","status":"completed","usage":{"input_tokens":0,"output_tokens":0}}}\n\n',
    ].join("");

    let emptyWrote = false;
    const mockRes2: any = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader() { this.headersSent = true; },
      flushHeaders() {},
      write() { emptyWrote = true; return true; },
      end() { this.writableEnded = true; },
    };

    const emptyResult = await executeKiroCreateResponse({
      context: {
        req: { headers: {}, body: {} } as any,
        res: mockRes2,
        clientFormat: "responses",
        targetModel: "claude-opus-5.5",
        targetFormat: "kiro",
        body: { stream: true, messages: [{ role: "user", content: "hi" }] },
        requestId: "test_sse_empty",
        startTime: Date.now(),
      },
      upstreamModel: "claude-opus-5.5",
      region: "us-east-1",
      headers: { Authorization: "Bearer test-token" },
      effectiveProxy: "",
      isStreaming: true,
      retryDelayMs: 0,
      fetchFn: async () =>
        new Response(emptySse, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    });

    assert.equal(emptyResult.ok, false);
    assert.equal(emptyResult.status, 502);
    assert.equal(emptyWrote, false, "Must NOT write empty SSE response to client");

    // Case 3: Reasoning delta (response.reasoning_text.delta) + text delta flushes cleanly
    const validSse = [
      'data: {"type":"response.created","response":{"id":"r3","status":"in_progress"}}\n\n',
      'data: {"type":"response.reasoning_text.delta","delta":"Thinking..."}\n\n',
      'data: {"type":"response.output_text.delta","delta":"Hello!"}\n\n',
      'data: {"type":"response.completed","response":{"id":"r3","status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}\n\n',
    ].join("");

    const chunks3: string[] = [];
    const mockRes3: any = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader() { this.headersSent = true; },
      flushHeaders() {},
      write(chunk: string) { chunks3.push(chunk); return true; },
      end() { this.writableEnded = true; },
    };

    const okResult = await executeKiroCreateResponse({
      context: {
        req: { headers: {}, body: {} } as any,
        res: mockRes3,
        clientFormat: "openai",
        targetModel: "claude-opus-5.5",
        targetFormat: "kiro",
        body: { stream: true, messages: [{ role: "user", content: "hi" }] },
        requestId: "test_sse_reasoning",
        startTime: Date.now(),
      },
      upstreamModel: "claude-opus-5.5",
      region: "us-east-1",
      headers: { Authorization: "Bearer test-token" },
      effectiveProxy: "",
      isStreaming: true,
      retryDelayMs: 0,
      fetchFn: async () =>
        new Response(validSse, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    });

    assert.equal(okResult.ok, true);
    const joined = chunks3.join("");
    assert.ok(joined.includes('"reasoning_content":"Thinking..."'), "Must emit reasoning_content from response.reasoning_text.delta");
    assert.ok(joined.includes('"content":"Hello!"'), "Must emit content from response.output_text.delta");
  });

  it("routes standard runtime accounts directly to /v1/responses by default and preserves GAR for external_idp", async () => {
    const { executeKiro } = await import("../src/providers/runtime/kiro/executor.js");
    const { buildEventStreamFrame } = await import("../src/mitm/handlers/kiro/state.js");

    const seenUrls: string[] = [];
    const originalFetch = global.fetch;
    const prevCreateRespEnv = process.env.MAPIGATE_KIRO_CREATE_RESPONSE;
    delete process.env.MAPIGATE_KIRO_CREATE_RESPONSE;

    global.fetch = (async (url: any) => {
      const urlStr = String(url);
      seenUrls.push(urlStr);
      if (urlStr.endsWith("/generateAssistantResponse")) {
        const frame = buildEventStreamFrame("assistantResponseEvent", { content: "GAR ok" });
        return new Response(frame, {
          status: 200,
          headers: { "Content-Type": "application/vnd.amazon.eventstream" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "resp_direct",
          output: [{ type: "message", content: [{ type: "output_text", text: "Direct ok" }] }],
          usage: { input_tokens: 5, output_tokens: 2 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as any;

    const makeRes = () => ({
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader() {},
      flushHeaders() {},
      status() { return this; },
      json() { return this; },
      write() { return true; },
      end() { this.writableEnded = true; },
    });

    try {
      // Standard runtime account (builder-id / social / idc) goes straight to /v1/responses
      const res1 = await executeKiro({
        req: { headers: {}, body: {} } as any,
        res: makeRes() as any,
        clientFormat: "openai",
        targetModel: "claude-opus-5.5",
        targetFormat: "openai",
        account: {
          id: "acc_runtime_direct",
          name: "test-pro",
          rawApiKey: "aoa_test_token",
          providerSpecificData: { authMethod: "builder-id" },
        } as any,
        body: { stream: false, messages: [{ role: "user", content: "hi" }] },
        requestId: "req_direct_1",
        startTime: Date.now(),
      });
      assert.equal(res1.ok, true);
      assert.deepEqual(seenUrls, ["https://runtime.us-east-1.kiro.dev/v1/responses"]);

      // external_idp account still routes via /generateAssistantResponse
      seenUrls.length = 0;
      const res2 = await executeKiro({
        req: { headers: {}, body: {} } as any,
        res: makeRes() as any,
        clientFormat: "openai",
        targetModel: "claude-sonnet-4.5",
        targetFormat: "openai",
        account: {
          id: "acc_ext_idp",
          name: "test-edu",
          rawApiKey: "aoa_edu_token",
          providerSpecificData: { authMethod: "external_idp" },
        } as any,
        body: { stream: false, messages: [{ role: "user", content: "hi" }] },
        requestId: "req_ext_1",
        startTime: Date.now(),
      });
      assert.equal(res2.ok, true);
      assert.deepEqual(seenUrls, ["https://codewhisperer.us-east-1.amazonaws.com/generateAssistantResponse"]);
    } finally {
      if (prevCreateRespEnv === undefined) {
        delete process.env.MAPIGATE_KIRO_CREATE_RESPONSE;
      } else {
        process.env.MAPIGATE_KIRO_CREATE_RESPONSE = prevCreateRespEnv;
      }
      global.fetch = originalFetch;
    }
  });

  it("parses x-amzn-kiro-ratelimit-retry-after / retry-after and skips slow 429 inline retry", async () => {
    const { parseKiroRetryAfterMs } = await import("../src/providers/runtime/kiro/createResponseConverter.js");
    const { executeKiroCreateResponse } = await import("../src/providers/runtime/kiro/createResponse.js");

    assert.equal(
      parseKiroRetryAfterMs(new Headers({ "x-amzn-kiro-ratelimit-retry-after": "2200" })),
      2200
    );
    assert.equal(parseKiroRetryAfterMs(new Headers({ "retry-after": "3" })), 3000);
    assert.equal(
      parseKiroRetryAfterMs(new Headers(), JSON.stringify({ retryAfterMilliseconds: 1800 })),
      1800
    );

    // Long server hint (> 5000ms) skips inline retry and returns 429 immediately for Combo failover
    let attempts = 0;
    const mockRes: any = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader() {},
      flushHeaders() {},
      status() { return this; },
      json() { return this; },
    };

    const failFastResult = await executeKiroCreateResponse({
      context: {
        req: { headers: {}, body: {} } as any,
        res: mockRes,
        clientFormat: "openai",
        targetModel: "claude-opus-5.5",
        targetFormat: "openai",
        body: { stream: false, messages: [{ role: "user", content: "hi" }] },
        requestId: "test_retry_after_long",
        startTime: Date.now(),
      },
      upstreamModel: "claude-opus-5.5",
      region: "us-east-1",
      headers: { Authorization: "Bearer test-token" },
      effectiveProxy: "",
      isStreaming: false,
      retryDelayMs: 10,
      fetchFn: async () => {
        attempts++;
        return new Response("too many requests", {
          status: 429,
          headers: { "x-amzn-kiro-ratelimit-retry-after": "30000" },
        });
      },
    });

    assert.equal(attempts, 1, "Must NOT waste retry or stall when retry-after > 5000ms");
    assert.equal(failFastResult.ok, false);
    assert.equal(failFastResult.status, 429);
    assert.equal(failFastResult.error, "too many requests");

    // 3-attempt strategy (1;max=3 -> 2;max=3 -> 3;max=3) matching Kiro IDE QClientRetryStrategy
    const seenAttempts: string[] = [];
    let seenUa = "";
    let seenFallback = "";
    const okAttempt3 = await executeKiroCreateResponse({
      context: {
        req: { headers: {}, body: {} } as any,
        res: mockRes,
        clientFormat: "openai",
        targetModel: "claude-opus-5.5",
        targetFormat: "openai",
        body: { stream: false, messages: [{ role: "user", content: "hi" }] },
        requestId: "test_retry_attempt3",
        startTime: Date.now(),
      },
      upstreamModel: "claude-opus-5.5",
      region: "us-east-1",
      headers: { Authorization: "Bearer test-token" },
      effectiveProxy: "",
      isStreaming: false,
      retryDelayMs: 0,
      fetchFn: async (_url: any, init: any) => {
        const hdrs = init?.headers || {};
        seenUa = hdrs["User-Agent"] || "";
        seenFallback = hdrs["x-amzn-kiro-fallback"] || "";
        seenAttempts.push(hdrs["x-amzn-kiro-attempt"]);
        if (seenAttempts.length < 3) {
          return new Response(JSON.stringify({ message: "rate_limit_exceeded" }), { status: 429 });
        }
        return new Response(
          JSON.stringify({
            id: "resp_3",
            output: [{ type: "message", content: [{ type: "output_text", text: "Recovered on 3" }] }],
            usage: { input_tokens: 5, output_tokens: 3 },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      },
    });

    assert.equal(okAttempt3.ok, true);
    assert.deepEqual(seenAttempts, ["1;max=3", "2;max=3", "3;max=3"]);
    assert.equal(seenFallback, "0;max=0");
    assert.ok(seenUa.startsWith("KiroIDE/") && seenUa.includes("KAS/") && seenUa.includes("md/appVersion-"));
  });

  it("honors UI customHeaders overrides/disables and handles output_item.done tool arguments fallback", async () => {
    const { executeKiro } = await import("../src/providers/runtime/kiro/executor.js");
    const { executeKiroCreateResponse } = await import("../src/providers/runtime/kiro/createResponse.js");
    const { metadata } = await import("../src/providers/runtime/kiro/metadata.js");

    assert.equal(metadata.baseUrl, "https://runtime.us-east-1.kiro.dev/v1/responses");
    assert.equal(metadata.defaultHeaders?.["x-amzn-kiro-origin"], "AI_EDITOR");
    assert.equal(metadata.defaultHeaders?.["x-amzn-codewhisperer-optout"], "true");
    assert.ok(metadata.defaultHeaders?.["User-Agent"]?.startsWith("KiroIDE/"));
    assert.ok(!metadata.defaultHeaders?.["User-Agent"]?.includes("acp-client"));
    assert.ok(!metadata.defaultHeaders?.["User-Agent"]?.includes("aws-sdk-js"));

    let capturedHeaders: Record<string, string> = {};
    const originalFetch = global.fetch;
    global.fetch = (async (_url: any, init: any) => {
      capturedHeaders = init?.headers || {};
      return new Response(
        JSON.stringify({
          id: "resp_custom_hdr",
          output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
          usage: { input_tokens: 3, output_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as any;

    const makeRes = () => {
      const chunks: string[] = [];
      return {
        chunks,
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        setHeader() { this.headersSent = true; },
        flushHeaders() {},
        status() { return this; },
        json() { return this; },
        write(c: string) { chunks.push(c); return true; },
        end() { this.writableEnded = true; },
      };
    };

    try {
      await executeKiro({
        req: { headers: {}, body: {} } as any,
        res: makeRes() as any,
        clientFormat: "openai",
        targetModel: "claude-opus-5.5",
        targetFormat: "openai",
        provider: {
          customHeaders: {
            "User-Agent": "",
            "x-amzn-kiro-origin": "CUSTOM_ORIGIN",
          },
        } as any,
        account: {
          id: "acc_hdr_test",
          name: "hdr",
          rawApiKey: "aoa_hdr",
          providerSpecificData: { authMethod: "builder-id" },
        } as any,
        body: { stream: false, messages: [{ role: "user", content: "hi" }] },
        requestId: "req_hdr_override",
        startTime: Date.now(),
      });

      assert.equal(capturedHeaders["User-Agent"], undefined, "Empty customHeader must disable User-Agent");
      assert.equal(capturedHeaders["x-amzn-kiro-origin"], "CUSTOM_ORIGIN", "Custom header must override default");
    } finally {
      global.fetch = originalFetch;
    }

    // Streaming tool call where arguments arrive only on output_item.done (no delta events)
    const doneArgsSse = [
      'data: {"type":"response.output_item.added","item":{"id":"fc_1","call_id":"call_done_1","type":"function_call","name":"read_file","arguments":""}}\n\n',
      'data: {"type":"response.output_item.done","item":{"id":"fc_1","call_id":"call_done_1","type":"function_call","name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}\n\n',
      'data: {"type":"response.completed","response":{"id":"r_fc","status":"completed","usage":{"input_tokens":5,"output_tokens":4}}}\n\n',
    ].join("");

    const streamRes = makeRes();
    const fcResult = await executeKiroCreateResponse({
      context: {
        req: { headers: {}, body: {} } as any,
        res: streamRes as any,
        clientFormat: "openai",
        targetModel: "claude-opus-5.5",
        targetFormat: "openai",
        body: { stream: true, messages: [{ role: "user", content: "read" }] },
        requestId: "req_done_args",
        startTime: Date.now(),
      },
      upstreamModel: "claude-opus-5.5",
      region: "us-east-1",
      headers: { Authorization: "Bearer test-token" },
      effectiveProxy: "",
      isStreaming: true,
      retryDelayMs: 0,
      fetchFn: async () =>
        new Response(doneArgsSse, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    });

    assert.equal(fcResult.ok, true);
    const joined = streamRes.chunks.join("");
    assert.ok(joined.includes('"name":"read_file"'));
    assert.ok(joined.includes('{\\"path\\":\\"a.ts\\"}'));
  });

  it("supports Kiro 1.6.2 models, partition endpoints, TokenType mapping, and PGa reasoning fields", async () => {
    const {
      normalizeKiroUpstreamModelId,
      buildKiroServiceEndpoint,
    } = await import("../src/providers/runtime/kiro/models.js");
    const { KIRO_DEFAULT_REGION, resolveKiroTokenType } = await import("../src/providers/runtime/kiro/constants.js");
    const { buildKiroCreateResponsePayload, buildKiroCreateResponseUrl } = await import(
      "../src/providers/runtime/kiro/createResponseConverter.js"
    );

    assert.equal(KIRO_DEFAULT_REGION, "us-east-1");
    assert.equal(buildKiroCreateResponseUrl(""), "https://runtime.us-east-1.kiro.dev/v1/responses");
    assert.equal(buildKiroCreateResponseUrl("   "), "https://runtime.us-east-1.kiro.dev/v1/responses");
    assert.equal(buildKiroCreateResponseUrl("us-west-2"), "https://runtime.us-east-1.kiro.dev/v1/responses");

    assert.equal(normalizeKiroUpstreamModelId("gpt-6.2-sol"), "gpt-6.2-sol");
    assert.equal(normalizeKiroUpstreamModelId("gpt-6.2-astra"), "gpt-6.2-astra");
    assert.equal(normalizeKiroUpstreamModelId("gpt-6.1-terra"), "gpt-6.1-terra");
    assert.equal(normalizeKiroUpstreamModelId("gpt-6.1-sol"), "gpt-6.1-sol");
    assert.equal(normalizeKiroUpstreamModelId("kirin-inference-glm"), "kirin-inference-glm");

    assert.equal(buildKiroServiceEndpoint("runtime", "eu-central-1"), "https://runtime.eu-central-1.kiro.dev");
    assert.equal(buildKiroServiceEndpoint("management", "us-gov-east-1"), "https://management.us-gov-east-1.kiro.dev");
    assert.equal(buildKiroServiceEndpoint("q", "us-gov-west-1"), "https://q-fips.us-gov-west-1.amazonaws.com");
    assert.equal(buildKiroServiceEndpoint("runtime", "us-iso-east-1"), "https://kiro-runtime.us-iso-east-1.c2s.ic.gov");

    assert.equal(resolveKiroTokenType("IdC"), "SSO_OIDC");
    assert.equal(resolveKiroTokenType("idc"), "SSO_OIDC");
    assert.equal(resolveKiroTokenType("machine_token"), "KIRO_MACHINE_TOKEN");
    assert.equal(resolveKiroTokenType("external_idp"), "EXTERNAL_IDP");
    assert.equal(resolveKiroTokenType("api-key"), "API_KEY");
    assert.equal(resolveKiroTokenType("google"), undefined);

    const adaptivePayload = buildKiroCreateResponsePayload(
      {
        messages: [{ role: "user", content: "hi" }],
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: "xhigh" },
      },
      "claude-opus-5",
      true
    );
    assert.deepEqual(adaptivePayload.reasoning, {
      type: "adaptive",
      effort: "xhigh",
      summary: "summarized",
    });

    const disabledPayload = buildKiroCreateResponsePayload(
      {
        messages: [{ role: "user", content: "hi" }],
        thinking: { type: "disabled" },
        output_config: { effort: "max" },
      },
      "claude-opus-5",
      true
    );
    assert.deepEqual(disabledPayload.reasoning, {
      type: "disabled",
      effort: "high",
    });
  });

  it("maps Kiro 1.6.42 CreateResponse error codes and falls back to activeToolIdx when delta lacks item_id", async () => {
    const { mapKiroCreateResponseError } = await import("../src/providers/runtime/kiro/createResponseConverter.js");
    const { executeKiroCreateResponse } = await import("../src/providers/runtime/kiro/createResponse.js");

    assert.equal(mapKiroCreateResponseError({ code: "too_many_requests", message: "slow down" }).status, 429);
    assert.equal(mapKiroCreateResponseError({ code: "insufficient_quota", message: "quota" }).status, 402);
    assert.equal(mapKiroCreateResponseError({ code: "invalid_request", message: "bad" }).status, 400);
    assert.equal(mapKiroCreateResponseError({ code: "TEMPORARILY_SUSPENDED", message: "suspended" }).status, 403);
    assert.equal(
      mapKiroCreateResponseError({ code: "UNAUTHORIZED_WORKSPACE_CONTEXT_FEATURE_ACCESS", message: "denied" }).status,
      403
    );
    assert.equal(mapKiroCreateResponseError({ code: "THINKING_SIGNATURE_INVALID", message: "sig" }).status, 400);
    assert.equal(mapKiroCreateResponseError({ code: "IMAGE_SIZE_EXCEEDED", message: "img" }).status, 400);
    assert.equal(mapKiroCreateResponseError({ code: "INSUFFICIENT_MODEL_CAPACITY", message: "cap" }).status, 429);
    assert.equal(mapKiroCreateResponseError({ code: "MODEL_TEMPORARILY_UNAVAILABLE", message: "down" }).status, 503);

    const multiToolSse = [
      'data: {"type":"response.output_item.added","item":{"id":"fc_a","call_id":"call_a","type":"function_call","name":"tool_a","arguments":""}}\n\n',
      'data: {"type":"response.function_call_arguments.delta","delta":"{\\"x\\":1}"}\n\n',
      'data: {"type":"response.output_item.added","item":{"id":"fc_b","call_id":"call_b","type":"function_call","name":"tool_b","arguments":""}}\n\n',
      'data: {"type":"response.function_call_arguments.delta","delta":"{\\"y\\":2}"}\n\n',
      'data: {"type":"response.completed","response":{"id":"r_multi","status":"completed","usage":{"input_tokens":5,"output_tokens":4}}}\n\n',
    ].join("");

    const chunks: string[] = [];
    const mockRes: any = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader() { this.headersSent = true; },
      flushHeaders() {},
      write(chunk: string) { chunks.push(chunk); return true; },
      end() { this.writableEnded = true; },
    };

    const res = await executeKiroCreateResponse({
      context: {
        req: { headers: {}, body: {} } as any,
        res: mockRes,
        clientFormat: "openai",
        targetModel: "claude-opus-5.5",
        targetFormat: "openai",
        body: { stream: true, messages: [{ role: "user", content: "run tools" }] },
        requestId: "req_multi_tool_active_idx",
        startTime: Date.now(),
      },
      upstreamModel: "claude-opus-5.5",
      region: "us-east-1",
      headers: { Authorization: "Bearer test-token" },
      effectiveProxy: "",
      isStreaming: true,
      retryDelayMs: 0,
      fetchFn: async () =>
        new Response(multiToolSse, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    });

    assert.equal(res.ok, true);
    const parsed = chunks
      .flatMap((c) => c.split("\n"))
      .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
      .map((l) => JSON.parse(l.slice(6)));
    const argDeltas = parsed
      .map((p) => p.choices?.[0]?.delta?.tool_calls?.[0])
      .filter((tc) => tc && tc.function?.arguments);

    assert.deepEqual(argDeltas, [
      { index: 0, function: { arguments: '{"x":1}' } },
      { index: 1, function: { arguments: '{"y":2}' } },
    ]);
  });

  it("extracts supportedEfforts and reasoning capability from Kiro ListAvailableModels schema", async () => {
    const { extractModelsFromPayload } = await import("../src/core/scanner/payloadExtractor.js");
    const extracted = extractModelsFromPayload(
      {
        models: [
          {
            modelId: "claude-opus-5",
            modelName: "Claude Opus 5",
            supportedInputTypes: ["TEXT", "IMAGE"],
            tokenLimits: { maxInputTokens: 200000 },
            additionalModelRequestFieldsSchema: {
              properties: {
                output_config: {
                  properties: {
                    effort: { enum: ["low", "medium", "high", "xhigh", "max"] },
                  },
                },
                thinking: {
                  properties: {
                    type: { enum: ["adaptive", "disabled"] },
                  },
                },
              },
            },
          },
          {
            modelId: "amazon-ergo",
            modelName: "Amazon Ergo",
            supportedInputTypes: ["TEXT"],
            additionalModelRequestFieldsSchema: {
              properties: {
                reasoning: {
                  properties: {
                    effort: { enum: ["low", "medium", "high"] },
                  },
                },
              },
            },
          },
        ],
      },
      "kiro"
    );

    assert.equal(extracted.length, 2);
    assert.deepEqual(extracted[0].supportedEfforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(extracted[0].capabilities?.vision, true);
    assert.equal(extracted[0].capabilities?.reasoning, true);
    assert.equal(extracted[0].contextLength, 200000);

    assert.deepEqual(extracted[1].supportedEfforts, ["low", "medium", "high"]);
    assert.equal(extracted[1].capabilities?.reasoning, true);
  });
});
