process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import { ProviderRegistry } from "../src/providers/core/registry.js";
import { fetchRawQuotaForProvider } from "../src/core/usage/handlers/index.js";
import { decodeGrokCreditsFrame, getGrokUsage } from "../src/providers/runtime/grok/quota.js";

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function buildGrpcCreditsFrame(ratio: number, resetEpochSec: number): Buffer {
  const floatBuf = Buffer.alloc(4);
  floatBuf.writeFloatLE(ratio, 0);

  // google.protobuf.Timestamp { int64 seconds = 1; }
  const tsPayload = Buffer.concat([Buffer.from([0x08]), encodeVarint(resetEpochSec)]);
  const field5 = Buffer.concat([Buffer.from([0x2a]), encodeVarint(tsPayload.length), tsPayload]);
  const field1 = Buffer.concat([Buffer.from([0x0d]), floatBuf]);
  const sub = Buffer.concat([field1, field5]);
  const outer = Buffer.concat([Buffer.from([0x0a]), encodeVarint(sub.length), sub]);

  const header = Buffer.alloc(5);
  header[0] = 0x00;
  header.writeUInt32BE(outer.length, 1);

  const trailer = Buffer.from([0x80, 0x00, 0x00, 0x00, 0x00]);
  return Buffer.concat([header, outer, trailer]);
}

test("Grok & SuperGrok providers both support quota", () => {
  const grok = ProviderRegistry.get("grok");
  const grokCli = ProviderRegistry.get("grok-cli");

  assert.equal(grok.supportsQuota(), true);
  assert.equal(grokCli.supportsQuota(), true);
});

test("decodeGrokCreditsFrame decodes float ratio and multi-byte varint timestamp", () => {
  const targetResetSec = 1797638400; // 2026-12-19T00:00:00.000Z
  const frame = buildGrpcCreditsFrame(0.01, targetResetSec);
  const decoded = decodeGrokCreditsFrame(frame);

  assert.ok(decoded);
  assert.equal(decoded.percentUsed, 1);
  assert.equal(decoded.resetAt, new Date(targetResetSec * 1000).toISOString());
});

test("getGrokUsage falls back to gRPC credits when /v1/billing returns 404", async () => {
  const targetResetSec = 1797638400;
  const frame = buildGrpcCreditsFrame(0.01, targetResetSec);

  const mockFetch = async (input: any, init?: any) => {
    const url = String(input);
    if (url.includes("/v1/user")) {
      return new Response(JSON.stringify({ subscriptionTier: "supergrok" }), { status: 200 });
    }
    if (url.includes("/v1/billing")) {
      return new Response("Not Found", { status: 404 });
    }
    if (url.includes("GetGrokCreditsConfig")) {
      assert.equal(init?.headers?.["Authorization"], "Bearer eyJ.test.jwt");
      return new Response(frame, { status: 200 });
    }
    return new Response("", { status: 404 });
  };

  const result = await getGrokUsage("eyJ.test.jwt", { authMethod: "device_code" }, { fetchFn: mockFetch as any });
  assert.equal(result.plan, "Supergrok");
  assert.ok(result.quotas?.weekly_supergrok);
  assert.equal(result.quotas.weekly_supergrok.used, 1);
  assert.equal(result.quotas.weekly_supergrok.remainingPercentage, 99);
  assert.equal(result.quotas.weekly_supergrok.resetAt, targetResetSec * 1000);
});

test("getGrokUsage does not mark zero onDemandCap as 0% depleted", async () => {
  const mockFetch = async (input: any) => {
    const url = String(input);
    if (url.includes("/v1/user")) {
      return new Response(JSON.stringify({ subscriptionTier: "grok_build" }), { status: 200 });
    }
    if (url.includes("/v1/billing")) {
      return new Response(
        JSON.stringify({
          config: {
            creditUsagePercent: 1,
            onDemandCap: 0,
            onDemandUsed: 0,
            prepaidBalance: 0,
            billingPeriodEnd: "2026-12-19T00:00:00Z",
          },
        }),
        { status: 200 }
      );
    }
    return new Response("", { status: 404 });
  };

  const result = await getGrokUsage("eyJ.test.jwt", { authMethod: "device_code" }, { fetchFn: mockFetch as any });
  assert.equal(result.quotas?.on_demand, undefined);
  assert.equal(result.quotas?.weekly_supergrok?.used, 1);
  assert.equal(result.quotas?.weekly_supergrok?.remainingPercentage, 99);
});

test("getGrokUsage supports grok.com cookie sessions via gRPC-web", async () => {
  const targetResetSec = 1797638400;
  const frame = buildGrpcCreditsFrame(0.25, targetResetSec);
  let capturedCookie = "";

  const mockFetch = async (_input: any, init?: any) => {
    capturedCookie = init?.headers?.Cookie || "";
    return new Response(frame, { status: 200 });
  };

  const result = await getGrokUsage("sso=abc123;", { authType: "cookie" }, { fetchFn: mockFetch as any });
  assert.equal(capturedCookie, "sso=abc123;");
  assert.equal(result.quotas?.weekly_supergrok?.used, 25);
  assert.equal(result.quotas?.weekly_supergrok?.remainingPercentage, 75);
});

test("getGrokUsage returns clear message for api.x.ai developer API key", async () => {
  let called = false;
  const mockFetch = async () => {
    called = true;
    return new Response("", { status: 401 });
  };

  const result = await getGrokUsage("xai-test-key-123", {}, { fetchFn: mockFetch as any });
  assert.equal(called, false);
  assert.equal(result.plan, "API Key");
  assert.ok(result.message?.includes("OAuth"));
});

test("fetchRawQuotaForProvider routes grok-cli through GrokSubscriptionProvider.fetchQuota", async () => {
  const result = await fetchRawQuotaForProvider({
    providerId: "grok-cli",
    account: {
      id: "acc_test",
      providerId: "grok-cli",
      name: "Test Grok CLI",
      rawApiKey: "",
      isActive: true,
    } as any,
  });

  assert.equal(result.message, "Grok access token not available.");
});
