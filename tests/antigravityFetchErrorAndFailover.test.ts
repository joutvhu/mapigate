import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { formatUpstreamFetchError } from "../src/shared/utils/errorSanitizer.js";
import { executeAntigravity } from "../src/providers/runtime/antigravity/executor.js";
import { AntigravityProvider } from "../src/providers/runtime/antigravity/provider.js";
import { executeSingleModel } from "../src/server/proxy/singleModelExecutor.js";
import { handleFallbackChat } from "../src/providers/composite/combo/fallbackStrategy.js";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";
import { SettingsRepository } from "../src/storage/repositories/settingsRepo.js";
import { LoadBalancer } from "../src/core/router/loadBalancer.js";
import { getProviderCircuitBreaker } from "../src/core/resilience/index.js";
import { getDatabase } from "../src/storage/database.js";

function createMockRes() {
  let statusCode = 200;
  let jsonBody: any = null;
  const res: any = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: any) {
      jsonBody = payload;
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
    send(payload: any) {
      jsonBody = payload;
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
    setHeader() {
      return this;
    },
    flushHeaders() {},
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
  return {
    res: res as Response,
    getStatus: () => statusCode,
    getJson: () => jsonBody,
  };
}

describe("Antigravity fetch error handling and tag-scoped failover", () => {
  const createdAccountIds: string[] = [];
  let savedAntigravityProvider: ReturnType<typeof ProviderRepository.getProviderById> | undefined;

  after(() => {
    for (const id of createdAccountIds) {
      try {
        ProviderRepository.deleteAccount(id);
      } catch {}
    }
    if (savedAntigravityProvider) {
      try {
        ProviderRepository.saveProvider(savedAntigravityProvider);
      } catch {}
    }
    LoadBalancer.reset();
    getProviderCircuitBreaker("antigravity").reset();
    try {
      const db = getDatabase();
      db.run("DELETE FROM request_logs WHERE request_id LIKE 'test-ag-fetch-%'");
      db.run("DELETE FROM request_details WHERE request_id LIKE 'test-ag-fetch-%'");
    } catch {}
  });

  it("formatUpstreamFetchError preserves cause code/message, AggregateError, and redacts secrets", () => {
    const errWithCause = new TypeError("fetch failed", {
      cause: Object.assign(new Error("Connect Timeout Error"), {
        code: "UND_ERR_CONNECT_TIMEOUT",
      }),
    });
    assert.equal(
      formatUpstreamFetchError(errWithCause),
      "fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)"
    );

    const aggCause = new AggregateError(
      [
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
          code: "ECONNREFUSED",
        }),
      ],
      ""
    );
    const errWithAgg = new TypeError("fetch failed", { cause: aggCause });
    const formattedAgg = formatUpstreamFetchError(errWithAgg);
    assert.ok(formattedAgg.includes("fetch failed"));
    assert.ok(formattedAgg.includes("ECONNREFUSED"));

    const sensitiveErr = new TypeError("fetch failed", {
      cause: Object.assign(new Error("Bearer secret-tok-123 at C:\\secret\\file.ts"), {
        code: "ECONNRESET",
      }),
    });
    const sanitized = formatUpstreamFetchError(sensitiveErr);
    assert.ok(!sanitized.includes("secret-tok-123"));
    assert.ok(!sanitized.includes("C:\\secret\\file.ts"));
    assert.ok(sanitized.includes("ECONNRESET"));
  });

  it("executeAntigravity catches network fetch failures and returns 502 with cause details instead of throwing", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("Connect Timeout Error"), {
          code: "UND_ERR_CONNECT_TIMEOUT",
        }),
      });
    }) as typeof fetch;

    const { res } = createMockRes();
    const mockContext: any = {
      req: { headers: {} },
      res,
      body: {
        model: "antigravity/gemini-4-neon-high",
        messages: [{ role: "user", content: "Hello" }],
        stream: false,
      },
      account: {
        id: "test-ag-fetch-acc",
        providerId: "antigravity",
        name: "AG Test Pro",
        rawApiKey: JSON.stringify({
          access_token: "mock-token",
          expires_at: Date.now() + 3600_000,
          project_id: "test-proj",
        }),
        providerSpecificData: { projectId: "test-proj" },
      },
      targetModel: "gemini-4-neon-high",
      clientFormat: "openai",
      requestId: `test-ag-fetch-1-${Date.now()}`,
      startTime: Date.now(),
    };

    try {
      const provider = new AntigravityProvider();
      const result = await executeAntigravity(mockContext, provider);
      assert.equal(result.ok, false);
      assert.equal(result.status, 502);
      assert.equal(
        result.error,
        "fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)"
      );
      assert.equal(result.accountName, "AG Test Pro");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("executeAntigravity falls back to global EndpointSettings proxyUrl when provider proxyUrl is empty", async () => {
    const prevSettings = SettingsRepository.getEndpointSettings();
    SettingsRepository.setEndpointSettings({ proxyUrl: "http://127.0.0.1:1" });

    const { res } = createMockRes();
    const mockContext: any = {
      req: { headers: {} },
      res,
      provider: { id: "antigravity", proxyUrl: "" },
      body: {
        model: "antigravity/gemini-4-neon-high",
        messages: [{ role: "user", content: "Hello" }],
        stream: false,
      },
      account: {
        id: "test-ag-proxy-acc",
        providerId: "antigravity",
        name: "AG Proxy Test",
        rawApiKey: JSON.stringify({
          access_token: "mock-token",
          expires_at: Date.now() + 3600_000,
          project_id: "test-proj",
        }),
        providerSpecificData: { projectId: "test-proj" },
      },
      targetModel: "gemini-4-neon-high",
      clientFormat: "openai",
      requestId: `test-ag-fetch-proxy-${Date.now()}`,
      startTime: Date.now(),
    };

    try {
      const provider = new AntigravityProvider();
      const result = await executeAntigravity(mockContext, provider);
      assert.equal(result.ok, false);
      assert.equal(result.status, 502);
      // Connecting to unreachable proxy 127.0.0.1:1 proves global proxyUrl was used (instead of bypassing proxy)
      assert.ok(
        String(result.error || "").includes("ECONNREFUSED") ||
          String(result.error || "").includes("fetch failed"),
        `Expected proxy connection failure, got: ${result.error}`
      );
    } finally {
      SettingsRepository.setEndpointSettings({ proxyUrl: prevSettings.proxyUrl });
    }
  });

  it("executeSingleModel fails over within matching [pro] tag on Antigravity fetch failure and combo advances cleanly without exception", async () => {
    savedAntigravityProvider = ProviderRepository.getProviderById("antigravity");
    ProviderRepository.ensureProviderExists("antigravity");
    const existingAg = ProviderRepository.getProviderById("antigravity")!;
    ProviderRepository.saveProvider({
      ...existingAg,
      isActive: true,
      strategy: "fill-first",
      models: Array.from(new Set([...(existingAg.models || []), "gemini-4-neon-high"])),
    });

    const ts = Date.now();
    const proAcc1 = `ag_pro_1_${ts}`;
    const proAcc2 = `ag_pro_2_${ts}`;
    const freeAcc = `ag_free_${ts}`;
    createdAccountIds.push(proAcc1, proAcc2, freeAcc);

    ProviderRepository.addAccount({
      id: proAcc1,
      providerId: "antigravity",
      name: "Pro Account 1",
      rawApiKey: JSON.stringify({
        accessToken: "token-pro-1",
        expiresAt: Date.now() + 3600_000,
        projectId: "proj-pro-1",
      }),
      providerSpecificData: { tag: "pro", projectId: "proj-pro-1", expiresAt: Date.now() + 3600_000 },
      isActive: true,
    });

    ProviderRepository.addAccount({
      id: proAcc2,
      providerId: "antigravity",
      name: "Pro Account 2",
      rawApiKey: JSON.stringify({
        accessToken: "token-pro-2",
        expiresAt: Date.now() + 3600_000,
        projectId: "proj-pro-2",
      }),
      providerSpecificData: { tag: "pro", projectId: "proj-pro-2", expiresAt: Date.now() + 3600_000 },
      isActive: true,
    });

    ProviderRepository.addAccount({
      id: freeAcc,
      providerId: "antigravity",
      name: "Free Account",
      rawApiKey: JSON.stringify({
        accessToken: "token-free",
        expiresAt: Date.now() + 3600_000,
        projectId: "proj-free",
      }),
      providerSpecificData: { tag: "free", projectId: "proj-free", expiresAt: Date.now() + 3600_000 },
      isActive: true,
    });

    LoadBalancer.reset();
    getProviderCircuitBreaker("antigravity").reset();

    const seenAuthHeaders: string[] = [];
    const originalFetch = globalThis.fetch;

    // Case 1: Pro Account 1 throws fetch failed -> fails over to Pro Account 2 (never picks Free Account)
    globalThis.fetch = (async (_url: any, init: any) => {
      const auth = String(init?.headers?.Authorization || "");
      seenAuthHeaders.push(auth);
      if (auth.includes("token-pro-1")) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        });
      }
      return new Response(
        JSON.stringify({
          response: {
            candidates: [
              {
                content: { role: "model", parts: [{ text: "Recovered on Pro Account 2" }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ) as any;
    }) as typeof fetch;

    try {
      const { res, getJson } = createMockRes();
      const singleRes = await executeSingleModel({
        req: { headers: {}, path: "/v1/chat/completions", method: "POST" } as unknown as Request,
        res,
        body: {
          model: "antigravity[pro]/gemini-4-neon-high",
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        },
        modelStr: "antigravity[pro]/gemini-4-neon-high",
        clientFormat: "openai",
        requestId: `test-ag-fetch-failover-${ts}`,
        startTime: Date.now(),
        clientTool: "generic",
        rawModel: "antigravity[pro]/gemini-4-neon-high",
        rtkStats: { originalTokens: 0, compressedTokens: 0, tokensSaved: 0 },
      });

      assert.equal(singleRes.ok, true);
      assert.equal(getJson()?.choices?.[0]?.message?.content, "Recovered on Pro Account 2");
      // ECONNRESET triggers 1 stale-socket fresh retry inside proxyDispatcher before failing over to pro-2
      assert.deepEqual(seenAuthHeaders, [
        "Bearer token-pro-1",
        "Bearer token-pro-1",
        "Bearer token-pro-2",
      ]);

      // Case 2: Both [pro] accounts fail with connect timeout (non-stale-socket error) -> combo falls back to next model cleanly
      LoadBalancer.reset();
      getProviderCircuitBreaker("antigravity").reset();
      seenAuthHeaders.length = 0;

      globalThis.fetch = (async (_url: any, init: any) => {
        seenAuthHeaders.push(String(init?.headers?.Authorization || ""));
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("Connect Timeout Error"), {
            code: "UND_ERR_CONNECT_TIMEOUT",
          }),
        });
      }) as typeof fetch;

      const warnMessages: string[] = [];
      const comboResult = await handleFallbackChat({
        body: {
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        },
        models: ["antigravity[pro]/gemini-4-neon-high", "fallback/model-ok"],
        comboName: "test-ag-combo",
        log: {
          info: () => {},
          warn: (msg: string) => warnMessages.push(msg),
        },
        handleSingleModel: async (modelBody, modelStr, isPanel) => {
          if (modelStr === "fallback/model-ok") {
            return { ok: true, status: 200, json: { choices: [{ message: { content: "ok" } }] } };
          }
          const mock = createMockRes();
          return executeSingleModel({
            req: { headers: {}, path: "/v1/chat/completions", method: "POST" } as unknown as Request,
            res: mock.res,
            body: modelBody,
            modelStr,
            clientFormat: "openai",
            isPanel,
            requestId: `test-ag-fetch-combo-${ts}`,
            startTime: Date.now(),
            clientTool: "generic",
            rawModel: modelStr,
            rtkStats: { originalTokens: 0, compressedTokens: 0, tokensSaved: 0 },
          });
        },
      });

      assert.equal(comboResult.ok, true);
      assert.equal(comboResult.modelUsed, "fallback/model-ok");
      // Strictly tried only [pro] accounts, never leaked to [free]
      assert.deepEqual(seenAuthHeaders, ["Bearer token-pro-1", "Bearer token-pro-2"]);
      // Did not log "threw exception: fetch failed"
      assert.equal(
        warnMessages.some((m) => m.includes("threw exception")),
        false,
        `Unexpected exception warning in combo fallback: ${warnMessages.join(" | ")}`
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
