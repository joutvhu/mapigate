import test from "node:test";
import assert from "node:assert/strict";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";
import { getXiaomiTokenPlanUsage } from "../src/providers/runtime/xiaomi-tokenplan/quota.js";


const API_KEY = "tp-test-secret";
const SGP_URL = "https://token-plan-sgp.xiaomimimo.com/v1/platform/token_plan";
const COOKIE = "userId=1; mimo-mi-st_serviceToken=test-cookie";

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function planResponse(quota: Record<string, unknown> = {
  total_credits: 1_000_000,
  used_credits: 250_000,
  remaining_credits: 750_000,
}) {
  return {
    object: "token_plan",
    plan_code: "pro",
    period: { start_at: "2026-08-01 00:00:00", end_at: "2026-09-01 12:34:56" },
    quota,
  };
}

test("Token Plan uses the regional official API key endpoint and interprets credits and UTC period end", async () => {
  const fetchFn: typeof fetch = async (input, init) => {
    assert.equal(String(input), SGP_URL);
    assert.deepEqual(init?.headers, { Authorization: `Bearer ${API_KEY}`, Accept: "application/json" });
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    return jsonResponse(planResponse());
  };
  const result = await getXiaomiTokenPlanUsage(API_KEY, { region: "sgp" }, { fetchFn });

  assert.equal(result.error, undefined);
  assert.equal(result.plan, "Pro Monthly Plan");
  assert.deepEqual(result.quotas?.plan_credits, {
    displayName: "Plan Credits",
    used: 250_000,
    total: 1_000_000,
    remaining: 750_000,
    remainingPercentage: 75,
    resetAt: Date.parse("2026-09-01T12:34:56Z"),
    unlimited: false,
    recurring: true,
  });
});

test("Token Plan uses only the configured trusted regional API host", async () => {
  for (const region of ["cn", "sgp", "ams"]) {
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      calls.push(String(input));
      return jsonResponse(planResponse());
    };
    const result = await getXiaomiTokenPlanUsage(API_KEY, { region }, { fetchFn });
    assert.equal(result.error, undefined);
    assert.deepEqual(calls, [`https://token-plan-${region}.xiaomimimo.com/v1/platform/token_plan`]);
  }

  let called = false;
  const fetchFn: typeof fetch = async () => { called = true; throw new Error("unexpected fetch"); };
  for (const region of ["sgp.attacker.example", "constructor", "unknown"]) {
    const result = await getXiaomiTokenPlanUsage(API_KEY, { region }, { fetchFn });
    assert.match(result.error ?? "", /region/i);
    assert.deepEqual(result.quotas, {});
  }
  assert.equal(called, false);
});

test("retired Token Plan cookies are removed on read, insert, and unrelated updates", () => {
  const id = `tokenplan-cookie-${Date.now()}`;
  ProviderRepository.addAccount({
    id,
    providerId: "xiaomi-tokenplan",
    name: "Token Plan",
    rawApiKey: "tp-test",
    providerSpecificData: { region: "sgp", mimoCookie: "secret-cookie", tag: "primary" },
  });
  try {
    assert.deepEqual(ProviderRepository.getAccountById(id)?.providerSpecificData, { region: "sgp", tag: "primary" });
    ProviderRepository.updateAccount(id, { name: "Renamed Token Plan" });
    assert.equal(ProviderRepository.getAccountById(id)?.name, "Renamed Token Plan");
    assert.deepEqual(ProviderRepository.getAccountById(id)?.providerSpecificData, { region: "sgp", tag: "primary" });
  } finally {
    ProviderRepository.deleteAccount(id);
  }
});

test("stored console cookies are ignored and never sent", async () => {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    calls.push(String(input));
    assert.equal((init?.headers as Record<string, string>).Cookie, undefined);
    return jsonResponse(planResponse());
  };
  const result = await getXiaomiTokenPlanUsage(API_KEY, { region: "sgp", mimoCookie: COOKIE }, { fetchFn });
  assert.deepEqual(calls, [SGP_URL]);
  assert.equal(result.quotas?.plan_credits.remainingPercentage, 75);
  assert.equal(result.quotas?.token_plan_weekly_token, undefined);
});

test("official API errors are surfaced without leaking credentials", async () => {
  for (const status of [401, 403, 404, 429, 500]) {
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      calls.push(String(input));
      return jsonResponse({ error: { message: `invalid ${API_KEY} ${COOKIE}` } }, status);
    };
    const result = await getXiaomiTokenPlanUsage(API_KEY, { region: "sgp" }, { fetchFn });
    assert.deepEqual(calls, [SGP_URL]);
    assert.deepEqual(result.quotas, {});
    assert.match(result.error ?? "", new RegExp(String(status)));
    assert.ok(!JSON.stringify(result).includes(API_KEY));
    assert.ok(!JSON.stringify(result).includes(COOKIE));
  }

  const networkError: typeof fetch = async () => { throw new Error(`leak ${API_KEY}`); };
  const result = await getXiaomiTokenPlanUsage(API_KEY, {}, { fetchFn: networkError });
  assert.match(result.error ?? "", /failed|network/i);
  assert.ok(!JSON.stringify(result).includes(API_KEY));
});

test("invalid official credit payloads never become fabricated quota", async () => {
  const invalidQuotas = [
    {},
    { total_credits: 100, used_credits: 10 },
    { total_credits: 100, used_credits: 10, remaining_credits: 100 },
    { total_credits: 100, used_credits: -1, remaining_credits: 100 },
    { total_credits: 100, used_credits: 0.5, remaining_credits: 99.5 },
    { total_credits: "100", used_credits: 0, remaining_credits: 100 },
    { total_credits: Number.MAX_SAFE_INTEGER + 1, used_credits: 0, remaining_credits: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const quota of invalidQuotas) {
    const fetchFn: typeof fetch = async () => jsonResponse(planResponse(quota));
    const result = await getXiaomiTokenPlanUsage(API_KEY, {}, { fetchFn });
    assert.deepEqual(result.quotas, {});
    assert.match(result.error ?? "", /invalid|malformed/i);
  }
});

test("exhausted or overdrawn official quota remains exhausted with an optional reset", async () => {
  for (const quota of [
    { total_credits: 0, used_credits: 0, remaining_credits: 0 },
    { total_credits: 100, used_credits: 120, remaining_credits: 0 },
  ]) {
    const fetchFn: typeof fetch = async () => jsonResponse({ ...planResponse(quota), period: {} });
    const result = await getXiaomiTokenPlanUsage(API_KEY, {}, { fetchFn });
    assert.equal(result.error, undefined);
    assert.equal(result.quotas?.plan_credits.remainingPercentage, 0);
    assert.equal(result.quotas?.plan_credits.resetAt, null);
  }
});
