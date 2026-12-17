process.env.NODE_ENV = "test";

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ResponseLogger, type LogSuccessOptions } from "../src/server/proxy/responseLogger.js";
import { streamKiroCreateResponse } from "../src/providers/runtime/kiro/createResponseStream.js";

function kiroSseStream(events: Array<Record<string, any>>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(ev)}\n\n`));
      }
      controller.close();
    },
  });
}

function mockRes() {
  const chunks: string[] = [];
  return {
    chunks,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {},
    flushHeaders() {},
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    once() {},
    off() {},
  };
}

function mockContext(res: any): any {
  return {
    req: { headers: { "content-type": "application/json" }, body: { model: "combo/auto", stream: true } },
    res,
    clientFormat: "responses",
    startTime: Date.now(),
    requestId: "req-stream-trace-1",
    reqTag: "KIRO",
    rtkStats: { compressedTokens: 1270, tokensSaved: 921 },
    account: { id: "acc-1", name: "Test Kiro" },
    rawModel: "combo/auto",
  };
}

describe("Kiro streaming payload trace", () => {
  const originalLogSuccess = ResponseLogger.logSuccess;

  afterEach(() => {
    ResponseLogger.logSuccess = originalLogSuccess;
  });

  it("supplies providerRequest/providerResponse/clientResponse to logSuccess on a successful stream", async () => {
    let captured: LogSuccessOptions | undefined;
    ResponseLogger.logSuccess = (opts: LogSuccessOptions) => {
      captured = opts;
      return 0;
    };

    const upstream = kiroSseStream([
      { type: "response.output_text.delta", delta: "Hello " },
      { type: "response.output_text.delta", delta: "world" },
      {
        type: "response.completed",
        response: {
          status: "completed",
          usage: {
            input_tokens: 1270,
            input_tokens_details: { cached_tokens: 100 },
            output_tokens: 2,
          },
        },
      },
    ]);

    const upstreamRes = new Response(upstream, {
      status: 200,
      headers: { "content-type": "text/event-stream", "x-amzn-requestid": "abc-123" },
    });

    const res = mockRes();
    const result = await streamKiroCreateResponse({
      upstreamRes,
      res,
      context: mockContext(res),
      rawModel: "combo/auto",
      targetModel: "auto",
      responseId: "chatcmpl-req-stream-trace-1",
      created: Math.floor(Date.now() / 1000),
      providerRequest: {
        url: "https://codewhisperer.example/v1/responses",
        headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
        body: { model: "auto", stream: true },
      },
    });

    assert.equal(result.ok, true);
    assert.ok(captured, "logSuccess must be called");

    // providerRequest threaded from caller
    assert.ok(captured!.providerRequest, "providerRequest must be supplied");
    assert.equal(captured!.providerRequest!.url, "https://codewhisperer.example/v1/responses");
    assert.equal(captured!.providerRequest!.body.model, "auto");

    // providerResponse captured from upstream status + headers
    assert.ok(captured!.providerResponse, "providerResponse must be supplied");
    assert.equal(captured!.providerResponse!.status, 200);
    assert.equal(captured!.providerResponse!.headers["x-amzn-requestid"], "abc-123");

    // clientResponse has a non-empty assembled body reflecting the streamed message
    assert.ok(captured!.clientResponse, "clientResponse must be supplied");
    assert.equal(captured!.clientResponse!.status, 200);
    const body: any = captured!.clientResponse!.body;
    assert.ok(body && typeof body === "object", "clientResponse.body must be a non-empty object");
    assert.equal(body.choices[0].message.content, "Hello world");
    assert.equal(body.usage.prompt_tokens, 1270);
    assert.equal(body.usage.prompt_tokens_details.cached_tokens, 100);
  });
});
