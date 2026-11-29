import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  waitForDrainOrClose,
  pipeSSE,
  createClientAbortSignal,
  fetchRouter,
  getRouterDispatcher,
  clearRouterDispatcher,
} from "../src/mitm/handlers/base.js";
import { interceptKiro } from "../src/mitm/handlers/kiro/interceptor.js";

class MockResponse extends EventEmitter {
  public writableEnded = false;
  public destroyed = false;
  public writableNeedDrain = false;
  public writtenChunks: string[] = [];
  public writeReturns = true;

  writeHead(_status: number, _headers?: any) {
    return this;
  }

  write(chunk: any) {
    this.writtenChunks.push(String(chunk));
    return this.writeReturns;
  }

  end() {
    this.writableEnded = true;
    return this;
  }
}

describe("Stream Backpressure & Downstream Disconnect Cancellation", () => {
  describe("waitForDrainOrClose", () => {
    it("resolves immediately when res is already destroyed", async () => {
      const mockRes = new MockResponse();
      mockRes.destroyed = true;

      let resolved = false;
      await waitForDrainOrClose(mockRes as any);
      resolved = true;
      assert.equal(resolved, true);
    });

    it("resolves when drain event is emitted", async () => {
      const mockRes = new MockResponse();

      let resolved = false;
      const waitPromise = waitForDrainOrClose(mockRes as any).then(() => {
        resolved = true;
      });

      assert.equal(resolved, false);
      mockRes.emit("drain");
      await waitPromise;
      assert.equal(resolved, true);
    });

    it("resolves when close event is emitted", async () => {
      const mockRes = new MockResponse();

      let resolved = false;
      const waitPromise = waitForDrainOrClose(mockRes as any).then(() => {
        resolved = true;
      });

      assert.equal(resolved, false);
      mockRes.emit("close");
      await waitPromise;
      assert.equal(resolved, true);
    });

    it("resolves when socket has already flushed (writableLength === 0 and socket.writableNeedDrain === false) without drain event", async () => {
      const mockRes = new MockResponse() as any;
      mockRes.writableNeedDrain = true;
      mockRes.writableLength = 0;
      mockRes.socket = { writableNeedDrain: false, writableLength: 0 };

      let resolved = false;
      await waitForDrainOrClose(mockRes).then(() => {
        resolved = true;
      });
      assert.equal(resolved, true);
    });
  });

  describe("pipeSSE downstream disconnect cancellation", () => {
    it("cancels upstream stream reader when client disconnects (close event)", async () => {
      let cancelCalled = false;
      const chunks = ["data: chunk1\n\n", "data: chunk2\n\n", "data: chunk3\n\n"];
      let readIdx = 0;

      const mockStream = new ReadableStream({
        async pull(controller) {
          if (readIdx < chunks.length) {
            // Simulate network latency between chunks
            await new Promise((r) => setTimeout(r, 20));
            controller.enqueue(new TextEncoder().encode(chunks[readIdx++]));
          } else {
            controller.close();
          }
        },
        cancel() {
          cancelCalled = true;
        },
      });

      const mockRouterResponse = new Response(mockStream, {
        headers: { "Content-Type": "text/event-stream" },
      });

      const mockRes = new MockResponse();

      const pipePromise = pipeSSE(mockRouterResponse, mockRes as any);

      // Simulate client aborting after first chunk starts
      await new Promise((r) => setTimeout(r, 10));
      mockRes.emit("close");

      await pipePromise;
      assert.equal(cancelCalled, true, "Upstream reader.cancel() should be triggered on client close");
    });
  });

  describe("pipeSSE backpressure handling", () => {
    it("pauses reading and awaits drain when res.write returns false", async () => {
      let drainAwaited = false;
      const mockRes = new MockResponse();
      mockRes.writeReturns = false; // Trigger backpressure on first write

      const chunks = ["data: block1\n\n", "data: block2\n\n"];
      let readCount = 0;

      const mockStream = new ReadableStream({
        async pull(controller) {
          if (readCount < chunks.length) {
            controller.enqueue(new TextEncoder().encode(chunks[readCount++]));
          } else {
            controller.close();
          }
        },
      });

      const mockRouterResponse = new Response(mockStream, {
        headers: { "Content-Type": "text/event-stream" },
      });

      const pipePromise = pipeSSE(mockRouterResponse, mockRes as any);

      // Give event loop ticks to process first chunk and hit backpressure
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(mockRes.writtenChunks.length, 1, "Should pause after first write returned false");

      // Now emit drain
      drainAwaited = true;
      mockRes.writeReturns = true;
      mockRes.emit("drain");

      await pipePromise;
      assert.equal(drainAwaited, true);
      assert.equal(mockRes.writtenChunks.length, 2, "Should resume writing after drain");
    });
  });

  describe("createClientAbortSignal and fetchRouter pre-header cancellation", () => {
    it("aborts signal when res emits close before writableEnded", () => {
      const mockReq = new EventEmitter() as any;
      const mockRes = new MockResponse() as any;
      const { signal, cleanup } = createClientAbortSignal(mockReq, mockRes);

      assert.equal(signal.aborted, false);
      mockRes.emit("close");
      assert.equal(signal.aborted, true);
      cleanup();
    });

    it("does not abort signal when res closes normally after writableEnded", () => {
      const mockReq = new EventEmitter() as any;
      const mockRes = new MockResponse() as any;
      const { signal, cleanup } = createClientAbortSignal(mockReq, mockRes);

      mockRes.end();
      mockRes.emit("close");
      assert.equal(signal.aborted, false);
      cleanup();
    });

    it("interceptKiro aborts in-flight fetchRouter request when client disconnects before headers arrive", async () => {
      const originalFetch = globalThis.fetch;
      let capturedSignal: AbortSignal | undefined;
      let abortedEventFired = false;

      globalThis.fetch = ((_url: any, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          if (capturedSignal) {
            capturedSignal.addEventListener("abort", () => {
              abortedEventFired = true;
              const err = new Error("The operation was aborted");
              err.name = "AbortError";
              reject(err);
            });
          }
        });
      }) as typeof fetch;

      const mockReq = new EventEmitter() as any;
      mockReq.url = "/v1/responses";
      mockReq.headers = { host: "runtime.us-east-1.kiro.dev" };
      const mockRes = new MockResponse() as any;

      try {
        const bodyBuf = Buffer.from(JSON.stringify({ model: "gemini-4-neon", input: "hello" }));
        const interceptPromise = interceptKiro(mockReq, mockRes, bodyBuf, "combo/gemini-4-neon");

        await new Promise((r) => setTimeout(r, 10));
        assert.ok(capturedSignal, "fetchRouter should receive an AbortSignal");
        assert.equal(capturedSignal.aborted, false);

        mockRes.emit("close");
        await interceptPromise;

        assert.equal(abortedEventFired, true, "In-flight fetchRouter call must be aborted on client close");
        assert.equal(mockRes.writtenChunks.length, 0, "Should not write 500 error body to disconnected client");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("fetchRouter forwards AbortSignal and router dispatcher initializes cleanly", async () => {
      const dispatcher = getRouterDispatcher();
      assert.ok(dispatcher);
      await clearRouterDispatcher();

      const originalFetch = globalThis.fetch;
      const ac = new AbortController();
      let seenSignal: AbortSignal | undefined;
      globalThis.fetch = (async (_url: any, init?: RequestInit) => {
        seenSignal = init?.signal ?? undefined;
        return new Response("{}", { status: 200 });
      }) as typeof fetch;

      try {
        const res = await fetchRouter({ model: "test" }, "/v1/responses", {}, { signal: ac.signal });
        assert.equal(res.status, 200);
        assert.equal(seenSignal, ac.signal);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
});
