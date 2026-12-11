import { EventEmitter } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { convertGeminiToOpenAI } from "../src/mitm/handlers/antigravity/converter.js";
import { interceptAntigravity } from "../src/mitm/handlers/antigravity/interceptor.js";
import {
  cleanJSONSchemaForAntigravity,
  removeUnsupportedKeywords,
} from "../src/providers/runtime/antigravity/schema.js";
import { executeAntigravity } from "../src/providers/runtime/antigravity/executor.js";
import { GeminiProvider } from "../src/providers/runtime/gemini/provider.js";

const inline = (mimeType: string, text: string, encoding: BufferEncoding = "utf8") => ({
  inlineData: { mimeType, data: Buffer.from(text, encoding).toString("base64") },
});

function convertParts(parts: any[]) {
  return convertGeminiToOpenAI({ contents: [{ role: "user", parts }] }, "test-model", false).messages[0].content;
}

for (const mime of ["text/plain", "text/markdown", "application/json", "application/ld+json", "application/xml", "application/soap+xml", "application/yaml", "application/x-yaml"]) {
  test(`converts ${mime} inline data into text`, () => {
    assert.deepEqual(convertParts([inline(mime, "Hướng dẫn 🌿")]), [{ type: "text", text: "Hướng dẫn 🌿" }]);
  });
}

test("preserves order of text, charset text, and image attachments", () => {
  const image = inline("image/svg+xml", "<svg/>");
  assert.deepEqual(convertParts([
    { text: "before" },
    inline('TEXT/PLAIN; charset="iso-8859-1"', "café", "latin1"),
    image,
    inline("text/plain", "\uFEFFbom"),
    inline("application/json; charset=utf-8", '{"a":1}'),
    { text: "after" },
  ]), [
    { type: "text", text: "before" },
    { type: "text", text: "café" },
    { type: "image_url", image_url: { url: `data:image/svg+xml;base64,${image.inlineData.data}` } },
    { type: "text", text: "\uFEFFbom" },
    { type: "text", text: '{"a":1}' },
    { type: "text", text: "after" },
  ]);
});

test("retains previous forwarding of unknown, invalid, and unsupported inline data", () => {
  for (const [mime, data] of [
    ["application/octet-stream", "AAEC"],
    ["text/plain", "not base64!"],
    ["text/plain", "/w=="],
    ["text/plain; charset=not-a-charset", "aGk="],
  ]) {
    assert.deepEqual(convertParts([{ inlineData: { mimeType: mime, data } }]), [
      { type: "image_url", image_url: { url: `data:${mime};base64,${data}` } },
    ]);
  }
  assert.equal(convertParts([{ inlineData: { mimeType: "text/plain" } }]), "");
  assert.deepEqual(convertParts([{ inlineData: { data: "aGk=" } }]), [
    { type: "image_url", image_url: { url: "data:image/png;base64,aGk=" } },
  ]);
});

class MockResponse extends EventEmitter {
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  status = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  writeHead(status: number, headers: Record<string, string>) {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }
  write(chunk: string) { this.chunks.push(chunk); return true; }
  end(chunk?: string) {
    if (chunk) this.chunks.push(chunk);
    this.writableEnded = true;
    return this;
  }
}

for (const streaming of [false, true]) {
  test(`interceptor forwards inline text and translates ${streaming ? "streaming" : "JSON"} success`, async () => {
    const originalFetch = globalThis.fetch;
    const originalBase = process.env.MAPIGATE_BASE_URL;
    let payload: any;
    process.env.MAPIGATE_BASE_URL = "http://127.0.0.1:1";
    globalThis.fetch = (async (_url: any, init: any) => {
      payload = JSON.parse(init.body);
      const choice = { choices: [{ delta: { content: "ok" }, message: { content: "ok" }, finish_reason: "stop" }] };
      return new Response(streaming ? `data: ${JSON.stringify(choice)}\n\ndata: [DONE]\n\n` : JSON.stringify(choice));
    }) as typeof fetch;
    const req = Object.assign(new EventEmitter(), { url: streaming ? "/v1:streamGenerateContent" : "/v1:generateContent", headers: {} });
    const res = new MockResponse();
    try {
      await interceptAntigravity(req as any, res as any, Buffer.from(JSON.stringify({
        contents: [{ role: "user", parts: [inline("text/plain", "hello")] }],
      })), "test-model");
      assert.deepEqual(payload.messages[0].content, [{ type: "text", text: "hello" }]);
      assert.equal(payload.stream, streaming);
      assert.equal(res.status, 200);
      assert.match(res.chunks.join(""), /"text":"ok"/);
      assert.equal(res.writableEnded, true);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalBase === undefined) delete process.env.MAPIGATE_BASE_URL;
      else process.env.MAPIGATE_BASE_URL = originalBase;
    }
  });

  test(`interceptor preserves existing ${streaming ? "streaming" : "JSON"} router and parse errors`, async () => {
    const originalFetch = globalThis.fetch;
    const originalBase = process.env.MAPIGATE_BASE_URL;
    process.env.MAPIGATE_BASE_URL = "http://127.0.0.1:1";
    globalThis.fetch = (async () => new Response("router failure", { status: 502 })) as typeof fetch;
    try {
      for (const body of [Buffer.from("{"), Buffer.from(JSON.stringify({ contents: [{ role: "user", parts: [inline("text/plain", "hello")] }] }))]) {
        const req = Object.assign(new EventEmitter(), { url: streaming ? "/v1:streamGenerateContent" : "/v1:generateContent", headers: {} });
        const res = new MockResponse();
        await interceptAntigravity(req as any, res as any, body, "test-model");
        assert.equal(res.status, streaming ? 200 : 500);
        assert.match(res.headers["Content-Type"], streaming ? /text\/event-stream/ : /application\/json/);
        assert.match(res.chunks.join(""), /"error"/);
        assert.equal(res.writableEnded, true);
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalBase === undefined) delete process.env.MAPIGATE_BASE_URL;
      else process.env.MAPIGATE_BASE_URL = originalBase;
    }
  });
}

const schema = {
  type: "object",
  unknownKeyword: true,
  properties: {
    type: { type: "string" },
    required: { type: "string" },
    items: { type: "integer" },
    properties: { type: "boolean" },
    title: { type: "string", minLength: 1, title: "removed" },
    enum: { type: "string", enum: ["type", "required", "items", "properties"] },
    const: { const: "type" },
    "x-option": { type: "string" },
    nested: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string" },
          required: { type: "string" },
          items: { type: "string" },
          properties: { type: "string" },
        },
        required: ["type", "required", "items", "properties", "missing"],
      },
    },
  },
  required: ["type", "required", "items", "properties", "title", "enum", "const", "x-option", "nested", "missing"],
};

test("Antigravity full schema pipeline preserves nested keyword-named parameters and valid required names", () => {
  const result = cleanJSONSchemaForAntigravity(schema);
  assert.deepEqual(Object.keys(result.properties), Object.keys(schema.properties));
  assert.deepEqual(result.required, schema.required.slice(0, -1));
  assert.deepEqual(result.properties.enum.enum, ["type", "required", "items", "properties"]);
  assert.deepEqual(result.properties.const.enum, ["type"]);
  assert.deepEqual(result.properties.title, { type: "string" });
  assert.equal(result.unknownKeyword, true);
  assert.deepEqual(result.properties.nested.items.required, ["type", "required", "items", "properties"]);
  assert.deepEqual(Object.keys(result.properties.nested.items.properties), ["type", "required", "items", "properties"]);
  assert.equal(schema.required.at(-1), "missing");
});

test("unsupported keyword pass does not interpret enum and default literal objects as schemas", () => {
  const literal = { type: "literal", required: ["items"], items: { default: "value", "x-name": "kept" } };
  const input = { type: "string", enum: [structuredClone(literal)], default: structuredClone(literal) };
  removeUnsupportedKeywords(input, ["format"]);
  assert.deepEqual(input.enum, [literal]);
  assert.deepEqual(input.default, literal);
});

test("full pipeline retains literal data inside unknown annotations while stripping unsupported defaults", () => {
  const literal = { const: "value", type: "array", items: { "x-name": "kept" }, properties: {} };
  const input = { type: "object", properties: {
    example: { type: "string", enum: ["items", "required"], default: "required", annotation: literal },
  } };
  const result = cleanJSONSchemaForAntigravity(input);
  assert.deepEqual(result.properties.example.enum, ["items", "required"]);
  assert.equal(result.properties.example.default, undefined);
  assert.deepEqual(result.properties.example.annotation, literal);
  assert.deepEqual(input.properties.example.annotation, literal);
});

test("nested composition and tuple schemas keep keyword-named properties", () => {
  const input = { type: "object", properties: {
    tuple: { prefixItems: [{ type: "object", properties: {
      items: { type: "string" }, required: { type: "string" },
    }, required: ["items", "required"] }] },
    choice: { anyOf: [{ type: "null" }, { type: "object", properties: {
      type: { type: "string" }, properties: { type: "string" },
    }, required: ["type", "properties"] }] },
  } };
  const result = cleanJSONSchemaForAntigravity(input);
  assert.deepEqual(result.properties.tuple.items.required, ["items", "required"]);
  assert.deepEqual(Object.keys(result.properties.tuple.items.properties), ["items", "required"]);
  assert.deepEqual(result.properties.choice.required, ["type", "properties"]);
  assert.deepEqual(Object.keys(result.properties.choice.properties), ["type", "properties"]);
});

test("actual Antigravity executor sends all parameter names to the provider", async () => {
  const originalFetch = globalThis.fetch;
  let envelope: any;
  globalThis.fetch = (async (_url: any, init: any) => {
    envelope = JSON.parse(init.body);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }));
  }) as typeof fetch;
  try {
    const result = await executeAntigravity({
      req: { headers: {} }, res: {}, isPanel: true,
      body: { stream: false, messages: [{ role: "user", content: "test" }], tools: [
        { type: "function", function: { name: "openai", parameters: schema } },
        { name: "anthropic", input_schema: schema },
      ] },
      account: { rawApiKey: JSON.stringify({ access_token: "test", project_id: "test" }) },
      targetModel: "gemini-test", clientFormat: "openai", startTime: Date.now(), requestId: "test",
    } as any, {});
    assert.equal(result.ok, true);
    for (const declaration of envelope.request.tools[0].functionDeclarations) {
      assert.deepEqual(Object.keys(declaration.parameters.properties), Object.keys(schema.properties));
      assert.deepEqual(declaration.parameters.required, schema.required.slice(0, -1));
      assert.deepEqual(declaration.parameters.properties.nested.items.required, ["type", "required", "items", "properties"]);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Gemini provider retains keyword property names and enum/default literals", () => {
  const input = { type: "object", properties: {
    type: { type: "string" }, required: { type: "string" }, items: { type: "integer" },
    properties: { type: "string" }, literal: { type: "string", enum: ["items", "required"], default: "properties" },
  }, required: ["type", "required", "items", "properties", "literal"] };
  const provider = new GeminiProvider();
  const output = provider.transformRequestBody({
    body: { messages: [{ role: "user", content: "test" }], tools: [{ type: "function", function: { name: "test", parameters: input } }] },
    clientFormat: "openai", targetModel: "gemini-test",
  } as any);
  assert.deepEqual(output.tools[0].function.parameters, input);
});
