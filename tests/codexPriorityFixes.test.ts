import test from "node:test";
import assert from "node:assert/strict";
import { CodexProvider } from "../src/providers/runtime/codex/provider.js";
import { PerplexityProvider } from "../src/providers/catalog/perplexity/provider.js";
import { OpenCodeProvider } from "../src/providers/runtime/opencode/provider.js";
import { stripCodexUnsupportedPatterns } from "../src/providers/runtime/codex/schemaSanitizer.js";
import { handleFallbackChat } from "../src/providers/composite/combo/fallbackStrategy.js";
import { ComboProvider } from "../src/providers/composite/combo/provider.js";
import { executeSingleModel } from "../src/server/proxy/singleModelExecutor.js";
import { runProxyPipeline } from "../src/server/proxy/pipeline.js";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";
import { LoadBalancer } from "../src/core/router/loadBalancer.js";
import { getProviderCircuitBreaker } from "../src/core/resilience/index.js";
import type { ProviderRequestContext } from "../src/providers/core/types.js";

function response() {
  const chunks: string[] = [];
  const res: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() { return this; },
    flushHeaders() { this.headersSent = true; },
    write(chunk: string) { this.headersSent = true; chunks.push(chunk); return true; },
    end() { this.writableEnded = true; return this; },
    status() { return this; },
    json(value: unknown) { this.headersSent = true; this.writableEnded = true; this.body = value; return this; },
    once() { return this; },
    removeListener() { return this; },
    chunks,
  };
  return res;
}

function context(res: any, format: ProviderRequestContext["clientFormat"] = "responses", stream = true): ProviderRequestContext {
  return {
    req: { headers: {}, path: "/v1/responses", method: "POST" } as any,
    res,
    clientFormat: format,
    targetFormat: "openai-responses",
    targetModel: "gpt-test",
    rawModel: "gpt-test",
    body: { model: "gpt-test", messages: [{ role: "user", content: "hi" }], stream },
    account: { id: "test", name: "Test", rawApiKey: "test-token" } as any,
    provider: { id: "codex", name: "Codex", baseUrl: "https://example.invalid/v1/responses", format: "openai-responses" } as any,
    requestId: "codex-priority-test",
    startTime: Date.now(),
    clientTool: "test",
    rtkStats: { compressedTokens: 0, tokensSaved: 0 },
  };
}

function event(type: string, data: Record<string, unknown> = {}, newline = "\n"): string {
  return `event: ${type}${newline}data: ${JSON.stringify({ type, ...data })}${newline}${newline}`;
}

const preamble = event("response.created", { response: { id: "resp_1" } })
  + event("response.in_progress", { response: { id: "resp_1" } })
  + event("response.metadata", { metadata: { source: "test" } });
const overload = event("response.failed", { response: { error: { code: "server_is_overloaded", message: "Overloaded" } } });
const delta = event("response.output_text.delta", { delta: "hello" });
const completed = event("response.completed", { response: { id: "resp_1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }] } });

function stream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function sse(chunks: string[]): Response {
  return new Response(stream(chunks), { headers: { "content-type": "text/event-stream" } });
}

async function withFetch(handler: typeof fetch, run: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try { await run(); } finally { globalThis.fetch = original; }
}

test("metadata before an overload does not commit any client format", async () => {
  await withFetch((async () => sse([preamble, overload])) as typeof fetch, async () => {
    for (const format of ["openai", "anthropic", "responses"] as const) {
      const res = response();
      const result = await new CodexProvider().execute(context(res, format));
      assert.equal(result.ok, false, format);
      assert.equal(res.headersSent, false, format);
      assert.deepEqual(res.chunks, [], format);
    }
  });
});

test("fragmented CRLF metadata reaches the client in order when output starts", async () => {
  const wire = event("response.created", {}, "\r\n") + event("response.metadata", { metadata: { source: "test" } }, "\r\n")
    + event("response.output_text.delta", { delta: "hello" }, "\r\n") + event("response.completed", { response: { output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }] } }, "\r\n");
  await withFetch((async () => sse([wire.slice(0, 17), wire.slice(17, 49), wire.slice(49)])) as typeof fetch, async () => {
    const res = response();
    const result = await new CodexProvider().execute(context(res));
    assert.equal(result.ok, true);
    const written = res.chunks.join("");
    assert.ok(written.indexOf("response.created") < written.indexOf("response.metadata"));
    assert.ok(written.indexOf("response.metadata") < written.indexOf("response.output_text.delta"));
    assert.match(written, /hello/);
  });
});

test("overload before output advances a real combo to the next provider", async () => {
  let attempts = 0;
  await withFetch((async () => sse([++attempts === 1 ? preamble + overload : preamble + delta + completed])) as typeof fetch, async () => {
    const res = response();
    const result = await handleFallbackChat({
      body: context(res).body,
      models: ["codex/first", "codex/second"],
      autoSwitch: false,
      log: { info() {}, warn() {} },
      handleSingleModel: async () => new CodexProvider().execute(context(res)),
    });
    assert.equal(result.ok, true);
    assert.equal(attempts, 2);
    assert.match(res.chunks.join(""), /hello/);
    assert.doesNotMatch(res.chunks.join(""), /Overloaded/);
  });
});

test("one account gets the overload error without a silent same-account retry", async () => {
  let attempts = 0;
  await withFetch((async () => { attempts++; return sse([preamble, overload]); }) as typeof fetch, async () => {
    const res = response();
    const result = await new CodexProvider().execute(context(res));
    assert.equal(result.ok, false);
    assert.equal(attempts, 1);
    assert.equal(res.headersSent, false);
  });
});

test("committed output prevents a combo from trying the next model", async () => {
  let attempts = 0;
  await withFetch((async () => { attempts++; return sse([preamble, delta, overload]); }) as typeof fetch, async () => {
    const res = response();
    const ctx = context(res);
    ctx.combo = { name: "test", models: ["codex/first", "codex/second"], strategy: "fallback" } as any;
    const result = await new ComboProvider().execute(ctx, async () => new CodexProvider().execute(ctx));
    assert.equal(result.ok, false);
    assert.equal(attempts, 1);
    assert.equal(res.headersSent, true);
    assert.match(res.chunks.join(""), /hello/);
    assert.match(res.chunks.join(""), /Overloaded/);
  });
});

test("OpenCode does not retry a rate-limit error after client output", async () => {
  let attempts = 0;
  const rateLimit = event("error", { error: { status: 429, message: "Rate limited" } });
  await withFetch((async () => { attempts++; return sse([delta, rateLimit]); }) as typeof fetch, async () => {
    const res = response();
    const ctx = context(res, "openai");
    ctx.provider = { id: "opencode", name: "OpenCode", baseUrl: "https://example.invalid", format: "openai-responses" } as any;
    const result = await new OpenCodeProvider().execute(ctx);
    assert.equal(result.ok, false);
    assert.equal(result.status, 429);
    assert.equal(attempts, 1);
    assert.equal(res.headersSent, true);
  });
});

test("Codex bootstrap recognizes CRLF frames and UTF-8 split at every byte", async () => {
  const wire = event("response.created", {}, "\r\n") + event("response.metadata", { message: "đường dẫn" }, "\r\n")
    + event("codex.rate_limits", {}, "\r\n") + event("codex.response.metadata", {}, "\r\n") + event("response.failed", { response: { error: { status: 429, message: "Rate limited" } } }, "\r\n");
  const bytes = new TextEncoder().encode(wire);
  await withFetch((async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); },
  }), { headers: { "content-type": "text/event-stream" } })) as typeof fetch, async () => {
    const res = response();
    const result = await new CodexProvider().execute(context(res));
    assert.equal(result.status, 429);
    assert.equal(res.headersSent, false);
  });
});

test("Codex bootstrap buffer releases at the reference event limit", async () => {
  const handshakes = Array.from({ length: 17 }, (_, i) => event("response.in_progress", { sequence_number: i })).join("");
  await withFetch((async () => sse([handshakes, overload])) as typeof fetch, async () => {
    const res = response();
    const result = await new CodexProvider().execute(context(res));
    assert.equal(result.ok, false);
    assert.equal(res.headersSent, true);
    assert.equal((res.chunks.join("").match(/event: response.in_progress/g) || []).length, 17);
    assert.match(res.chunks.join(""), /Overloaded/);
  });
});

test("Codex bootstrap releases before an oversized incomplete frame can stay uncommitted", async () => {
  const huge = event("response.metadata", { data: "a".repeat(256 * 1024) });
  const wire = event("response.created") + huge + overload;
  const split = wire.indexOf("data: ") + 6;
  await withFetch((async () => sse([wire.slice(0, split), wire.slice(split, -10), wire.slice(-10)])) as typeof fetch, async () => {
    const res = response();
    const result = await new CodexProvider().execute(context(res));
    assert.equal(result.ok, false);
    assert.equal(res.headersSent, true);
    const written = res.chunks.join("");
    assert.ok(written.indexOf("response.created") < written.indexOf("response.metadata"));
    assert.ok(written.indexOf("response.metadata") < written.indexOf("response.failed"));
  });
});

test("Codex bootstrap examines earlier failures in a large complete network chunk", async () => {
  await withFetch((async () => sse([preamble + overload + event("response.metadata", { padding: "a".repeat(256 * 1024) })])) as typeof fetch, async () => {
    const res = response();
    const result = await new CodexProvider().execute(context(res));
    assert.equal(result.ok, false);
    assert.equal(res.headersSent, false);
    assert.deepEqual(res.chunks, []);
  });
});

test("Codex bootstrap preserves explicit client errors and cancels an unread upstream body", async () => {
  let cancelled = false;
  const encoder = new TextEncoder();
  const upstream = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(preamble + event("error", { error: { status: 400, message: "Invalid input" } }))); },
    cancel() { cancelled = true; return new Promise<void>(() => {}); },
  });
  await withFetch((async () => new Response(upstream, { headers: { "content-type": "text/event-stream" } })) as typeof fetch, async () => {
    const res = response();
    const result = await new CodexProvider().execute(context(res));
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(result.error, "Invalid input");
    assert.equal(res.headersSent, false);
    assert.equal(cancelled, true);
    assert.equal(upstream.locked, false);
  });
});

test("non-Codex metadata retains the existing immediate-commit behavior", async () => {
  await withFetch((async () => sse([preamble, overload])) as typeof fetch, async () => {
    const res = response();
    const ctx = context(res);
    ctx.provider = { id: "perplexity", name: "Perplexity", baseUrl: "https://example.invalid/v1/agent", format: "openai" } as any;
    const result = await new PerplexityProvider().execute(ctx);
    assert.equal(result.ok, false);
    assert.equal(res.headersSent, true);
    assert.match(res.chunks.join(""), /response.metadata/);
  });
});

test("non-Codex Responses keeps preamble and output in order", async () => {
  await withFetch((async () => sse([event("response.created"), delta, completed])) as typeof fetch, async () => {
    const res = response();
    const ctx = context(res);
    ctx.provider = { id: "perplexity", name: "Perplexity", baseUrl: "https://example.invalid/v1/agent", format: "openai" } as any;
    const result = await new PerplexityProvider().execute(ctx);
    assert.equal(result.ok, true);
    const written = res.chunks.join("");
    assert.ok(written.indexOf("response.created") >= 0);
    assert.ok(written.indexOf("response.created") < written.indexOf("response.output_text.delta"));
  });
});

test("aborting a Codex bootstrap read does not send headers or retry a combo", async () => {
  const abort = new AbortController();
  let attempts = 0;
  await withFetch((async (_url: unknown, init?: RequestInit) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(preamble));
      init?.signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
    },
  }), { headers: { "content-type": "text/event-stream" } })) as typeof fetch, async () => {
    const res = response();
    const ctx = context(res);
    ctx.abortController = abort;
    ctx.combo = { name: "cancel-test", models: ["codex/first", "codex/second"], strategy: "fallback" } as any;
    const pending = new ComboProvider().execute(ctx, async () => {
      attempts++;
      try { return await new CodexProvider().execute(ctx); }
      catch (err) {
        if (abort.signal.aborted) return { ok: false, status: 499, error: "Client aborted request" };
        throw err;
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    abort.abort();
    const result = await pending;
    assert.equal(result.status, 499);
    assert.equal(attempts, 1);
    assert.equal(res.headersSent, false);
  });
});

test("Codex account selection fails over before headers", async () => {
  const originalFetch = globalThis.fetch;
  ProviderRepository.ensureProviderExists("codex");
  const saved = ProviderRepository.getProviderById("codex")!;
  ProviderRepository.saveProvider({ ...saved, isActive: true, strategy: "fill-first", models: [...new Set([...(saved.models || []), "gpt-test"])] });
  const ids = ["priority-codex-one", "priority-codex-two"];
  for (const [index, id] of ids.entries()) {
    ProviderRepository.addAccount({ id, providerId: "codex", name: id, rawApiKey: `priority-token-${index}`, isActive: true });
  }
  const options = (res: any) => ({
    req: { headers: {}, path: "/v1/responses", method: "POST" } as any,
    res,
    body: context(res).body,
    modelStr: "codex/gpt-test",
    clientFormat: "responses" as const,
    requestId: `priority-codex-${Date.now()}`,
    startTime: Date.now(),
    clientTool: "test",
    rawModel: "codex/gpt-test",
    rtkStats: { originalTokens: 0, compressedTokens: 0, tokensSaved: 0 },
  });
  try {
    LoadBalancer.reset();
    getProviderCircuitBreaker("codex").reset();
    let calls = 0;
    globalThis.fetch = (async (fetchUrl: any) => {
      // Count only upstream request attempts: internal quota lookups (wham/usage) during
      // failover account selection are not request attempts.
      if (!String(fetchUrl).includes("/codex/responses")) {
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return sse([++calls === 1 ? preamble + overload : preamble + delta + completed]);
    }) as typeof fetch;
    const res = response();
    assert.equal((await executeSingleModel(options(res))).ok, true);
    assert.equal(calls, 2);
    assert.match(res.chunks.join(""), /hello/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const id of ids) ProviderRepository.deleteAccount(id);
    ProviderRepository.saveProvider(saved);
    LoadBalancer.reset();
    getProviderCircuitBreaker("codex").reset();
  }
});

test("Codex retries stop after committed output for all client formats", async () => {
  await withFetch((async () => sse([preamble, delta, overload])) as typeof fetch, async () => {
    for (const format of ["responses", "openai", "anthropic"] as const) {
      const res = response();
      let attempts = 0;
      const ctx = context(res, format);
      ctx.combo = { name: `priority-${format}`, models: ["codex/first", "codex/second"], strategy: "fallback" } as any;
      const result = await new ComboProvider().execute(ctx, async () => { attempts++; return new CodexProvider().execute(ctx); });
      assert.equal(result.ok, false, format);
      assert.equal(attempts, 1, format);
      assert.equal(res.headersSent, true, format);
      assert.match(res.chunks.join(""), /hello/, format);
    }
  });
});

test("Codex tool schema strips unsupported constraints without changing literal data or schema map names", async () => {
  const schema = {
    type: "object",
    properties: {
      pattern: { type: "string", pattern: "^(?!bad).*$" },
      uniqueItems: { type: "array", uniqueItems: true, items: { pattern: "(?<=x)y" } },
      literal: { type: "string", pattern: "\\(?!safe)", default: { pattern: "\\p{Cc}", uniqueItems: true }, enum: [{ pattern: "\\p{Cc}", uniqueItems: true }] },
      characterClass: { type: "string", pattern: "[(?!]" },
    },
    $defs: { uniqueItems: { type: "array", uniqueItems: true }, pattern: { pattern: "(?<!a)b" } },
    definitions: { pattern: { pattern: "(?=x)" } },
    patternProperties: { uniqueItems: { uniqueItems: true } },
    dependentRequired: { uniqueItems: ["other"], pattern: ["uniqueItems"] },
    dependentSchemas: { uniqueItems: { type: "array", uniqueItems: true } },
    dependencies: { uniqueItems: ["other"], pattern: { pattern: "(?=x)" } },
    example: { pattern: "\\p{Cc}", uniqueItems: true },
    const: { pattern: "\\p{Cc}", uniqueItems: true },
    examples: [{ pattern: "\\p{Cc}", uniqueItems: true }],
    annotation: { pattern: "\\p{Cc}", uniqueItems: true },
    additionalProperties: { type: "array", uniqueItems: true },
    prefixItems: [{ type: "string", pattern: "(?=x)" }],
    allOf: [{ properties: { nested: { type: "array", uniqueItems: true } } }],
    "x-metadata": { pattern: "\\p{Cc}", uniqueItems: true },
  };
  const cleaned = stripCodexUnsupportedPatterns(schema);
  assert.equal(cleaned.properties.pattern.pattern, undefined);
  assert.equal(cleaned.properties.uniqueItems.uniqueItems, undefined);
  assert.deepEqual(cleaned.properties.literal, schema.properties.literal);
  assert.equal(cleaned.properties.uniqueItems.items.pattern, undefined);
  assert.deepEqual(cleaned.properties.characterClass, schema.properties.characterClass);
  assert.deepEqual(Object.keys(cleaned.$defs), ["uniqueItems", "pattern"]);
  assert.equal(cleaned.$defs.uniqueItems.uniqueItems, undefined);
  assert.equal(cleaned.$defs.pattern.pattern, undefined);
  assert.equal(cleaned.definitions.pattern.pattern, undefined);
  assert.equal(cleaned.patternProperties.uniqueItems.uniqueItems, undefined);
  assert.deepEqual(cleaned.dependentRequired, schema.dependentRequired);
  assert.deepEqual(cleaned.dependencies.uniqueItems, ["other"]);
  assert.equal(cleaned.dependentSchemas.uniqueItems.uniqueItems, undefined);
  assert.equal(cleaned.dependencies.pattern.pattern, undefined);
  assert.deepEqual(cleaned.example, schema.example);
  assert.deepEqual(cleaned.const, schema.const);
  assert.deepEqual(cleaned.examples, schema.examples);
  assert.deepEqual(cleaned.annotation, schema.annotation);
  assert.equal(cleaned.additionalProperties.uniqueItems, undefined);
  assert.equal(cleaned.prefixItems[0].pattern, undefined);
  assert.equal(cleaned.allOf[0].properties.nested.uniqueItems, undefined);
  assert.deepEqual(cleaned["x-metadata"], schema["x-metadata"]);
  assert.equal(schema.properties.pattern.pattern, "^(?!bad).*$");

  let captured: any;
  await withFetch((async (_url: unknown, init?: RequestInit) => {
    captured = JSON.parse(String(init?.body));
    return sse([preamble, delta, completed]);
  }) as typeof fetch, async () => {
    const res = response();
    const ctx = context(res, "openai");
    ctx.body.tools = [{ type: "function", function: { name: "inspect", parameters: schema } }];
    assert.equal((await new CodexProvider().execute(ctx)).ok, true);
    assert.deepEqual(captured.tools[0].parameters, cleaned);
    const other = new PerplexityProvider().transformRequestBody(ctx);
    assert.deepEqual(other.tools[0].parameters, schema);
  });
});

test("Codex request preserves dependency map keys and literal examples", async () => {
  const schema = {
    type: "object",
    properties: { uniqueItems: { type: "array", uniqueItems: true }, other: { type: "string" } },
    dependentRequired: { uniqueItems: ["other"] },
    example: { uniqueItems: ["first", "second"], pattern: "(?=literal)" },
  };
  let captured: any;
  await withFetch((async (_url: unknown, init?: RequestInit) => {
    captured = JSON.parse(String(init?.body));
    return sse([preamble, delta, completed]);
  }) as typeof fetch, async () => {
    for (const format of ["openai", "responses"] as const) {
      const ctx = context(response(), format);
      ctx.body.tools = format === "openai"
        ? [{ type: "function", function: { name: "inspect", parameters: schema } }]
        : [{ type: "function", name: "inspect", parameters: schema }];
      assert.equal((await new CodexProvider().execute(ctx)).ok, true);
      const parameters = captured.tools[0].parameters;
      assert.deepEqual(parameters.dependentRequired, schema.dependentRequired, format);
      assert.deepEqual(parameters.example, schema.example, format);
      assert.equal(parameters.properties.uniqueItems.uniqueItems, undefined, format);
    }
  });
});

test("SSE-to-JSON progressing chunks complete without waiting for an idle deadline", async () => {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const upstream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  await withFetch((async () => new Response(upstream, { headers: { "content-type": "text/event-stream" } })) as typeof fetch, async () => {
    const res = response();
    const pending = new CodexProvider().execute(context(res, "openai", false));
    controller.enqueue(encoder.encode(preamble));
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.enqueue(encoder.encode(delta));
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.enqueue(encoder.encode(completed));
    controller.close();
    assert.equal((await pending).ok, true);
    assert.equal(res.body.choices[0].message.content, "hello");
  });
});

test("SSE-to-JSON stalled reads wait until the existing abort signal", async () => {
  const abort = new AbortController();
  let cancelled = false;
  await withFetch((async (_url: unknown, init?: RequestInit) => {
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(preamble));
        init?.signal?.addEventListener("abort", () => { cancelled = true; controller.error(new DOMException("Aborted", "AbortError")); });
      },
    });
    return new Response(upstream, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch, async () => {
    const res = response();
    const ctx = context(res, "openai", false);
    ctx.abortController = abort;
    const pending = new CodexProvider().execute(ctx);
    const state = await Promise.race([pending.then(() => "resolved", () => "rejected"), new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 25))]);
    assert.equal(state, "waiting");
    assert.equal(res.headersSent, false);
    abort.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(cancelled, true);
  });
});

test("Codex statusless validation error after metadata preserves details and skips account failover", async () => {
  const invalidEvent = event("error", {
    error: {
      type: "invalid_request_error",
      code: "invalid_value",
      param: "input",
      message: "Invalid input.",
    },
  });
  const invalidFailed = event("response.failed", {
    response: {
      error: {
        type: "invalid_request_error",
        code: "invalid_value",
        message: "Invalid input.",
      },
    },
  });

  await withFetch((async () => sse([preamble, invalidEvent])) as typeof fetch, async () => {
    for (const format of ["responses", "openai", "anthropic"] as const) {
      const res = response();
      const result = await new CodexProvider().execute(context(res, format));
      assert.equal(result.ok, false, format);
      assert.equal(result.status, 400, format);
      assert.equal(result.error, "Invalid input.", format);
      assert.equal(result.errorType, "invalid_request_error", format);
      assert.equal(result.errorCode, "invalid_value", format);
      assert.equal(result.errorParam, "input", format);
      assert.equal(result.nonRetryable, false, format);
      assert.equal(res.headersSent, false, format);
    }
  });

  await withFetch((async () => sse([preamble, invalidFailed])) as typeof fetch, async () => {
    const res = response();
    const result = await new CodexProvider().execute(context(res, "responses"));
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(result.errorType, "invalid_request_error");
    assert.equal(result.errorCode, "invalid_value");
    assert.equal(res.headersSent, false);
  });

  const originalFetch = globalThis.fetch;
  ProviderRepository.ensureProviderExists("codex");
  const saved = ProviderRepository.getProviderById("codex")!;
  ProviderRepository.saveProvider({ ...saved, isActive: true, strategy: "fill-first", models: [...new Set([...(saved.models || []), "gpt-test"])] });
  const ids = ["priority-codex-val-1", "priority-codex-val-2"];
  for (const [index, id] of ids.entries()) {
    ProviderRepository.addAccount({ id, providerId: "codex", name: id, rawApiKey: `priority-val-token-${index}`, isActive: true });
  }
  const makeOptions = (res: any, format: ProviderRequestContext["clientFormat"] = "responses") => ({
    req: { headers: {}, path: "/v1/responses", method: "POST" } as any,
    res,
    body: context(res, format).body,
    modelStr: "codex/gpt-test",
    clientFormat: format,
    requestId: `priority-val-${format}-${Date.now()}`,
    startTime: Date.now(),
    clientTool: "test",
    rawModel: "codex/gpt-test",
    rtkStats: { originalTokens: 0, compressedTokens: 0, tokensSaved: 0 },
  });

  try {
    LoadBalancer.reset();
    getProviderCircuitBreaker("codex").reset();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return sse([preamble, invalidEvent]);
    }) as typeof fetch;

    const singleRes = response();
    const singleResult = await executeSingleModel(makeOptions(singleRes, "responses"));
    assert.equal(singleResult.ok, false);
    assert.equal(singleResult.status, 400);
    assert.equal(singleResult.errorType, "invalid_request_error");
    assert.equal(singleResult.errorCode, "invalid_value");
    assert.equal(calls, 1);
    assert.equal(getProviderCircuitBreaker("codex").getSnapshot().failureCount, 0);

    // Explicit numeric 400 also stays on a single account without tripping breaker
    calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return sse([preamble, event("error", { error: { status: 400, message: "Explicit bad request" } })]);
    }) as typeof fetch;
    const explicit400Result = await executeSingleModel(makeOptions(response(), "responses"));
    assert.equal(explicit400Result.status, 400);
    assert.equal(calls, 1);
    assert.equal(getProviderCircuitBreaker("codex").getSnapshot().failureCount, 0);

    // Pipeline preserves upstream status/type/code for all client formats
    for (const format of ["responses", "openai", "anthropic"] as const) {
      calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return sse([preamble, invalidEvent]);
      }) as typeof fetch;
      let statusCode = 0;
      const pipeRes = response();
      pipeRes.status = (code: number) => { statusCode = code; return pipeRes; };
      await runProxyPipeline({ headers: {}, path: "/v1/responses", method: "POST", body: { model: "codex/gpt-test", messages: [{ role: "user", content: "hi" }], stream: true } } as any, pipeRes, format);
      assert.equal(calls, 1, format);
      assert.equal(statusCode, 400, format);
      assert.equal(pipeRes.body.error.type, "invalid_request_error", format);
      assert.equal(pipeRes.body.error.message, "Invalid input.", format);
      if (format !== "anthropic") {
        assert.equal(pipeRes.body.error.code, "invalid_value", format);
        assert.equal(pipeRes.body.error.param, "input", format);
      }
    }

    // Statusless overload, statusless rate-limit, and explicit 429 trigger multi-account failover
    for (const errPayload of [
      event("error", { error: { type: "service_unavailable_error", code: "server_is_overloaded", message: "Overloaded" } }),
      event("error", { error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Rate limit" } }),
      event("error", { error: { status: 429, message: "Explicit 429" } }),
    ]) {
      LoadBalancer.reset();
      getProviderCircuitBreaker("codex").reset();
      calls = 0;
      globalThis.fetch = (async (fetchUrl: any) => {
        // Count only upstream request attempts: internal quota lookups (wham/usage) during
        // failover account selection are not request attempts.
        if (!String(fetchUrl).includes("/codex/responses")) {
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return sse([++calls === 1 ? preamble + errPayload : preamble + delta + completed]);
      }) as typeof fetch;
      const failoverRes = response();
      const failoverResult = await executeSingleModel(makeOptions(failoverRes, "responses"));
      assert.equal(failoverResult.ok, true);
      assert.equal(calls, 2);
      assert.match(failoverRes.chunks.join(""), /hello/);
    }

    // Combo path with all members rejecting returns preserved 400 validation envelope without cooldown
    globalThis.fetch = (async () => sse([preamble, invalidEvent])) as typeof fetch;
    const comboRes = response();
    const comboCtx = context(comboRes, "responses");
    comboCtx.combo = { name: "validation-combo", models: ["codex/first", "codex/second"], strategy: "fallback" } as any;
    const comboResult = await new ComboProvider().execute(comboCtx, async (b, m) => executeSingleModel({ ...makeOptions(comboRes, "responses"), body: b, modelStr: m }));
    assert.equal(comboResult.ok, false);
    assert.equal(comboResult.status, 400);
    assert.equal(comboResult.errorType, "invalid_request_error");
    assert.equal(comboResult.errorCode, "invalid_value");
    assert.equal(getProviderCircuitBreaker("codex").getSnapshot().failureCount, 0);

    // Unknown statusless error does not invent account or combo retry semantics
    LoadBalancer.reset();
    getProviderCircuitBreaker("codex").reset();
    calls = 0;
    const unknownErr = event("error", { error: { type: "mystery_error", code: "weird_code", message: "Mystery failure" } });
    globalThis.fetch = (async () => {
      calls++;
      return sse([preamble, unknownErr]);
    }) as typeof fetch;
    const unknownAccResult = await executeSingleModel(makeOptions(response(), "responses"));
    assert.equal(unknownAccResult.ok, false);
    assert.equal(unknownAccResult.status, 502);
    assert.equal(unknownAccResult.nonRetryable, true);
    assert.equal(unknownAccResult.errorType, "mystery_error");
    assert.equal(unknownAccResult.errorCode, "weird_code");
    assert.equal(calls, 1);
    assert.equal(getProviderCircuitBreaker("codex").getSnapshot().failureCount, 0);

    calls = 0;
    const unknownComboRes = response();
    const unknownComboCtx = context(unknownComboRes, "responses");
    unknownComboCtx.combo = { name: "unknown-err-combo", models: ["codex/first", "codex/second"], strategy: "fallback" } as any;
    const unknownComboResult = await new ComboProvider().execute(unknownComboCtx, async (b, m) => executeSingleModel({ ...makeOptions(unknownComboRes, "responses"), body: b, modelStr: m }));
    assert.equal(unknownComboResult.ok, false);
    assert.equal(unknownComboResult.status, 502);
    assert.equal(unknownComboResult.nonRetryable, true);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    for (const id of ids) ProviderRepository.deleteAccount(id);
    ProviderRepository.saveProvider(saved);
    LoadBalancer.reset();
    getProviderCircuitBreaker("codex").reset();
  }
});
