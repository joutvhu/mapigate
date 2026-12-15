process.env.NODE_ENV = "test";

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "express";
import { executeAntigravity } from "../src/providers/runtime/antigravity/executor.js";
import { AntigravityProvider } from "../src/providers/runtime/antigravity/provider.js";
import { executeSingleModel } from "../src/server/proxy/singleModelExecutor.js";
import { extractSessionId } from "../src/server/proxy/executorHelpers.js";
import { LoadBalancer } from "../src/core/router/loadBalancer.js";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";
import {
  cooldownManager,
  getProviderCircuitBreaker,
  modelLockoutManager,
} from "../src/core/resilience/index.js";
import { getDatabase } from "../src/storage/database.js";
import {
  attachOriginalRequest,
  type OriginalRequestMaterial,
} from "../src/shared/types/originalRequest.js";

// Account orchestration for the MITM-antigravity path (FEAT-003):
// - the captured Cloud Code PA envelope sessionId keys LoadBalancer session stickiness
//   so one intercepted Antigravity Desktop session is served by one Mapigate account;
// - upstream authentication always uses the Mapigate account token, never the
//   intercepted client's token;
// - account-restriction semantics (403 VALIDATION_REQUIRED/TOS_VIOLATION ->
//   skipAccountFailover, no account failover) stay exactly as they are.
// Protocol correctness only: Google's Antigravity Additional Terms prohibit using
// Antigravity OAuth/entitlements outside the official runtime.

function buildOriginalMaterial(
  sessionId: string | number,
  headers: Record<string, string> = {}
): OriginalRequestMaterial {
  return {
    kind: "cloudcode-pa-envelope",
    capturedAt: Date.now(),
    envelope: {
      requestId: `agent/orch-conv/${Date.now()}/traj-1/1`,
      sessionId,
      trajectoryId: "traj-1",
      thoughtSignatures: {},
    },
    headers: { "user-agent": "antigravity/test-fixture", ...headers },
  };
}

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
    res: res as any,
    getStatus: () => statusCode,
    getJson: () => jsonBody,
  };
}

describe("Antigravity account orchestration (MITM session pinning)", () => {
  const createdAccountIds: string[] = [];
  const touchedProviders: Array<ReturnType<typeof ProviderRepository.getProviderById>> = [];
  const testProviderId = "test_ag_orch_prov";

  before(() => {
    LoadBalancer.reset();
    const db = getDatabase();
    db.run("DELETE FROM provider_accounts WHERE provider_id = ?", testProviderId);
    db.run("DELETE FROM providers WHERE id = ?", testProviderId);
    ProviderRepository.saveProvider({
      id: testProviderId,
      name: "AG Orchestration Test Provider",
      baseUrl: "https://api.test-orch.com/v1",
      format: "openai",
      strategy: "round-robin",
      isActive: true,
    });
    ProviderRepository.addAccount({
      id: "acc_ag_orch_1",
      providerId: testProviderId,
      name: "AG Orch Account 1",
      apiKeyEncrypted: "enc_orch_1",
      rawApiKey: "orch_key_1",
      isActive: true,
      priority: 1,
    });
    ProviderRepository.addAccount({
      id: "acc_ag_orch_2",
      providerId: testProviderId,
      name: "AG Orch Account 2",
      apiKeyEncrypted: "enc_orch_2",
      rawApiKey: "orch_key_2",
      isActive: true,
      priority: 2,
    });
  });

  after(() => {
    for (const id of createdAccountIds) {
      try {
        ProviderRepository.deleteAccount(id);
      } catch {}
    }
    for (const saved of touchedProviders) {
      if (saved) {
        try {
          ProviderRepository.saveProvider(saved);
        } catch {}
      }
    }
    const db = getDatabase();
    db.run("DELETE FROM provider_accounts WHERE provider_id = ?", testProviderId);
    db.run("DELETE FROM providers WHERE id = ?", testProviderId);
    try {
      db.run("DELETE FROM request_logs WHERE request_id LIKE 'test-ag-orch-%'");
      db.run("DELETE FROM request_details WHERE request_id LIKE 'test-ag-orch-%'");
    } catch {}
    LoadBalancer.reset();
    modelLockoutManager.reset();
    getProviderCircuitBreaker("antigravity").reset();
    for (const id of createdAccountIds) {
      try {
        cooldownManager.clearAccount(id);
      } catch {}
    }
  });

  describe("extractSessionId fallback to the captured envelope sessionId", () => {
    it("falls back to body.mapigateOriginalRequest envelope sessionId when headers and body fields yield nothing", () => {
      const body = attachOriginalRequest(
        { model: "antigravity/gemini-4-neon-high", messages: [{ role: "user", content: "hi" }] },
        buildOriginalMaterial("sess_desktop_orch_abc")
      );
      assert.equal(extractSessionId({ headers: {} }, body), "sess_desktop_orch_abc");
    });

    it("normalizes a numeric envelope sessionId to its string form", () => {
      const body = attachOriginalRequest(
        { model: "antigravity/gemini-4-neon-high", messages: [{ role: "user", content: "hi" }] },
        buildOriginalMaterial(98765432101)
      );
      assert.equal(extractSessionId({ headers: {} }, body), "98765432101");
    });

    it("keeps header and body-field precedence over the captured envelope sessionId", () => {
      const body = attachOriginalRequest(
        {
          model: "antigravity/gemini-4-neon-high",
          sessionId: "body-level-session",
          messages: [{ role: "user", content: "hi" }],
        },
        buildOriginalMaterial("envelope-level-session")
      );
      assert.equal(extractSessionId({ headers: {} }, body), "body-level-session");
      assert.equal(
        extractSessionId({ headers: { "x-session-id": "header-session" } }, body),
        "header-session"
      );
    });
  });

  describe("LoadBalancer session stickiness on the original envelope sessionId", () => {
    it("pins repeated pickAccount calls for one intercepted session to the same Mapigate account", () => {
      LoadBalancer.reset();
      const body = attachOriginalRequest(
        { model: "antigravity/gemini-4-neon-high", messages: [{ role: "user", content: "hi" }] },
        buildOriginalMaterial("sess_desktop_sticky_orch")
      );
      const sessionId = extractSessionId({ headers: {} }, body);
      assert.equal(sessionId, "sess_desktop_sticky_orch");

      const firstPick = LoadBalancer.pickAccount(testProviderId, { sessionId });
      assert.ok(firstPick, "first pick must select an account");
      for (let i = 0; i < 10; i++) {
        const pick = LoadBalancer.pickAccount(testProviderId, { sessionId });
        assert.equal(
          pick?.id,
          firstPick.id,
          `intercepted session must stay pinned to one Mapigate account (turn ${i + 1})`
        );
      }
    });
  });

  it("executeAntigravity authenticates upstream with the Mapigate account token, never the intercepted client token", async () => {
    const originalFetch = globalThis.fetch;
    const capturedAuthHeaders: string[] = [];
    const capturedBodies: string[] = [];
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      capturedAuthHeaders.push(String((init.headers as Record<string, string>).Authorization));
      capturedBodies.push(String(init.body));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: "hello from mapigate account" }] },
              finishReason: "STOP",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const mapigateAccountToken = "mapigate-account-token-orch";
    const interceptedClientToken = "intercepted-client-token-orch";
    const mockContext: any = {
      req: {
        headers: {
          authorization: `Bearer ${interceptedClientToken}`,
          "user-agent": "antigravity/test-fixture",
        },
      },
      res: createMockRes().res,
      body: attachOriginalRequest(
        {
          model: "antigravity/gemini-4-neon-high",
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        },
        buildOriginalMaterial("sess_desktop_token_orch")
      ),
      account: {
        id: "acc_ag_orch_token",
        providerId: "antigravity",
        name: "AG Orch Token Account",
        rawApiKey: mapigateAccountToken,
        providerSpecificData: { projectId: "test-project" },
      },
      targetModel: "gemini-4-neon-high",
      clientFormat: "openai",
      requestId: `test-ag-orch-token-${Date.now()}`,
      startTime: Date.now(),
    };

    try {
      const provider = new AntigravityProvider();
      const result = await executeAntigravity(mockContext, provider);
      assert.equal(result.ok, true);
      assert.equal(capturedAuthHeaders.length, 1);
      assert.equal(capturedAuthHeaders[0], `Bearer ${mapigateAccountToken}`);
      for (const bodyText of capturedBodies) {
        assert.ok(
          !bodyText.includes(interceptedClientToken),
          "intercepted client token must never reach the upstream request body"
        );
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not fail over to another account after a 403 VALIDATION_REQUIRED/TOS_VIOLATION restriction", async () => {
    const previous = ProviderRepository.getProviderById("antigravity");
    touchedProviders.push(previous);
    ProviderRepository.ensureProviderExists("antigravity");
    const existing = ProviderRepository.getProviderById("antigravity")!;
    const originalFetch = globalThis.fetch;

    try {
      for (const reason of ["VALIDATION_REQUIRED", "TOS_VIOLATION"]) {
        const ts = Date.now();
        const tag = `orch-${reason.toLowerCase()}-${ts}`;
        const ids = [0, 1].map((index) => `ag-orch-${reason.toLowerCase()}-${index}-${ts}`);
        const tokens = ids.map((id) => `orch-token-${id}`);
        const model = "gemini-4-hydrogen-tiered-xhigh";
        const modelStr = `antigravity[${tag}]/${model}`;
        const calls: string[] = [];

        ProviderRepository.saveProvider({ ...existing, isActive: true, strategy: "fill-first" });
        ids.forEach((id, index) => {
          ProviderRepository.addAccount({
            id,
            providerId: "antigravity",
            name: id,
            rawApiKey: tokens[index],
            isActive: true,
            sortOrder: index,
            providerSpecificData: { tag, projectId: "test-project" },
          });
          createdAccountIds.push(id);
        });
        LoadBalancer.reset();
        modelLockoutManager.reset();
        getProviderCircuitBreaker("antigravity").reset();

        globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
          calls.push(String((init.headers as Record<string, string>).Authorization));
          return new Response(
            JSON.stringify({
              error: { status: "PERMISSION_DENIED", details: [{ reason }] },
            }),
            { status: 403 }
          );
        }) as typeof fetch;

        const result = await executeSingleModel({
          req: { headers: {}, path: "/v1/chat/completions", method: "POST" } as unknown as Request,
          res: createMockRes().res,
          body: attachOriginalRequest(
            {
              model,
              messages: [{ role: "user", content: "hi" }],
              stream: false,
            },
            buildOriginalMaterial(`sess_desktop_restrict_${reason}`)
          ),
          modelStr,
          clientFormat: "openai",
          prefixHash: null,
          requestId: `test-ag-orch-restrict-${reason}-${ts}`,
          startTime: ts,
          clientTool: "generic",
          rawModel: modelStr,
          rtkStats: { originalTokens: 0, compressedTokens: 0, tokensSaved: 0 },
        } as any);

        assert.equal(result.status, 403);
        assert.equal(
          result.skipAccountFailover,
          true,
          `${reason} must set skipAccountFailover (restriction semantics unchanged)`
        );
        assert.deepEqual(
          calls,
          [`Bearer ${tokens[0]}`],
          `${reason} must be a single-attempt dispatch; the second account must never be tried`
        );

        for (const id of ids) {
          try {
            cooldownManager.clearAccount(id);
          } catch {}
        }
        LoadBalancer.reset();
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (previous) ProviderRepository.saveProvider(previous);
      else ProviderRepository.deleteProvider("antigravity");
    }
  });
});
