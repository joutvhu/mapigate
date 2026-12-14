process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";

import app from "../src/server/index.js";
import { ProviderRegistry } from "../src/providers/core/registry.js";
import {
  PROVIDER_REGISTRY,
  getRegistryProvider,
} from "../src/providers/core/metadataRegistry.js";
import { COMMUNITY_PROVIDERS_CATALOG } from "../src/providers/catalog/communityCatalog.js";
import QwenCloudProvider, {
  normalizeQwenCloudEndpoint,
  resolveQwenCloudBaseUrl,
} from "../src/providers/runtime/qwencloud/provider.js";
import { metadata } from "../src/providers/runtime/qwencloud/metadata.js";
import {
  QWENCLOUD_FREE_TOKENS_PER_MODEL,
  getQwenCloudUsage,
  parseIndividualTokenPlanResponse,
  parseTeamTokenPlanResponse,
} from "../src/providers/runtime/qwencloud/quota.js";
import {
  isSensitiveKey,
  maskSensitivePsd,
  sanitizePsdForExport,
} from "../src/shared/utils/security.js";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";
import { LogRepository } from "../src/storage/repositories/logRepo.js";
import { getDatabase } from "../src/storage/database.js";
import type { ProviderRequestContext } from "../src/providers/core/types.js";

test("QwenCloud - Metadata, Registry, Alias Isolation, and Community Catalog Promotion", () => {
  const reg = PROVIDER_REGISTRY["qwencloud"];
  assert.ok(reg, "qwencloud must be registered in PROVIDER_REGISTRY");
  assert.equal(reg.id, "qwencloud");
  assert.equal(reg.name, "QwenCloud");
  assert.equal(reg.image, "/assets/providers/qwencloud/icon.png");

  const iconPath = path.resolve("src/providers/runtime/qwencloud/assets/icon.png");
  assert.ok(fs.existsSync(iconPath), "qwencloud icon.png must exist");

  // Declarative UI fields
  assert.ok(reg.optionalCookie, "qwencloud must declare optionalCookie");
  assert.equal(reg.optionalCookie?.field, "qwenCookie");
  assert.ok(reg.optionalEndpoint, "qwencloud must declare optionalEndpoint");
  assert.equal(reg.optionalEndpoint?.field, "baseUrl");

  // Aliases resolve to qwencloud without colliding with alicode
  for (const alias of ["qwencloud", "qwen-cloud", "qwen-cloud-token-plan", "qwencloud-token-plan", "qc"]) {
    assert.equal(ProviderRegistry.resolveCanonicalId(alias), "qwencloud");
    assert.equal(getRegistryProvider(alias)?.id, "qwencloud");
    assert.equal(ProviderRegistry.get(alias).id, "qwencloud");
  }
  for (const alicodeAlias of ["alicode", "alibaba", "dashscope", "qwen"]) {
    assert.equal(ProviderRegistry.resolveCanonicalId(alicodeAlias), "alicode");
    assert.equal(ProviderRegistry.get(alicodeAlias).id, "alicode");
  }

  // Community catalog stubs removed
  assert.equal(
    COMMUNITY_PROVIDERS_CATALOG.some((c) => c.id === "qwen-cloud" || c.id === "qwen-cloud-token-plan"),
    false,
    "qwen-cloud and qwen-cloud-token-plan must be removed from COMMUNITY_PROVIDERS_CATALOG"
  );
  const catalogJson = JSON.parse(
    fs.readFileSync(path.resolve("src/shared/constants/communityProvidersCatalog.json"), "utf8")
  );
  assert.equal(
    catalogJson.some((c: any) => c.id === "qwen-cloud" || c.id === "qwen-cloud-token-plan"),
    false,
    "qwen-cloud and qwen-cloud-token-plan must be removed from communityProvidersCatalog.json"
  );

  // Required models
  const modelIds = new Set(reg.models.map((m) => m.id));
  for (const required of [
    "qwen4-max",
    "qwen4-35b-a3b",
    "qwen3.8-max",
    "qwen3.8-max-preview",
    "qwen3.8-flash",
    "qwen3.7-max",
    "qwen3.7-plus",
    "qwen3.6-max",
    "qwen3.6-max-0902",
    "qwen3.6-plus",
    "qwen3.6-flash",
    "qwen3.6-2.4t-a95b",
    "qwen3.6-27b",
    "qwen3.5-plus",
    "qwen3-coder-next",
    "qwen3-coder-plus",
    "glm-5.4",
    "glm-5.2",
    "deepseek-v4-pro",
    "deepseek-v4.1-flash",
    "deepseek-v4-flash-0731",
  ]) {
    assert.ok(modelIds.has(required), `qwencloud must include model '${required}'`);
  }
});

test("QwenCloud - Endpoint, Region, Plan, and Dual-Protocol Resolution", async () => {
  // Token auto-detection
  assert.equal(
    resolveQwenCloudBaseUrl(undefined, "sk-123456"),
    "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl(undefined, "sk-ws-123456"),
    "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl(undefined, "tp-123456"),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl(undefined, "sk-sp-123456"),
    "https://coding-intl.dashscope.aliyuncs.com/v1"
  );

  // Explicit regions
  assert.equal(
    resolveQwenCloudBaseUrl("token-plan", "sk-sp-123"),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl("token-plan-cn", "sk-sp-123"),
    "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl("token-plan", "tp-123", undefined, undefined, true),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl("coding-intl", "sk-sp-123"),
    "https://coding-intl.dashscope.aliyuncs.com/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl("coding-cn", "sk-sp-123"),
    "https://coding.dashscope.aliyuncs.com/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl("us-east-1", "sk-123"),
    "https://dashscope-us.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl("eu-central-1", "sk-123"),
    "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl("ap-northeast-1", "sk-123"),
    "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl("cn-beijing", "sk-123"),
    "https://dashscope.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl("cn-hongkong", "sk-123"),
    "https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1"
  );

  // Dedicated workspace URL & workspaceId
  assert.equal(
    normalizeQwenCloudEndpoint("ws-abc123.ap-southeast-1.maas.aliyuncs.com"),
    "https://ws-abc123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl("ap-southeast-1", "sk-ws-1", undefined, "ws-abc123"),
    "https://ws-abc123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"
  );
  assert.equal(
    resolveQwenCloudBaseUrl(
      "ap-southeast-1",
      "sk-ws-1",
      "https://ws-custom.eu-central-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions"
    ),
    "https://ws-custom.eu-central-1.maas.aliyuncs.com/compatible-mode/v1"
  );

  // Provider runtime URL, headers, and body for OpenAI vs Anthropic targetFormat
  const provider = new QwenCloudProvider();
  const baseContext: ProviderRequestContext = {
    req: { headers: {} } as any,
    requestId: "req_qc_1",
    startTime: Date.now(),
    clientTool: "claude-code",
    rawModel: "qwencloud/qwen3.8-max",
    targetModel: "qwen3.8-max",
    clientFormat: "openai",
    targetFormat: "openai",
    rtkStats: { compressedTokens: 0, tokensSaved: 0 },
    body: {
      model: "qwen3.8-max",
      messages: [{ role: "user", content: "hello" }],
      thinking: { type: "enabled" },
    },
    provider: metadata as any,
    account: {
      id: "acc_qc_1",
      providerId: "qwencloud",
      name: "Token Plan Account",
      rawApiKey: "sk-sp-test123",
      isActive: true,
      rateLimitHits: 0,
      createdAt: Date.now(),
      providerSpecificData: { region: "token-plan" },
    } as any,
  };

  assert.equal(
    provider.buildUrl(baseContext),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions"
  );
  const openAiBody = provider.transformRequestBody(baseContext);
  assert.equal("thinking" in openAiBody, false, "OpenAI mode strips raw thinking field");

  const claudeContext: ProviderRequestContext = {
    ...baseContext,
    targetFormat: "claude",
    body: {
      model: "qwen3.8-max",
      messages: [{ role: "user", content: "hello" }],
      max_tokens: 1024,
    },
  };
  assert.equal(
    provider.buildUrl(claudeContext),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic/v1/messages"
  );
  const claudeHeaders = await provider.buildHeaders(claudeContext);
  assert.equal(claudeHeaders["x-api-key"], "sk-sp-test123");
  assert.equal(claudeHeaders["anthropic-version"], "2023-06-01");
  const claudeBody = provider.transformRequestBody(claudeContext);
  assert.equal(claudeBody.model, "qwen3.8-max");
  assert.ok(Array.isArray(claudeBody.messages));
});

test("QwenCloud - Individual & Team Token Plan Quota Parsing and Live Cookie Sync", async () => {
  // 1. Pure Team Token Plan parser
  const teamParsed = parseTeamTokenPlanResponse({
    code: "200",
    data: {
      Data: {
        SubscriptionGroupList: [
          {
            SpecType: "Team Pro",
            NextCycleFlushTime: "2026-09-01T00:00:00Z",
            EquityList: [
              { EquityCode: "other_metric", TotalValue: 10, SurplusValue: 5 },
              { EquityCode: "credit_value", TotalValue: 10000, SurplusValue: 7500 },
            ],
          },
        ],
      },
    },
  });
  assert.equal(teamParsed.plan, "Team Token Plan (Team Pro)");
  assert.ok(teamParsed.quotas["team_credits"]);
  assert.equal(teamParsed.quotas["team_credits"].used, 2500);
  assert.equal(teamParsed.quotas["team_credits"].total, 10000);
  assert.equal(teamParsed.quotas["team_credits"].remainingPercentage, 75);
  assert.equal(teamParsed.quotas["team_credits"].resetAt, Date.parse("2026-09-01T00:00:00Z"));

  // 2. Pure Individual Token Plan parser with quota-config join
  const indParsed = parseIndividualTokenPlanResponse(
    {
      data: {
        Data: {
          per5HourPercentage: 20,
          per1WeekPercentage: 45,
          per1MonthPercentage: 10,
        },
      },
    },
    {
      data: {
        Data: {
          specCode: "tp_pro",
          specName: "Pro",
          nextCycleFlushTime: "2026-09-01T00:00:00Z",
        },
      },
    },
    {
      data: {
        Data: [
          {
            specCode: "tp_pro",
            per5HourCredit: 1000,
            per1WeekCredit: 5000,
            per1MonthCredit: 20000,
          },
        ],
      },
    }
  );
  assert.equal(indParsed.plan, "Token Plan (Pro)");
  assert.equal(indParsed.quotas["session_5h"]?.used, 200);
  assert.equal(indParsed.quotas["session_5h"]?.total, 1000);
  assert.equal(indParsed.quotas["session_5h"]?.remainingPercentage, 80);
  assert.equal(indParsed.quotas["weekly_7d"]?.used, 2250);
  assert.equal(indParsed.quotas["weekly_7d"]?.total, 5000);
  assert.equal(indParsed.quotas["monthly"]?.used, 2000);
  assert.equal(indParsed.quotas["monthly"]?.total, 20000);

  // 3. End-to-end mocked live cookie sync (resolving sec_token + Nbid + Team + Individual)
  const calls: string[] = [];
  let capturedTeamParams: any = null;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/tool/user/info.json")) {
      return new Response(JSON.stringify({ data: { secToken: "sec_live_123" } }), { status: 200 });
    }
    if (url.includes("action=LoadHumanInfo")) {
      return new Response(JSON.stringify({ data: { Data: { Nbid: "nbid_999" } } }), { status: 200 });
    }
    if (url.includes("action=GetSeatSubscriptionSummary")) {
      const form = new URLSearchParams(String(init?.body || ""));
      capturedTeamParams = JSON.parse(form.get("params") || "{}");
      return new Response(
        JSON.stringify({
          data: {
            Data: {
              SubscriptionGroupList: [
                {
                  SpecType: "Team",
                  NextCycleFlushTime: 1790000000,
                  EquityList: [{ EquityCode: "credit_value", TotalValue: 5000, SurplusValue: 4000 }],
                },
              ],
            },
          },
        }),
        { status: 200 }
      );
    }
    if (url.includes("%2Fusage")) {
      return new Response(
        JSON.stringify({ data: { Data: { per5HourPercentage: 30, per1WeekPercentage: 60 } } }),
        { status: 200 }
      );
    }
    if (url.includes("%2Fsubscription")) {
      return new Response(JSON.stringify({ data: { Data: { specCode: "tp_lite" } } }), { status: 200 });
    }
    if (url.includes("%2Fquota-config")) {
      return new Response(JSON.stringify({ data: { Data: [] } }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };

  const liveResult = await getQwenCloudUsage(
    "sk-sp-123",
    { qwenCookie: "login_aliyunid=alice; sec_token=fallback_sec" },
    "acc_qc_live",
    { fetchFn: mockFetch }
  );

  assert.equal(capturedTeamParams?.productCode, "sfm_tokenplanteams_dp_intl");
  assert.equal(capturedTeamParams?.Nbid, "nbid_999");
  assert.ok(liveResult.quotas?.["team_credits"]);
  assert.ok(liveResult.quotas?.["session_5h"]);
  assert.equal(liveResult.quotas?.["session_5h"]?.displayName, "Session (5h)");
  assert.equal(liveResult.quotas?.["session_5h"]?.remainingPercentage, 70);
  assert.ok(liveResult.quotas?.["weekly_7d"]);
  assert.equal(liveResult.quotas?.["weekly_7d"]?.displayName, "Weekly (7d)");
  assert.equal(liveResult.quotas?.["weekly_7d"]?.remainingPercentage, 40);

  // 4. Expired / 401 cookie response handled gracefully
  const expiredFetch: typeof fetch = async () => new Response("Unauthorized", { status: 401 });
  const expiredResult = await getQwenCloudUsage(
    "sk-sp-123",
    { qwenCookie: "login_aliyunid=expired" },
    "acc_qc_exp",
    { fetchFn: expiredFetch }
  );
  assert.equal(expiredResult.error, undefined, "Expired cookie must be non-fatal (no error field)");
  assert.match(expiredResult.message || "", /expired|unauthorized/i);
  assert.deepEqual(expiredResult.quotas, {});
});

test("QwenCloud - Local 1M-Token Free Quota Fallback from SQLite Usage Logs", async () => {
  const db = getDatabase();
  const accId = `acc_qc_local_${Date.now()}`;
  const provId = "qwencloud";

  ProviderRepository.ensureProviderExists(provId);
  ProviderRepository.addAccount({
    id: accId,
    providerId: provId,
    name: "QwenCloud Free Key",
    rawApiKey: "sk-free-tier-test",
    providerSpecificData: { region: "ap-southeast-1" },
  });

  try {
    // 1. Before any usage exists -> informative summary bucket + cookie instructions
    const emptyResult = await getQwenCloudUsage("sk-free-tier-test", { region: "ap-southeast-1" }, accId);
    assert.ok(emptyResult.quotas?.["free_allowance"]);
    assert.equal(emptyResult.quotas["free_allowance"].total, QWENCLOUD_FREE_TOKENS_PER_MODEL);
    assert.equal(emptyResult.quotas["free_allowance"].used, 0);
    assert.match(emptyResult.quotas["free_allowance"].displayName || "", /tokens/i);
    assert.match(emptyResult.message || "", /home\.qwencloud\.com/i);

    // 2. Record token usage across two models
    LogRepository.saveLog({
      id: `log_qc_1_${Date.now()}`,
      timestamp: Date.now(),
      clientTool: "claude-code",
      requestedModel: "qwen3.8-max",
      actualModel: "qwen3.8-max",
      providerId: provId,
      promptTokens: 150_000,
      completionTokens: 50_000,
      tokensSavedByRtk: 0,
      accountId: accId,
      accountName: "QwenCloud Free Key",
      durationMs: 400,
      status: "success",
    });
    LogRepository.saveLog({
      id: `log_qc_2_${Date.now()}`,
      timestamp: Date.now(),
      clientTool: "claude-code",
      requestedModel: "qwen4-max",
      actualModel: "qwen4-max",
      providerId: provId,
      promptTokens: 800_000,
      completionTokens: 200_000,
      tokensSavedByRtk: 0,
      accountId: accId,
      accountName: "QwenCloud Free Key",
      durationMs: 500,
      status: "success",
    });

    const usageResult = await getQwenCloudUsage("sk-free-tier-test", { region: "ap-southeast-1" }, accId);
    const maxBucket = usageResult.quotas?.["model:qwen3.8-max"];
    const qwen4Bucket = usageResult.quotas?.["model:qwen4-max"];
    assert.ok(maxBucket, "qwen3.8-max local free bucket must exist");
    assert.match(maxBucket.displayName || "", /tokens/i);
    assert.equal(maxBucket.used, 200_000);
    assert.equal(maxBucket.total, 1_000_000);
    assert.equal(maxBucket.remaining, 800_000);
    assert.equal(maxBucket.remainingPercentage, 80);

    assert.ok(qwen4Bucket, "qwen4-max local free bucket must exist");
    assert.equal(qwen4Bucket.used, 1_000_000);
    assert.equal(qwen4Bucket.remaining, 0);
    assert.equal(qwen4Bucket.remainingPercentage, 0);

    // 3. Valid cookie with no active subscription falls back to local free-token tracking
    const noSubFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/tool/user/info.json")) {
        return new Response(JSON.stringify({ data: { secToken: "sec_valid" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { Data: {} } }), { status: 200 });
    };
    const fallbackResult = await getQwenCloudUsage(
      "sk-free-tier-test",
      { qwenCookie: "login_aliyunid=user" },
      accId,
      { fetchFn: noSubFetch }
    );
    assert.ok(fallbackResult.quotas?.["model:qwen3.8-max"]);
    assert.equal(fallbackResult.quotas["model:qwen3.8-max"].used, 200_000);
  } finally {
    db.run("DELETE FROM request_logs WHERE account_id = ?", accId);
    db.run("DELETE FROM daily_usage_stats WHERE account_id = ?", accId);
    ProviderRepository.deleteAccount(accId);
  }
});

test("QwenCloud - Rate Limit & Quota Exhaustion Error Detection", () => {
  const provider = new QwenCloudProvider();
  assert.equal(provider.isRateLimitOrQuotaError(429, "Too Many Requests"), true);
  assert.equal(provider.isRateLimitOrQuotaError(402, "Payment Required"), true);
  assert.equal(
    provider.isRateLimitOrQuotaError(
      403,
      '{"code":"AllocationQuota.FreeTierOnly","message":"The free tier of the model has been exhausted."}'
    ),
    true
  );
  assert.equal(
    provider.isRateLimitOrQuotaError(400, '{"code":"FreeTierOnly","message":"Disabled"}'),
    true
  );
  assert.equal(
    provider.isRateLimitOrQuotaError(429, '{"code":"Throttling.RateQuota"}'),
    true
  );
  assert.equal(
    provider.isRateLimitOrQuotaError(400, '{"error":{"message":"Invalid parameter max_tokens"}}'),
    false
  );
});

test("QwenCloud - Cookie Masking, Export Sanitization, and Masked Update Preservation", async () => {
  assert.equal(isSensitiveKey("qwenCookie"), true);
  assert.equal(isSensitiveKey("cookie"), true);

  const masked = maskSensitivePsd({
    region: "token-plan",
    qwenCookie: "login_aliyunid=secret; sec_token=xyz",
  });
  assert.equal(masked?.region, "token-plan");
  assert.equal(masked?.qwenCookie, "••••••••");

  const exported = sanitizePsdForExport({
    region: "token-plan",
    qwenCookie: "login_aliyunid=secret; sec_token=xyz",
  });
  assert.equal(exported?.region, "token-plan");
  assert.equal(exported?.qwenCookie, undefined);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as any).port;
  const accId = `acc_qc_sec_${Date.now()}`;

  try {
    ProviderRepository.ensureProviderExists("qwencloud");
    ProviderRepository.addAccount({
      id: accId,
      providerId: "qwencloud",
      name: "Cookie Account",
      rawApiKey: "sk-sp-secret",
      providerSpecificData: {
        region: "token-plan",
        qwenCookie: "sec_token=original_secret_cookie",
      },
    });

    // 1. GET /api/providers/qwencloud masks qwenCookie
    const provRes = await fetch(`http://127.0.0.1:${port}/api/providers/qwencloud`);
    assert.equal(provRes.status, 200);
    const provJson: any = await provRes.json();
    const accView = provJson.accounts.find((a: any) => a.id === accId);
    assert.equal(accView.providerSpecificData.qwenCookie, "••••••••");

    // 2. PUT update with masked placeholder preserves original secret cookie in DB
    const putRes = await fetch(`http://127.0.0.1:${port}/api/providers/qwencloud/accounts/${accId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Cookie Account Updated",
        isActive: true,
        providerSpecificData: {
          region: "token-plan-cn",
          qwenCookie: "••••••••",
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const storedAfterPreserve = ProviderRepository.getAccountById(accId);
    assert.equal(storedAfterPreserve?.providerSpecificData?.region, "token-plan-cn");
    assert.equal(
      storedAfterPreserve?.providerSpecificData?.qwenCookie,
      "sec_token=original_secret_cookie",
      "Masked placeholder must preserve original decrypted cookie"
    );

    // 3. PUT update with null removes qwenCookie cleanly
    const clearRes = await fetch(`http://127.0.0.1:${port}/api/providers/qwencloud/accounts/${accId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Cookie Account Updated",
        isActive: true,
        providerSpecificData: {
          region: "token-plan-cn",
          qwenCookie: null,
        },
      }),
    });
    assert.equal(clearRes.status, 200);
    const storedAfterClear = ProviderRepository.getAccountById(accId);
    assert.equal(storedAfterClear?.providerSpecificData?.qwenCookie, undefined);
  } finally {
    ProviderRepository.deleteAccount(accId);
    server.close();
  }
});
