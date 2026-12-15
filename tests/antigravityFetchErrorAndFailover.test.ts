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
import { QuotaService } from "../src/core/usage/quotaService.js";
import { cooldownManager, getProviderCircuitBreaker, modelLockoutManager } from "../src/core/resilience/index.js";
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

  it("reports safe Google error codes when an auth retry is still rejected", async () => {
    const originalFetch = globalThis.fetch;
    const originalWarn = console.warn;
    const logs: string[] = [];
    const statuses: number[] = [];
    const requests: string[] = [];
    console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      requests.push(String((init.headers as Record<string, string>).Authorization));
      return new Response(JSON.stringify({
        error: {
          code: 403, status: "PERMISSION_DENIED", message: "secret-do-not-log",
          details: [{ reason: "SERVICE_DISABLED", domain: "googleapis.com", metadata: { token: "secret-do-not-log" } }],
        },
      }), { status: 403, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      const { res } = createMockRes();
      const context: any = {
        req: { headers: {} }, res,
        body: { model: "gemini-4-hydrogen-tiered-xhigh", messages: [{ role: "user", content: "hi" }], stream: false },
        account: { id: "test-safe-403", name: "test-safe-403", rawApiKey: "old-token", providerSpecificData: { projectId: "test-project" } },
        targetModel: "gemini-4-hydrogen-tiered-xhigh", clientFormat: "openai", requestId: "test-safe-403", startTime: Date.now(),
      };
      const result = await executeAntigravity(context, {
        handleAuthRefresh: async (_context: unknown, status: number) => {
          statuses.push(status);
          context.account.rawApiKey = "new-token";
          return true;
        },
      });
      assert.equal(result.status, 403);
      assert.deepEqual(statuses, [403]);
      assert.deepEqual(requests, ["Bearer old-token", "Bearer new-token"]);
      const output = logs.join(" ");
      assert.match(output, /PERMISSION_DENIED/);
      assert.match(output, /SERVICE_DISABLED/);
      assert.doesNotMatch(output, /secret-do-not-log|old-token|new-token/);
    } finally {
      console.warn = originalWarn;
      globalThis.fetch = originalFetch;
    }
  });

  it("does not refresh credentials for explicit Antigravity account restrictions", async () => {
    const originalFetch = globalThis.fetch;
    try {
      for (const reason of ["VALIDATION_REQUIRED", "TOS_VIOLATION"]) {
        let fetchCount = 0;
        let refreshCount = 0;
        const error = JSON.stringify({
          error: { status: "PERMISSION_DENIED", details: [{ reason }] },
        });
        globalThis.fetch = (async () => {
          fetchCount++;
          return new Response(error, { status: 403 });
        }) as typeof fetch;
        const context: any = {
          req: { headers: {} }, res: createMockRes().res,
          body: { messages: [{ role: "user", content: "hi" }], stream: false },
          account: { id: "restricted-account", rawApiKey: "test-token", providerSpecificData: { projectId: "test-project" } },
          targetModel: "gemini-4-hydrogen", clientFormat: "openai", requestId: "restricted-request", startTime: Date.now(),
        };
        const result = await executeAntigravity(context, {
          handleAuthRefresh: async () => { refreshCount++; return false; },
        });
        assert.equal(result.status, 403);
        assert.equal(result.error, error);
        assert.equal(result.skipAccountFailover, true);
        assert.equal(fetchCount, 1);
        assert.equal(refreshCount, 0);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not treat an error status or arbitrary body text as a restriction reason", async () => {
    const originalFetch = globalThis.fetch;
    try {
      for (const error of [
        { status: "VALIDATION_REQUIRED", details: [] },
        { status: "PERMISSION_DENIED", message: "VALIDATION_REQUIRED", details: [] },
      ]) {
        let refreshCount = 0;
        globalThis.fetch = (async () => new Response(JSON.stringify({ error }), { status: 403 })) as typeof fetch;
        const context: any = {
          req: { headers: {} }, res: createMockRes().res,
          body: { messages: [{ role: "user", content: "hi" }], stream: false },
          account: { id: "ambiguous-account", rawApiKey: "test-token", providerSpecificData: { projectId: "test-project" } },
          targetModel: "gemini-4-hydrogen", clientFormat: "openai", requestId: "ambiguous-request", startTime: Date.now(),
        };
        const result = await executeAntigravity(context, {
          handleAuthRefresh: async () => { refreshCount++; return false; },
        });
        assert.equal(result.status, 403);
        assert.equal(result.skipAccountFailover, undefined);
        assert.equal(refreshCount, 1);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves an account restriction on the bare-429 prompt retry", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    try {
      globalThis.fetch = (async () => {
        fetchCount++;
        return fetchCount === 1
          ? new Response(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Resource has been exhausted (e.g. check quota)." } }), { status: 429 })
          : new Response(JSON.stringify({ error: { status: "PERMISSION_DENIED", details: [{ reason: "VALIDATION_REQUIRED" }] } }), { status: 403 });
      }) as typeof fetch;
      const context: any = {
        req: { headers: {} }, res: createMockRes().res,
        body: { messages: [{ role: "system", content: "test" }, { role: "user", content: "hi" }], stream: false },
        account: { id: "restricted-prompt-retry", rawApiKey: "test-token", providerSpecificData: { projectId: "test-project" } },
        targetModel: "gemini-4-hydrogen", clientFormat: "openai", requestId: "restricted-prompt", startTime: Date.now(),
      };
      const result = await executeAntigravity(context, {});
      assert.equal(result.status, 403);
      assert.equal(result.skipAccountFailover, true);
      assert.equal(fetchCount, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves an explicit account restriction returned after OAuth refresh", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    let refreshCount = 0;
    try {
      globalThis.fetch = (async () => {
        fetchCount++;
        return fetchCount === 1
          ? new Response(JSON.stringify({ error: { status: "UNAUTHENTICATED" } }), { status: 401 })
          : new Response(JSON.stringify({ error: { status: "PERMISSION_DENIED", details: [{ reason: "VALIDATION_REQUIRED" }] } }), { status: 403 });
      }) as typeof fetch;
      const context: any = {
        req: { headers: {} }, res: createMockRes().res,
        body: { messages: [{ role: "user", content: "hi" }], stream: false },
        account: { id: "restricted-after-refresh", rawApiKey: "old-token", providerSpecificData: { projectId: "test-project" } },
        targetModel: "gemini-4-hydrogen", clientFormat: "openai", requestId: "restricted-refresh", startTime: Date.now(),
      };
      const result = await executeAntigravity(context, {
        handleAuthRefresh: async () => { refreshCount++; context.account.rawApiKey = "new-token"; return true; },
      });
      assert.equal(result.status, 403);
      assert.equal(result.skipAccountFailover, true);
      assert.equal(fetchCount, 2);
      assert.equal(refreshCount, 1);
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

  it("distinguishes terminal accounts from exhausted quota when no account is available", async () => {
    const previous = ProviderRepository.getProviderById("antigravity");
    ProviderRepository.ensureProviderExists("antigravity");
    const existing = ProviderRepository.getProviderById("antigravity")!;
    const ts = Date.now();
    const tag = `terminal-${ts}`;
    const id = `ag-terminal-${ts}`;
    const model = "gemini-4-hydrogen-tiered-xhigh";

    try {
      ProviderRepository.saveProvider({ ...existing, isActive: true, strategy: "smart-quota" });
      ProviderRepository.addAccount({
        id, providerId: "antigravity", name: id, rawApiKey: "test-token",
        isActive: true, providerSpecificData: { tag, projectId: "test-project" },
      });
      ProviderRepository.updateCachedQuota(id, JSON.stringify({
        accountId: id, providerId: "antigravity",
        quotas: [{ label: "Gemini (Weekly)", remainingPercentage: 100, resetAt: null }],
      }), ts);
      LoadBalancer.reset();
      modelLockoutManager.reset();
      getProviderCircuitBreaker("antigravity").reset();
      cooldownManager.markTerminal(id, "synthetic revoked credentials");

      const { res } = createMockRes();
      const result = await executeSingleModel({
        req: { headers: {}, path: "/v1/chat/completions", method: "POST" } as unknown as Request,
        res, body: { model, messages: [{ role: "user", content: "hi" }], stream: false },
        modelStr: `antigravity[${tag}]/${model}`, clientFormat: "openai", prefixHash: null,
        requestId: `test-ag-terminal-${ts}`, startTime: ts, clientTool: "generic",
        rawModel: `antigravity[${tag}]/${model}`,
        rtkStats: { originalTokens: 0, compressedTokens: 0, tokensSaved: 0 },
      });
      assert.equal(result.status, 503);
      assert.match(String(result.error), /terminal: 1/);
      assert.match(String(result.error), /quota exhausted: 0/);

      cooldownManager.clearAccount(id);
      modelLockoutManager.lockModel("antigravity", id, model);
      const locked = await executeSingleModel({
        req: { headers: {}, path: "/v1/chat/completions", method: "POST" } as unknown as Request,
        res: createMockRes().res, body: { model, messages: [{ role: "user", content: "hi" }], stream: false },
        modelStr: `antigravity[${tag}]/${model}`, clientFormat: "openai", prefixHash: null,
        requestId: `test-ag-locked-${ts}`, startTime: ts, clientTool: "generic",
        rawModel: `antigravity[${tag}]/${model}`,
        rtkStats: { originalTokens: 0, compressedTokens: 0, tokensSaved: 0 },
      });
      assert.equal(locked.status, 503);
      assert.match(String(locked.error), /model locked: 1/);
      assert.match(String(locked.error), /quota exhausted: 0/);
    } finally {
      LoadBalancer.reset();
      modelLockoutManager.reset();
      getProviderCircuitBreaker("antigravity").reset();
      ProviderRepository.deleteAccount(id);
      if (previous) ProviderRepository.saveProvider(previous);
      else ProviderRepository.deleteProvider("antigravity");
    }
  });

  it("stops trying Antigravity accounts after an explicit restriction but allows combo fallback", async () => {
    const previous = ProviderRepository.getProviderById("antigravity");
    ProviderRepository.ensureProviderExists("antigravity");
    const existing = ProviderRepository.getProviderById("antigravity")!;
    const ts = Date.now();
    const tag = `restriction-${ts}`;
    const ids = [0, 1].map((index) => `ag-restriction-${index}-${ts}`);
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    const model = "gemini-4-hydrogen-tiered-xhigh";
    const modelStr = `antigravity[${tag}]/${model}`;
    const warning = JSON.stringify({ error: { status: "PERMISSION_DENIED", details: [{ reason: "VALIDATION_REQUIRED" }] } });

    try {
      ProviderRepository.saveProvider({ ...existing, isActive: true, strategy: "fill-first" });
      ids.forEach((id, index) => ProviderRepository.addAccount({
        id, providerId: "antigravity", name: id, rawApiKey: `restriction-token-${index}`,
        isActive: true, sortOrder: index, providerSpecificData: { tag, projectId: "test-project" },
      }));
      LoadBalancer.reset();
      modelLockoutManager.reset();
      getProviderCircuitBreaker("antigravity").reset();
      globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
        calls.push(String((init.headers as Record<string, string>).Authorization));
        return new Response(warning, { status: 403 });
      }) as typeof fetch;

      const single = async () => executeSingleModel({
        req: { headers: {}, path: "/v1/chat/completions", method: "POST" } as unknown as Request,
        res: createMockRes().res, body: { messages: [{ role: "user", content: "hi" }], stream: false },
        modelStr, clientFormat: "openai", prefixHash: null, requestId: `ag-restriction-${ts}`,
        startTime: ts, clientTool: "generic", rawModel: modelStr,
        rtkStats: { originalTokens: 0, compressedTokens: 0, tokensSaved: 0 },
      });
      const first = await single();
      assert.equal(first.status, 403);
      assert.equal(first.skipAccountFailover, true);
      assert.equal(cooldownManager.isTerminal(ids[0]), true);
      assert.deepEqual(calls, ["Bearer restriction-token-0"]);

      LoadBalancer.reset();
      const attempts: string[] = [];
      const combo = await handleFallbackChat({
        body: { messages: [{ role: "user", content: "hi" }], stream: false },
        models: [modelStr, "fallback/model"], comboName: "restriction-test", autoSwitch: false,
        log: { info: () => {}, warn: () => {} },
        handleSingleModel: async (_body, candidate) => {
          attempts.push(candidate);
          return candidate === modelStr ? await single() : { ok: true, status: 200, json: { content: "fallback" } };
        },
      });
      assert.equal(combo.ok, true);
      assert.deepEqual(attempts, [modelStr, "fallback/model"]);
      assert.deepEqual(calls, ["Bearer restriction-token-0", "Bearer restriction-token-0"]);
      assert.equal(cooldownManager.isTerminal(ids[0]), true);
      assert.equal(cooldownManager.isTerminal(ids[1]), false);
    } finally {
      globalThis.fetch = originalFetch;
      LoadBalancer.reset();
      modelLockoutManager.reset();
      getProviderCircuitBreaker("antigravity").reset();
      for (const id of ids) ProviderRepository.deleteAccount(id);
      if (previous) ProviderRepository.saveProvider(previous);
      else ProviderRepository.deleteProvider("antigravity");
    }
  });

  it("dispatches the sleeping account selected after an Antigravity 429", async () => {
    const previous = ProviderRepository.getProviderById("antigravity");
    ProviderRepository.ensureProviderExists("antigravity");
    const existing = ProviderRepository.getProviderById("antigravity")!;
    const ts = Date.now();
    const tag = `wake-${ts}`;
    const ids = [0, 1, 2].map((index) => `ag-wake-${index}-${ts}`);
    const tokens = [0, 1, 2].map((index) => `wake-token-${index}`);
    const fetchBefore = globalThis.fetch;
    const quotaService = QuotaService.getInstance();
    const quotaFetchBefore = quotaService.fetchQuotaForAccount;
    const seen: string[] = [];

    try {
      ProviderRepository.saveProvider({ ...existing, isActive: true, strategy: "smart-quota" });
      ids.forEach((id, index) => {
        ProviderRepository.addAccount({
          id, providerId: "antigravity", name: id, rawApiKey: tokens[index],
          isActive: true, sortOrder: index, providerSpecificData: { tag, projectId: "test-project" },
        });
        const weekly = index === 0 ? 90 : index === 1 ? 100 : 80;
        const resetAt = index === 0 ? ts + 3600_000 : index === 1 ? null : ts + 5 * 86400_000;
        ProviderRepository.updateCachedQuota(id, JSON.stringify({
          accountId: id, providerId: "antigravity",
          quotas: [{ label: "Gemini (Weekly)", remainingPercentage: weekly, resetAt }],
        }), ts);
      });
      LoadBalancer.reset();
      getProviderCircuitBreaker("antigravity").reset();
      quotaService.fetchQuotaForAccount = (async () => ({
        accountId: ids[0], providerId: "antigravity", accountName: ids[0],
        plan: "Test", isActive: true, quotas: [], lastFetchedAt: Date.now(),
      })) as typeof quotaService.fetchQuotaForAccount;
      globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
        const auth = String((init.headers as Record<string, string>).Authorization);
        seen.push(auth);
        if (auth === `Bearer ${tokens[0]}`) {
          return new Response(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", details: [{ retryDelay: "45s" }] } }), { status: 429 });
        }
        return new Response(JSON.stringify({
          response: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const { res } = createMockRes();
      const result = await executeSingleModel({
        req: { headers: {}, path: "/v1/chat/completions", method: "POST" } as unknown as Request,
        res, body: { model: "gemini-4-hydrogen-tiered-xhigh", messages: [{ role: "user", content: "hi" }], stream: false },
        modelStr: `antigravity[${tag}]/gemini-4-hydrogen-tiered-xhigh`, clientFormat: "openai",
        requestId: `test-ag-wake-${ts}`, startTime: ts, clientTool: "generic",
        rawModel: `antigravity[${tag}]/gemini-4-hydrogen-tiered-xhigh`, prefixHash: null,
        rtkStats: { originalTokens: 0, compressedTokens: 0, tokensSaved: 0 },
      });
      assert.equal(result.ok, true);
      assert.deepEqual(seen, [`Bearer ${tokens[0]}`, `Bearer ${tokens[1]}`]);
    } finally {
      globalThis.fetch = fetchBefore;
      quotaService.fetchQuotaForAccount = quotaFetchBefore;
      LoadBalancer.reset();
      getProviderCircuitBreaker("antigravity").reset();
      for (const id of ids) ProviderRepository.deleteAccount(id);
      if (previous) ProviderRepository.saveProvider(previous);
      else ProviderRepository.deleteProvider("antigravity");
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
