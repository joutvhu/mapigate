process.env.NODE_ENV = "test";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import {
  convertGeminiToOpenAI,
  type GeminiRequestBody,
} from "../src/mitm/handlers/antigravity/index.js";
import {
  ORIGINAL_REQUEST_BODY_KEY,
  readOriginalRequest,
} from "../src/shared/types/originalRequest.js";
import { TokenSaverCoordinator } from "../src/core/tokenSaver/index.js";
import { executeAntigravity } from "../src/providers/runtime/antigravity/executor.js";
import { AntigravityProvider } from "../src/providers/runtime/antigravity/provider.js";
import { clearThoughtSignatureStore } from "../src/providers/runtime/antigravity/thoughtSignatureStore.js";
import { executeSingleModel } from "../src/server/proxy/singleModelExecutor.js";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";
import { SettingsRepository } from "../src/storage/repositories/settingsRepo.js";
import { LoadBalancer } from "../src/core/router/loadBalancer.js";
import {
  cooldownManager,
  getProviderCircuitBreaker,
  modelLockoutManager,
} from "../src/core/resilience/index.js";

const CONVERSATION_ID = "0d2f11c4-6b7e-4f0a-9c3d-1a2b3c4d5e6f";
const TRAJECTORY_ID = "8a4f2c1e-9b3d-4e7a-a1c2-3f5d8e0b7c64";
const ORIGINAL_REQUEST_ID = `agent/${CONVERSATION_ID}/1747056000000/${TRAJECTORY_ID}/5`;
const NUMERIC_SESSION_ID = 7306258395301234;
const THOUGHT_SIGNATURE = "REAL_THOUGHT_SIGNATURE_ABC123";

function buildCloudCodeFixture(): GeminiRequestBody {
  return {
    project: "cloudaicompanion-project-fixture",
    model: "gemini-3.8-flash-client",
    userAgent: "antigravity",
    requestId: ORIGINAL_REQUEST_ID,
    traceId: "trace-0001",
    request: {
      contents: [
        { role: "user", parts: [{ text: "Read package.json and summarize it" }] },
        {
          role: "model",
          parts: [
            {
              functionCall: { id: "call_read_1", name: "read_file", args: { path: "package.json" } },
              thoughtSignature: THOUGHT_SIGNATURE,
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "call_read_1",
                name: "read_file",
                response: { result: "{\"name\":\"mapigate\"}" },
              },
            },
          ],
        },
        { role: "user", parts: [{ text: "Summarize the file" }] },
      ],
      generationConfig: { maxOutputTokens: 8192, temperature: 0.4, topP: 0.95 },
      metadata: { trajectory_id: TRAJECTORY_ID, ideType: 9 },
      cachedContent: "cachedContents/abc123",
      sessionId: NUMERIC_SESSION_ID,
    },
  };
}

function createMockRes(): Response {
  const res: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    status() {
      return this;
    },
    json() {
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
    send() {
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
    setHeader() {
      return this;
    },
    flushHeaders() {},
    writeHead() {
      return this;
    },
    write() {
      return true;
    },
    end() {
      this.writableEnded = true;
      return this;
    },
    once() {
      return this;
    },
    on() {
      return this;
    },
    removeListener() {
      return this;
    },
  };
  return res as Response;
}

function emptySseResponse(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  ) as unknown as Response;
}

function mockAntigravityContext(body: unknown, accountId = "ag-envelope-acc"): any {
  return {
    req: { headers: {} },
    res: createMockRes(),
    body,
    account: {
      id: accountId,
      name: accountId,
      rawApiKey: JSON.stringify({ access_token: "mock-token", project_id: "test-proj" }),
      providerSpecificData: { projectId: "test-proj" },
    },
    targetModel: "gemini-3.8-flash",
    clientFormat: "openai",
    requestId: `test-envelope-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    startTime: Date.now(),
  };
}

function singleModelOptions(body: unknown, modelStr: string, requestId: string): any {
  return {
    req: { headers: {}, path: "/v1/chat/completions", method: "POST" } as unknown as Request,
    res: createMockRes(),
    body,
    modelStr,
    clientFormat: "openai",
    requestId,
    startTime: Date.now(),
    clientTool: "generic",
    rawModel: modelStr,
    rtkStats: { originalTokens: 0, compressedTokens: 0, tokensSaved: 0 },
  };
}

describe("mapigateOriginalRequest: Cloud Code PA envelope preservation", () => {
  before(() => {
    SettingsRepository.setEndpointSettings({ proxyUrl: "" });
    clearThoughtSignatureStore();
  });
  after(() => {
    clearThoughtSignatureStore();
    LoadBalancer.reset();
    cooldownManager.reset();
    modelLockoutManager.reset();
    getProviderCircuitBreaker("antigravity").reset();
    getProviderCircuitBreaker("deepseek").reset();
    for (const id of ["ag-envelope-dispatch-acc", "ds-envelope-acc"]) {
      try {
        ProviderRepository.deleteAccount(id);
      } catch {}
    }
  });

  it("(1) preserves the intercepted envelope through to the antigravity upstream body", async () => {
    clearThoughtSignatureStore();
    const originalFetch = globalThis.fetch;
    const capturedBodies: any[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return emptySseResponse();
    }) as typeof fetch;
    try {
      const converted = convertGeminiToOpenAI(buildCloudCodeFixture(), "gemini-3.8-flash", true, {
        "user-agent": "antigravity/hub/2.40.1 (os_type=windows; arch=amd64; cl=1044234510; auth_method=oauth)",
        "x-aicode-session": "aicode-session-abc",
        authorization: "Bearer must-not-be-captured",
        cookie: "must-not-be-captured",
      });

      // Capture whitelist: non-secret headers only, never fabricated.
      const material = readOriginalRequest(converted);
      assert.ok(material, "convertGeminiToOpenAI must attach the original-request material");
      assert.equal(material.headers["user-agent"]?.startsWith("antigravity/hub/2.40.1"), true);
      assert.equal(material.headers["x-aicode-session"], "aicode-session-abc");
      assert.equal("authorization" in material.headers, false);
      assert.equal("cookie" in material.headers, false);
      assert.equal(material.envelope.requestId, ORIGINAL_REQUEST_ID);
      assert.equal(material.envelope.sessionId, NUMERIC_SESSION_ID);
      assert.equal(material.envelope.trajectoryId, TRAJECTORY_ID);
      assert.deepEqual(material.envelope.thoughtSignatures, { call_read_1: THOUGHT_SIGNATURE });

      await executeAntigravity(mockAntigravityContext(converted), new AntigravityProvider());
      assert.equal(capturedBodies.length, 1, "exactly one upstream request expected");
      const envelope = capturedBodies[0];
      assert.equal(envelope.requestId, ORIGINAL_REQUEST_ID);
      assert.equal(envelope.request.sessionId, NUMERIC_SESSION_ID);
      assert.deepEqual(envelope.request.metadata, { trajectory_id: TRAJECTORY_ID, ideType: 9 });
      assert.equal(envelope.request.metadata.trajectory_id, TRAJECTORY_ID);
      assert.deepEqual(envelope.request.generationConfig, {
        maxOutputTokens: 8192,
        temperature: 0.4,
        topP: 0.95,
      });
      // Extras re-emitted at their original levels.
      assert.equal(envelope.traceId, "trace-0001");
      assert.equal(envelope.request.cachedContent, "cachedContents/abc123");
      // project/model stay Mapigate-controlled (never taken from the original material).
      assert.equal(envelope.project, "test-proj");
      assert.notEqual(envelope.model, "gemini-3.8-flash-client");
      assert.ok(envelope.model);
      // The real per-call thought signature on the matching functionCall part.
      const modelTurn = (envelope.request.contents as any[]).find(
        (c: any) => c.role === "model" && (c.parts || []).some((p: any) => p.functionCall)
      );
      assert.ok(modelTurn, "rebuilt model turn with functionCall expected");
      const fcPart = modelTurn.parts.find((p: any) => p.functionCall);
      assert.equal(fcPart.functionCall.name, "read_file");
      assert.equal(fcPart.thoughtSignature, THOUGHT_SIGNATURE);
      // Consumed, never forwarded upstream.
      assert.equal(ORIGINAL_REQUEST_BODY_KEY in envelope, false);
    } finally {
      globalThis.fetch = originalFetch;
      clearThoughtSignatureStore();
    }
  });

  it("(2) the property survives every conversion stage", () => {
    const converted = convertGeminiToOpenAI(buildCloudCodeFixture(), "gemini-3.8-flash", true);
    // After convertGeminiToOpenAI
    assert.equal(readOriginalRequest(converted)?.envelope.requestId, ORIGINAL_REQUEST_ID);
    // After the JSON hop to the local gateway
    const afterJson = JSON.parse(JSON.stringify(converted));
    assert.equal(readOriginalRequest(afterJson)?.envelope.sessionId, NUMERIC_SESSION_ID);
    // After TokenSaverCoordinator.process (mutates messages in place)
    TokenSaverCoordinator.process(converted);
    assert.equal(readOriginalRequest(converted)?.envelope.requestId, ORIGINAL_REQUEST_ID);
    // After cloneBodyForUpstream-equivalent structuredClone
    const cloned = structuredClone(converted);
    assert.equal(readOriginalRequest(cloned)?.envelope.requestId, ORIGINAL_REQUEST_ID);
    assert.equal(readOriginalRequest(cloned)?.envelope.thoughtSignatures.call_read_1, THOUGHT_SIGNATURE);
  });

  it("(2) reaches context.body at provider dispatch and is reused opt-in by antigravity", async () => {
    ProviderRepository.ensureProviderExists("antigravity");
    ProviderRepository.addAccount({
      id: "ag-envelope-dispatch-acc",
      providerId: "antigravity",
      name: "ag-envelope-dispatch-acc",
      rawApiKey: JSON.stringify({ access_token: "mock-token", project_id: "test-proj" }),
      isActive: true,
      providerSpecificData: { projectId: "test-proj" },
    });
    const prototype = AntigravityProvider.prototype as unknown as {
      execute: (context: unknown, dispatch: unknown) => Promise<unknown>;
    };
    const originalExecute = prototype.execute;
    let dispatchedBody: unknown;
    prototype.execute = async function (this: unknown, context: any, dispatch: any) {
      dispatchedBody = context.body;
      return await originalExecute.call(this, context, dispatch);
    };
    const originalFetch = globalThis.fetch;
    const capturedBodies: any[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return emptySseResponse();
    }) as typeof fetch;
    try {
      clearThoughtSignatureStore();
      const converted = convertGeminiToOpenAI(buildCloudCodeFixture(), "gemini-3.8-flash", true);
      await executeSingleModel(
        singleModelOptions(converted, "antigravity/gemini-3.8-flash", `test-ag-envelope-${Date.now()}`)
      );
      assert.ok(readOriginalRequest(dispatchedBody), "property must be on context.body at dispatch");
      const envelope = capturedBodies.find((b) => b?.request);
      assert.ok(envelope, "antigravity upstream request expected");
      assert.equal(envelope.requestId, ORIGINAL_REQUEST_ID);
      assert.equal(envelope.request.sessionId, NUMERIC_SESSION_ID);
      assert.deepEqual(envelope.request.metadata, { trajectory_id: TRAJECTORY_ID, ideType: 9 });
      const fcPart = (envelope.request.contents as any[])
        .flatMap((c: any) => c.parts || [])
        .find((p: any) => p.functionCall);
      assert.equal(fcPart?.thoughtSignature, THOUGHT_SIGNATURE);
      assert.equal(ORIGINAL_REQUEST_BODY_KEY in envelope, false);
    } finally {
      prototype.execute = originalExecute;
      globalThis.fetch = originalFetch;
      clearThoughtSignatureStore();
    }
  });

  it("(2) a non-opt-in provider never receives the property upstream", async () => {
    ProviderRepository.ensureProviderExists("deepseek");
    ProviderRepository.addAccount({
      id: "ds-envelope-acc",
      providerId: "deepseek",
      name: "ds-envelope-acc",
      rawApiKey: "sk-test-envelope",
      isActive: true,
    });
    LoadBalancer.reset();
    getProviderCircuitBreaker("deepseek").reset();
    const originalFetch = globalThis.fetch;
    const capturedBodies: any[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;
    try {
      const converted = convertGeminiToOpenAI(buildCloudCodeFixture(), "deepseek-chat", false);
      assert.ok(readOriginalRequest(converted), "material attached before dispatch");
      await executeSingleModel(
        singleModelOptions(converted, "deepseek/deepseek-chat", `test-ds-envelope-${Date.now()}`)
      );
      assert.equal(capturedBodies.length, 1, "exactly one upstream request expected");
      const upstream = capturedBodies[0];
      assert.equal(ORIGINAL_REQUEST_BODY_KEY in upstream, false);
      assert.equal(readOriginalRequest(upstream), undefined);
      assert.ok(Array.isArray(upstream.messages) && upstream.messages.length > 0);
      assert.equal(typeof upstream.model, "string");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("(2) without the property the antigravity executor synthesizes its envelope and signs nothing", async () => {
    clearThoughtSignatureStore();
    const originalFetch = globalThis.fetch;
    const capturedBodies: any[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      return emptySseResponse();
    }) as typeof fetch;
    try {
      const body = {
        model: "antigravity/gemini-3.8-flash",
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            tool_calls: [
              { id: "call_noreuse_1", type: "function", function: { name: "test_tool", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "call_noreuse_1", content: "ok" },
        ],
        stream: true,
      };
      await executeAntigravity(mockAntigravityContext(body), new AntigravityProvider());
      assert.equal(capturedBodies.length, 1);
      const envelope = capturedBodies[0];
      assert.notEqual(envelope.requestId, ORIGINAL_REQUEST_ID);
      assert.match(String(envelope.requestId), /^agent\/[0-9a-f-]+\/\d+\/[0-9a-f-]+\/\d+$/);
      assert.equal("metadata" in envelope.request, false);
      const fcPart = (envelope.request.contents as any[])
        .flatMap((c: any) => c.parts || [])
        .find((p: any) => p.functionCall);
      assert.ok(fcPart, "rebuilt functionCall part expected");
      assert.equal("thoughtSignature" in fcPart, false, "unsigned parts must stay unsigned");
      assert.equal(ORIGINAL_REQUEST_BODY_KEY in envelope, false);
    } finally {
      globalThis.fetch = originalFetch;
      clearThoughtSignatureStore();
    }
  });
});
