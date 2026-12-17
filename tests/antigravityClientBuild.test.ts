process.env.NODE_ENV = "test";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_ANTIGRAVITY_IDE_VERSION,
  FALLBACK_ANTIGRAVITY_CHANGELIST,
  parseAsarPackageJsonVersion,
  parseStampCl,
  getAntigravityClientBuild,
  getAntigravityUserAgent,
} from "../src/providers/runtime/antigravity/clientBuild.js";
import * as schema from "../src/providers/runtime/antigravity/schema.js";
import {
  storeGeminiThoughtSignature,
  clearThoughtSignatureStore,
} from "../src/providers/runtime/antigravity/thoughtSignatureStore.js";
import { executeAntigravity } from "../src/providers/runtime/antigravity/executor.js";
import { AntigravityProvider } from "../src/providers/runtime/antigravity/provider.js";

const UA_FORMAT = /^antigravity\/hub\/[^ ]+ \(os_type=[^;]+; arch=[^;]+; cl=\d+; auth_method=oauth\)$/;
const FABRICATED_PROJECTS = ["cloudaicompanion-default", "aicode-consumers"];

/** Synthetic asar archive: 4x uint32 LE prefix + JSON file table + file data. */
function buildSyntheticAsar(files: Record<string, string>, nest = false): Buffer {
  let offset = 0;
  const dataParts: Buffer[] = [];
  const tableEntries: Record<string, { size: number; offset: string }> = {};
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    tableEntries[name] = { size: data.length, offset: String(offset) };
    dataParts.push(data);
    offset += data.length;
  }
  const filesTable = nest
    ? { app: { files: { app: { files: tableEntries } } } }
    : tableEntries;
  const jsonBuf = Buffer.from(JSON.stringify({ files: filesTable }), "utf8");
  const headerSize = 8 + jsonBuf.length;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(4 + jsonBuf.length, 8);
  prefix.writeUInt32LE(jsonBuf.length, 12);
  return Buffer.concat([prefix, jsonBuf, ...dataParts]);
}

function mockRes() {
  return { setHeader: () => {}, flushHeaders: () => {}, write: () => {}, end: () => {} };
}

function mockContext(opts: {
  accountId?: string;
  rawApiKey: string;
  messages: unknown[];
  requestId: string;
}): any {
  return {
    req: { headers: {} },
    body: {
      model: "ag/gemini-3.8-flash",
      messages: opts.messages,
      stream: true,
    },
    res: mockRes(),
    account: { id: opts.accountId || "test-acc-1", rawApiKey: opts.rawApiKey },
    targetModel: "ag/gemini-3.8-flash",
    clientFormat: "openai",
    requestId: opts.requestId,
    startTime: Date.now(),
  };
}

function emptySseResponse(): any {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

describe("Antigravity client build identity (version/CL SSOT)", () => {
  it("(4) asar parser extracts version from a synthetic app.asar", () => {
    const rootFixture = buildSyntheticAsar({ "package.json": JSON.stringify({ name: "antigravity", version: "2.40.1" }) });
    assert.equal(parseAsarPackageJsonVersion(rootFixture), "2.40.1");

    const nestedFixture = buildSyntheticAsar(
      { "package.json": JSON.stringify({ version: "2.41.0" }) },
      true
    );
    assert.equal(parseAsarPackageJsonVersion(nestedFixture), "2.41.0");

    assert.equal(parseAsarPackageJsonVersion(Buffer.from("not an asar archive at all")), null);
    assert.equal(parseAsarPackageJsonVersion(Buffer.alloc(4)), null);
  });

  it("(4) --stamp parser extracts the Piper changelist", () => {
    assert.equal(parseStampCl("Built at CL: 1044234510"), "1044234510");
    assert.equal(parseStampCl("language server\nBuilt at CL: 1044234510\ntrailing"), "1044234510");
    assert.equal(parseStampCl("no stamp here"), null);
    assert.equal(parseStampCl(""), null);
  });

  it("(4) User-Agent reflects derived version/CL and matches the Go format", () => {
    delete process.env.MAPIGATE_ANTIGRAVITY_CLIENT_VERSION;
    delete process.env.MAPIGATE_ANTIGRAVITY_CLIENT_CL;
    delete process.env.MAPIGATE_ANTIGRAVITY_CLIENT_PATH;

    // Under MAPIGATE_TEST/NODE_ENV=test auto-detection is skipped -> documented fallback.
    const fallbackBuild = getAntigravityClientBuild();
    assert.equal(FALLBACK_ANTIGRAVITY_IDE_VERSION, "2.41.1");
    assert.equal(FALLBACK_ANTIGRAVITY_CHANGELIST, "1044616450");
    assert.equal(fallbackBuild.version, FALLBACK_ANTIGRAVITY_IDE_VERSION);
    assert.equal(fallbackBuild.cl, FALLBACK_ANTIGRAVITY_CHANGELIST);
    assert.equal(fallbackBuild.source, "fallback");
    assert.match(getAntigravityUserAgent(), UA_FORMAT);
    assert.ok(getAntigravityUserAgent().includes(`hub/${FALLBACK_ANTIGRAVITY_IDE_VERSION}`));
    assert.ok(getAntigravityUserAgent().includes(`cl=${FALLBACK_ANTIGRAVITY_CHANGELIST}`));

    process.env.MAPIGATE_ANTIGRAVITY_CLIENT_VERSION = "9.9.9-test";
    process.env.MAPIGATE_ANTIGRAVITY_CLIENT_CL = "1234567890";
    try {
      const configBuild = getAntigravityClientBuild();
      assert.equal(configBuild.source, "config");
      assert.equal(configBuild.version, "9.9.9-test");
      assert.equal(configBuild.cl, "1234567890");
      const ua = getAntigravityUserAgent();
      assert.ok(ua.includes("hub/9.9.9-test"), `env override must win, got: ${ua}`);
      assert.ok(ua.includes("cl=1234567890"), `env override must win, got: ${ua}`);
      assert.match(ua, UA_FORMAT);
    } finally {
      delete process.env.MAPIGATE_ANTIGRAVITY_CLIENT_VERSION;
      delete process.env.MAPIGATE_ANTIGRAVITY_CLIENT_CL;
    }
    assert.equal(getAntigravityClientBuild().source, "fallback");
    assert.match(getAntigravityUserAgent(), UA_FORMAT);
  });
});

describe("Antigravity project id SSOT (no fabricated fallback)", () => {
  it("(3) executeAntigravity fails clearly when loadCodeAssist returns no project", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; body?: unknown }> = [];
    globalThis.fetch = (async (url: any, init?: any) => {
      calls.push({ url: String(url), body: init?.body });
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as any;
    try {
      const result = await executeAntigravity(
        mockContext({
          accountId: "no-project-acc",
          rawApiKey: JSON.stringify({ access_token: "mock-token" }),
          messages: [{ role: "user", content: "hi" }],
          requestId: `test-no-project-${Date.now()}`,
        }),
        new AntigravityProvider()
      );
      assert.equal(result.ok, false);
      assert.equal(result.status, 503);
      assert.match(result.error || "", /has no cloudaicompanionProject id/);
      assert.equal(result.accountName, "no-project-acc");

      assert.equal(
        calls.some((c) => c.url.includes("generateContent")),
        false,
        "no upstream request may be sent without a real project id"
      );
      for (const c of calls) {
        for (const fabricated of FABRICATED_PROJECTS) {
          assert.equal(String(c.body ?? "").includes(fabricated), false);
        }
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("(3) probeModels fails without a project and never calls fetchAvailableModels", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; body?: unknown }> = [];
    globalThis.fetch = (async (url: any, init?: any) => {
      calls.push({ url: String(url), body: init?.body });
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as any;
    try {
      const result = await new AntigravityProvider().probeModels({
        account: { id: "probe-acc", name: "probe-acc", rawApiKey: JSON.stringify({ access_token: "mock-token" }) },
        timeoutMs: 3000,
      } as any);
      assert.equal(result?.success, false);
      assert.match(result?.error || "", /has no cloudaicompanionProject id/);
      assert.equal(
        calls.some((c) => c.url.includes("fetchAvailableModels")),
        false,
        "fetchAvailableModels must not be called without a real project id"
      );
      for (const c of calls) {
        for (const fabricated of FABRICATED_PROJECTS) {
          assert.equal(String(c.body ?? "").includes(fabricated), false);
        }
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Antigravity thought signatures (server-provided only)", () => {
  it("(5) removed replay constants are gone from the schema module", () => {
    assert.equal("DEFAULT_THINKING_AG_SIGNATURE" in schema, false);
    assert.equal("DEFAULT_THINKING_GEMINI_CLI_SIGNATURE" in schema, false);
    assert.equal("getDefaultThinkingSignature" in schema, false);
  });

  it("(5) uses the store-provided signature and leaves missing signatures unsigned", async () => {
    clearThoughtSignatureStore();
    const originalFetch = globalThis.fetch;
    const capturedBodies: any[] = [];
    globalThis.fetch = (async (_url: any, init?: any) => {
      capturedBodies.push(JSON.parse(init.body));
      return emptySseResponse();
    }) as any;
    try {
      const signedCallId = `call_signed_${Date.now()}`;
      const unsignedCallId = `call_unsigned_${Date.now()}`;
      storeGeminiThoughtSignature(signedCallId, "sig_server_provided_123");
      const messages = [
        { role: "user", content: "run tools" },
        {
          role: "assistant",
          tool_calls: [
            { id: signedCallId, type: "function", function: { name: "test_tool", arguments: "{}" } },
            { id: unsignedCallId, type: "function", function: { name: "other_tool", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: signedCallId, content: "ok" },
        { role: "tool", tool_call_id: unsignedCallId, content: "ok" },
      ];
      await executeAntigravity(
        mockContext({
          rawApiKey: JSON.stringify({ access_token: "mock-token", project_id: "test-proj" }),
          messages,
          requestId: `test-sig-replay-${Date.now()}`,
        }),
        new AntigravityProvider()
      );
      assert.equal(capturedBodies.length, 1);
      const modelParts = capturedBodies[0].request.contents[1].parts;
      assert.equal(modelParts.length, 2);
      assert.equal(modelParts[0].thoughtSignature, "sig_server_provided_123");
      assert.equal(
        "thoughtSignature" in modelParts[1],
        false,
        "a functionCall without a stored signature must stay unsigned"
      );
    } finally {
      globalThis.fetch = originalFetch;
      clearThoughtSignatureStore();
    }
  });
});

describe("Antigravity hard-constraint guards", () => {
  it("emits no x-aicode-* / x-goog-user-project headers and no systemInstruction role", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; headers?: unknown }> = [];
    let upstreamBody: any = null;
    globalThis.fetch = (async (url: any, init?: any) => {
      calls.push({ url: String(url), headers: init?.headers });
      if (String(url).includes("streamGenerateContent")) {
        upstreamBody = JSON.parse(init.body);
      }
      return emptySseResponse();
    }) as any;
    try {
      await executeAntigravity(
        mockContext({
          rawApiKey: JSON.stringify({ access_token: "mock-token", project_id: "test-proj" }),
          messages: [
            { role: "system", content: "System rule" },
            { role: "user", content: "Hi" },
          ],
          requestId: `test-guards-${Date.now()}`,
        }),
        new AntigravityProvider()
      );
      const upstream = calls.find((c) => c.url.includes("streamGenerateContent"));
      assert.ok(upstream, "upstream request must be captured");
      const headerKeys = Object.keys(upstream.headers || {});
      for (const key of headerKeys) {
        assert.equal(/^x-aicode-/i.test(key), false, `unexpected tracking header: ${key}`);
        assert.equal(key.toLowerCase() === "x-goog-user-project", false, `unexpected header: ${key}`);
      }
      assert.ok(upstreamBody, "upstream body must be captured");
      const systemInstruction = upstreamBody.request?.systemInstruction;
      assert.ok(systemInstruction, "systemInstruction expected for system messages");
      assert.equal("role" in systemInstruction, false, "systemInstruction must not declare a role");
      assert.equal(systemInstruction.parts?.[0]?.text, "System rule");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
