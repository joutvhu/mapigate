import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { metadata as xiaomiTokenplanMetadata } from "../src/providers/catalog/xiaomi-tokenplan/metadata.js";
import { getMimoUsage } from "../src/providers/runtime/mimo/quota.js";
import {
  buildMimoPlatformSignHeaders,
  clearMimoPlatformSignCache,
  extractMimoPlatformCookie,
  MIMO_PLATFORM_DETAIL_URL,
  MIMO_PLATFORM_SIGN_KEY_URL,
  MIMO_PLATFORM_USAGE_URL,
} from "../src/providers/runtime/mimo/tokenPlanPlatform.js";
import {
  formatTokenPlanItemLabel,
  parseMimoPlatformTokenPlanResponse,
} from "../src/providers/runtime/mimo/tokenPlanParser.js";
import { maskSensitivePsd } from "../src/shared/utils/security.js";

test("xiaomi-tokenplan metadata declares optionalCookie with sensitive mimoCookie field", () => {
  assert.equal(xiaomiTokenplanMetadata.optionalCookie?.field, "mimoCookie");
  assert.ok(xiaomiTokenplanMetadata.optionalCookie?.label);
  const masked = maskSensitivePsd({ region: "sgp", mimoCookie: "userId=123; mimo-mi-st_serviceToken=abc" });
  assert.equal(masked?.region, "sgp");
  assert.equal(masked?.mimoCookie, "••••••••");
});

test("extractMimoPlatformCookie cleans prefixes, quotes, newlines and ignores mask", () => {
  assert.equal(extractMimoPlatformCookie(undefined), "");
  assert.equal(extractMimoPlatformCookie({ mimoCookie: "••••••••" }), "");
  assert.equal(
    extractMimoPlatformCookie({
      mimoCookie: "Cookie: 'userId=42;\nmimo-mi-st_serviceToken=tok'",
    }),
    "userId=42; mimo-mi-st_serviceToken=tok"
  );
  assert.equal(
    extractMimoPlatformCookie({ cookie: "userId=99; mimo-mi-st_ph=xyz" }),
    "userId=99; mimo-mi-st_ph=xyz"
  );
});

test("buildMimoPlatformSignHeaders strips /platform prefix, sorts query, and signs HMAC-SHA256", () => {
  const signKey = "test-secret-key-123";
  const epoch = 1797206400;
  const nowMs = 1797232574_000;

  const headers = buildMimoPlatformSignHeaders(
    "GET",
    "https://mimo.mi.com/platform/api/v1/tokenPlan/usage?b=2&a=1",
    "",
    { signKey, epoch, clockOffsetMs: 0 },
    nowMs
  );

  const expectedCanonical = "GET\n/api/v1/tokenPlan/usage\na=1&b=2\n\n1797232574";
  const expectedSign = crypto.createHmac("sha256", signKey).update(expectedCanonical, "utf8").digest("hex");

  assert.equal(headers["X-Sign"], expectedSign);
  assert.equal(headers["X-Timestamp"], "1797232574");
  assert.equal(headers["X-Key-Epoch"], "1797206400");
});

test("parseMimoPlatformTokenPlanResponse maps usage items, hides zero-limit compensation, and converts percent", () => {
  assert.equal(formatTokenPlanItemLabel("compensation_total_token"), "Compensation Tokens");
  assert.equal(formatTokenPlanItemLabel("monthly_token"), "Monthly Tokens");
  assert.equal(formatTokenPlanItemLabel("total_token"), "Plan Tokens");

  const parsed = parseMimoPlatformTokenPlanResponse(
    {
      usage: {
        items: [
          { name: "total_token", used: 25_000_000, limit: 100_000_000, percent: 0.25 },
          { name: "compensation_total_token", used: 0, limit: 0, percent: 0 },
        ],
      },
    },
    {
      planCode: "pro",
      planName: "Pro",
      currentPeriodEnd: "2026-06-01T00:00:00Z",
      expired: false,
    }
  );

  assert.equal(parsed.plan, "Pro Monthly Plan");
  assert.ok(parsed.quotas?.token_plan_total_token);
  assert.equal(parsed.quotas?.token_plan_compensation_total_token, undefined);
  assert.equal(parsed.quotas?.token_plan_total_token.displayName, "Plan Tokens");
  assert.equal(parsed.quotas?.token_plan_total_token.used, 25_000_000);
  assert.equal(parsed.quotas?.token_plan_total_token.total, 100_000_000);
  assert.equal(parsed.quotas?.token_plan_total_token.remainingPercentage, 75);
  assert.equal(parsed.quotas?.token_plan_total_token.resetAt, Date.parse("2026-06-01T00:00:00Z"));
});

test("getMimoUsage uses mimoCookie to fetch sign-key and signed tokenPlan usage & detail", async () => {
  clearMimoPlatformSignCache();
  const seenCalls: Array<{ url: string; headers: Record<string, string> }> = [];

  const mockFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    seenCalls.push({ url, headers });

    if (url === MIMO_PLATFORM_SIGN_KEY_URL) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            signKey: "unit-test-sign-key",
            epoch: 1797206400,
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (url === MIMO_PLATFORM_USAGE_URL) {
      assert.ok(headers["X-Sign"] && headers["X-Sign"].length === 64);
      assert.equal(headers["X-Key-Epoch"], "1797206400");
      assert.ok(headers["X-Timestamp"]);
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            usage: {
              items: [
                { name: "monthly_total_token", used: 10_000_000, limit: 50_000_000, percent: 0.2 },
                { name: "compensation_total_token", used: 1_000_000, limit: 5_000_000, percent: 0.2 },
              ],
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    if (url === MIMO_PLATFORM_DETAIL_URL) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            planCode: "standard",
            currentPeriodEnd: "2026-05-01T00:00:00Z",
            expired: false,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const result = await getMimoUsage(
    "tp-test-key",
    "xiaomi-tokenplan",
    { region: "sgp", mimoCookie: "userId=1; mimo-mi-st_serviceToken=abc" },
    "acc-1",
    { fetchFn: mockFetch }
  );

  assert.equal(result.plan, "Standard Monthly Plan");
  assert.equal(result.error, undefined);
  assert.equal(result.quotas?.token_plan_monthly_total_token.displayName, "Monthly Tokens");
  assert.equal(result.quotas?.token_plan_monthly_total_token.remainingPercentage, 80);
  assert.equal(result.quotas?.token_plan_compensation_total_token.displayName, "Compensation Tokens");
  assert.equal(result.quotas?.token_plan_compensation_total_token.total, 5_000_000);
  assert.equal(seenCalls.length, 3);
});

test("getMimoUsage retries once when upstream returns SIGN_KEY_MISSING and surfaces 401 expiry", async () => {
  clearMimoPlatformSignCache();
  let signKeyCalls = 0;
  let usageCalls = 0;

  const retryFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url === MIMO_PLATFORM_SIGN_KEY_URL) {
      signKeyCalls++;
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            signKey: `key-v${signKeyCalls}`,
            epoch: 1797206400 + signKeyCalls,
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url === MIMO_PLATFORM_USAGE_URL) {
      usageCalls++;
      if (usageCalls === 1) {
        return new Response(JSON.stringify({ code: "SIGN_KEY_MISSING", message: "missing" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: { usage: { items: [{ name: "total_token", used: 0, limit: 1000, percent: 0 }] } },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url === MIMO_PLATFORM_DETAIL_URL) {
      return new Response(JSON.stringify({ code: 0, data: { planCode: "lite" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const okRes = await getMimoUsage(
    "tp-test",
    "xiaomi-tokenplan",
    { mimoCookie: "userId=2; mimo-mi-st_serviceToken=retry-tok" },
    "acc-retry",
    { fetchFn: retryFetch }
  );
  assert.equal(signKeyCalls, 2);
  assert.equal(usageCalls, 2);
  assert.equal(okRes.plan, "Lite Monthly Plan");
  assert.equal(okRes.quotas?.token_plan_total_token.remainingPercentage, 100);

  clearMimoPlatformSignCache();
  const expiredFetch = (async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch;
  const expiredRes = await getMimoUsage(
    "tp-test",
    "xiaomi-tokenplan",
    { mimoCookie: "userId=3; mimo-mi-st_serviceToken=expired" },
    "acc-exp",
    { fetchFn: expiredFetch }
  );
  assert.match(expiredRes.error || "", /cookie expired/i);
  assert.deepEqual(expiredRes.quotas, {});
});
