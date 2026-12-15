process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import {
  SmartQuotaSelector,
  URGENT_BURN_PRESSURE_THRESHOLD,
  WAKE_UP_COOLDOWN_MS,
} from "../src/core/router/smartQuotaSelector.js";
import { findAntigravityModelBucket } from "../src/providers/runtime/antigravity/quotaRouting.js";
import { getBucketRemaining } from "../src/core/router/quotaEvaluation.js";
import { QuotaService } from "../src/core/usage/quotaService.js";
import { extractSessionId, tryFailover } from "../src/server/proxy/executorHelpers.js";
import { LoadBalancer } from "../src/core/router/loadBalancer.js";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";
import { AccountModelRepository } from "../src/storage/repositories/accountModelRepo.js";
import { cooldownManager, modelLockoutManager } from "../src/core/resilience/index.js";
import type { ProviderAccount } from "../src/shared/types/index.js";

function makeAccount(
  id: string,
  providerId: string,
  quotas: any[],
  opts?: { sortOrder?: number; rateLimitHits?: number }
): ProviderAccount & { rawApiKey: string } {
  return {
    id,
    providerId,
    name: id,
    apiKeyEncrypted: "",
    rawApiKey: `key_${id}`,
    isActive: true,
    rateLimitHits: opts?.rateLimitHits ?? 0,
    sortOrder: opts?.sortOrder ?? 0,
    cachedQuotas: quotas.length > 0 ? JSON.stringify({ accountId: id, providerId, quotas }) : undefined,
  };
}

test("SmartQuota - Tier 1 prioritizes high waste-risk burn pressure over merely soonest reset", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  // Account A: 5% left with 3h left (out of 5h) -> burnPressure = 0.05 * (5/3) = 0.083 (low waste risk)
  const accA = makeAccount(
    "acc_low_waste",
    "claude",
    [
      { label: "Session (5h)", remainingPercentage: 5, resetAt: now + 3 * 3600 * 1000 },
      { label: "Weekly (7d)", remainingPercentage: 5, resetAt: now + 3 * 86400 * 1000 },
    ],
    { sortOrder: 0 }
  );

  // Account B: 80% left with 2h left (out of 5h) -> burnPressure = 0.80 * (5/2) = 2.0 (HIGH waste risk!)
  const accB = makeAccount(
    "acc_high_waste",
    "claude",
    [
      { label: "Session (5h)", remainingPercentage: 80, resetAt: now + 2 * 3600 * 1000 },
      { label: "Weekly (7d)", remainingPercentage: 70, resetAt: now + 4 * 86400 * 1000 },
    ],
    { sortOrder: 1 }
  );

  const profA = SmartQuotaSelector.inspectAccountQuota(accA, "claude", undefined, now);
  const profB = SmartQuotaSelector.inspectAccountQuota(accB, "claude", undefined, now);

  assert.ok(profA.burnPressure < URGENT_BURN_PRESSURE_THRESHOLD);
  assert.ok(profB.burnPressure >= URGENT_BURN_PRESSURE_THRESHOLD);

  const picked = SmartQuotaSelector.pickSmartQuotaAccount("claude", [accA, accB], undefined, undefined, now);
  assert.equal(picked?.id, "acc_high_waste", "Must prioritize account with high burn pressure (waste risk)");
});

test("SmartQuota - Tier 2 wakes sleeping 100% rolling-clock account when active accounts are non-urgent", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  // Account A: active, comfortable pace (60% left with 5d remaining -> burnPressure = 0.6 * 168 / 120 = 0.84)
  const accActive = makeAccount(
    "acc_active",
    "claude",
    [
      { label: "Session (5h)", remainingPercentage: 80, resetAt: now + 4 * 3600 * 1000 },
      { label: "Weekly (7d)", remainingPercentage: 60, resetAt: now + 5 * 86400 * 1000 },
    ],
    { sortOrder: 0 }
  );

  // Account B: 100% sleeping (resetAt: null, clock has not started)
  const accSleeping = makeAccount(
    "acc_sleeping",
    "claude",
    [
      { label: "Session (5h)", remainingPercentage: 100, resetAt: null },
      { label: "Weekly (7d)", remainingPercentage: 100, resetAt: null },
    ],
    { sortOrder: 1 }
  );

  const profSleep = SmartQuotaSelector.inspectAccountQuota(accSleeping, "claude", undefined, now);
  assert.equal(profSleep.isFullySleeping, true);

  const picked = SmartQuotaSelector.pickSmartQuotaAccount(
    "claude",
    [accActive, accSleeping],
    undefined,
    undefined,
    now
  );
  assert.equal(
    picked?.id,
    "acc_sleeping",
    "Must wake sleeping 100% account so its rolling clock starts ticking"
  );
});

test("SmartQuota - Anti-burst wake-up cooldown prevents firing multiple 100% accounts simultaneously", () => {
  SmartQuotaSelector.clear();
  const t0 = 1740000000000;
  const providerId = "claude";

  const acc1 = makeAccount(
    "acc_sleep_1",
    providerId,
    [
      { label: "Session (5h)", remainingPercentage: 100, resetAt: null },
      { label: "Weekly (7d)", remainingPercentage: 100, resetAt: null },
    ],
    { sortOrder: 0 }
  );
  const acc2 = makeAccount(
    "acc_sleep_2",
    providerId,
    [
      { label: "Session (5h)", remainingPercentage: 100, resetAt: null },
      { label: "Weekly (7d)", remainingPercentage: 100, resetAt: null },
    ],
    { sortOrder: 1 }
  );
  const acc3 = makeAccount(
    "acc_sleep_3",
    providerId,
    [
      { label: "Session (5h)", remainingPercentage: 100, resetAt: null },
      { label: "Weekly (7d)", remainingPercentage: 100, resetAt: null },
    ],
    { sortOrder: 2 }
  );

  const pool = [acc1, acc2, acc3];

  // t0: First session wakes acc1
  const pick1 = SmartQuotaSelector.pickSmartQuotaAccount(providerId, pool, undefined, undefined, t0);
  assert.equal(pick1?.id, "acc_sleep_1");

  // t0 + 5s (parallel subagent burst within 2-minute cooldown):
  // acc1 is locally woken (Tier 3), acc2 & acc3 stay sleeping behind wake-up cooldown -> reuses acc1!
  const pick2 = SmartQuotaSelector.pickSmartQuotaAccount(providerId, pool, undefined, undefined, t0 + 5000);
  assert.equal(
    pick2?.id,
    "acc_sleep_1",
    "Within wake-up cooldown, parallel session must reuse locally woken account instead of bursting acc2"
  );

  // After WAKE_UP_COOLDOWN_MS elapses: next new session wakes acc2!
  const pick3 = SmartQuotaSelector.pickSmartQuotaAccount(
    providerId,
    pool,
    undefined,
    undefined,
    t0 + WAKE_UP_COOLDOWN_MS + 1000
  );
  assert.equal(pick3?.id, "acc_sleep_2", "After wake-up cooldown expires, next session wakes acc2");
});

test("SmartQuota - Fixed-calendar reset (GitHub Copilot) is not treated as sleeping and ignores unlimited buckets", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  // Copilot Acc 1: 100% Premium Interactions, resets in 25 days (fixed calendar reset, NOT sleeping!)
  const copilot1 = makeAccount(
    "acc_gh_1",
    "github",
    [
      { label: "Chat Messages", remainingPercentage: 100, resetAt: now + 25 * 86400 * 1000, unlimited: true },
      { label: "Code Completions", remainingPercentage: 100, resetAt: now + 25 * 86400 * 1000, unlimited: true },
      { label: "Premium Interactions", remainingPercentage: 100, resetAt: now + 25 * 86400 * 1000, unlimited: false },
    ],
    { sortOrder: 0 }
  );

  // Copilot Acc 2: 60% Premium Interactions, resets in 3 days -> burnPressure = 0.6 * (720 / 72) = 6.0 (Tier 1!)
  const copilot2 = makeAccount(
    "acc_gh_2",
    "github",
    [
      { label: "Chat Messages", remainingPercentage: 100, resetAt: now + 3 * 86400 * 1000, unlimited: true },
      { label: "Premium Interactions", remainingPercentage: 60, resetAt: now + 3 * 86400 * 1000, unlimited: false },
    ],
    { sortOrder: 1 }
  );

  const prof1 = SmartQuotaSelector.inspectAccountQuota(copilot1, "github", undefined, now);
  const prof2 = SmartQuotaSelector.inspectAccountQuota(copilot2, "github", undefined, now);

  assert.equal(prof1.isFullySleeping, false, "Fixed resetAt != null must not be marked sleeping");
  assert.ok(prof2.burnPressure >= URGENT_BURN_PRESSURE_THRESHOLD);

  const picked = SmartQuotaSelector.pickSmartQuotaAccount("github", [copilot1, copilot2], undefined, undefined, now);
  assert.equal(picked?.id, "acc_gh_2");
});

test("SmartQuota - Antigravity drains leftover 5h when Weekly is 0% and excludes exhausted 5h", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  // Exhausted 5h (even with 80% weekly)
  const accExh = makeAccount(
    "acc_ag_exh",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 1000, total: 1000, remainingPercentage: 0, resetAt: now + 1800 * 1000 },
      { label: "Gemini (Weekly)", used: 600, total: 3000, remainingPercentage: 80, resetAt: now + 3 * 86400 * 1000 },
    ],
    { sortOrder: 0 }
  );

  // Leftover 5h (40% remaining, resets in 45m) with Weekly 0% -> urgent to drain before 5h expires!
  const accLeftover = makeAccount(
    "acc_ag_leftover",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 600, total: 1000, remainingPercentage: 40, resetAt: now + 45 * 60 * 1000 },
      { label: "Gemini (Weekly)", used: 3000, total: 3000, remainingPercentage: 0, resetAt: now + 4 * 86400 * 1000 },
    ],
    { sortOrder: 1 }
  );

  // Normal active account
  const accNormal = makeAccount(
    "acc_ag_normal",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 100, total: 1000, remainingPercentage: 90, resetAt: now + 4.5 * 3600 * 1000 },
      { label: "Gemini (Weekly)", used: 500, total: 3000, remainingPercentage: 83, resetAt: now + 6 * 86400 * 1000 },
    ],
    { sortOrder: 2 }
  );

  const picked = SmartQuotaSelector.pickSmartQuotaAccount(
    "antigravity",
    [accExh, accLeftover, accNormal],
    "gemini-2.5-pro",
    undefined,
    now
  );
  assert.equal(picked?.id, "acc_ag_leftover", "Must skip exhausted 5h and drain expiring 5h leftover");
});

test("SmartQuota - exact Antigravity model quota overrides the shared Gemini bucket", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;
  const exhaustedModel = makeAccount(
    "acc_ag_model_empty",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 0, total: 1000, remainingPercentage: 100, resetAt: now + 4 * 3600 * 1000 },
      { label: "Gemini (Weekly)", used: 0, total: 4000, remainingPercentage: 100, resetAt: now + 6 * 86400 * 1000 },
      { label: "model:gemini-4-hydrogen-tiered-xhigh", used: 1000, total: 1000, remainingPercentage: 0, resetAt: now + 3600 * 1000 },
    ]
  );
  const availableModel = makeAccount(
    "acc_ag_model_available",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 800, total: 1000, remainingPercentage: 20, resetAt: now + 3600 * 1000 },
      { label: "model:gemini-4-hydrogen-tiered-xhigh", used: 200, total: 1000, remainingPercentage: 80, resetAt: now + 3 * 3600 * 1000 },
    ],
    { sortOrder: 1 }
  );

  assert.equal(
    SmartQuotaSelector.inspectAccountQuota(exhaustedModel, "antigravity", "gemini-4-hydrogen-tiered-xhigh", now).isExhausted,
    true
  );
  const picked = SmartQuotaSelector.pickSmartQuotaAccount(
    "antigravity",
    [exhaustedModel, availableModel],
    "gemini-4-hydrogen-tiered-xhigh",
    undefined,
    now
  );
  assert.equal(picked?.id, "acc_ag_model_available");
});

test("SmartQuota - Antigravity weekly-only quota stays selectable against an exhausted 5h account", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  const weeklyOnly = makeAccount(
    "acc_ag_weekly_only",
    "antigravity",
    [
      { label: "Gemini (Weekly)", used: 1098, total: 4000, remainingPercentage: 73, resetAt: now + 6 * 86400 * 1000 },
    ],
    { sortOrder: 1 }
  );
  const exhaustedSession = makeAccount(
    "acc_ag_session_empty",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 1000, total: 1000, remainingPercentage: 0, resetAt: now + 30 * 60 * 1000 },
      { label: "Gemini (Weekly)", used: 4000, total: 4000, remainingPercentage: 0, resetAt: now + 2 * 86400 * 1000 },
    ],
    { sortOrder: 0 }
  );

  const weeklyProfile = SmartQuotaSelector.inspectAccountQuota(weeklyOnly, "antigravity", "gemini-4-hydrogen", now);
  assert.equal(weeklyProfile.isExhausted, false, "Missing 5h bucket must not exhaust remaining weekly quota");

  const picked = SmartQuotaSelector.pickSmartQuotaAccount(
    "antigravity",
    [exhaustedSession, weeklyOnly],
    "gemini-4-hydrogen",
    undefined,
    now
  );
  assert.equal(picked?.id, "acc_ag_weekly_only");
});

test("LoadBalancer - Smart Quota preserves prompt cache for 5-min TTL and re-evaluates on expiry or 429", () => {
  LoadBalancer.reset();

  const providerId = `claude_smart_${Date.now()}`;
  const t0 = Date.now();

  ProviderRepository.saveProvider({
    id: providerId,
    name: "Claude Smart Quota Test",
    baseUrl: "https://api.anthropic.com",
    format: "anthropic",
    isActive: true,
    priority: 1,
    models: ["claude-sonnet-4-5"],
    strategy: "smart-quota",
    createdAt: t0,
    updatedAt: t0,
  });

  const acc1 = `acc_sq_1_${Date.now()}`;
  const acc2 = `acc_sq_2_${Date.now()}`;

  ProviderRepository.addAccount({ id: acc1, providerId, name: "SQ 1", rawApiKey: "tok-1" });
  ProviderRepository.addAccount({ id: acc2, providerId, name: "SQ 2", rawApiKey: "tok-2" });

  // Initially acc1 is urgent (70% left, 1h left in 5h window) -> acc1 picked
  ProviderRepository.updateCachedQuota(
    acc1,
    JSON.stringify({
      accountId: acc1,
      providerId,
      quotas: [{ label: "Session (5h)", remainingPercentage: 70, resetAt: t0 + 3600 * 1000 }],
    }),
    t0
  );
  ProviderRepository.updateCachedQuota(
    acc2,
    JSON.stringify({
      accountId: acc2,
      providerId,
      quotas: [{ label: "Session (5h)", remainingPercentage: 50, resetAt: t0 + 4 * 3600 * 1000 }],
    }),
    t0
  );

  const sessionId = "sq_session_1";
  const pick1 = LoadBalancer.pickAccount(providerId, { sessionId, now: t0 });
  assert.equal(pick1?.id, acc1);

  // Now acc2 becomes super urgent (90% left, 30m left) while session 1 is active
  ProviderRepository.updateCachedQuota(
    acc2,
    JSON.stringify({
      accountId: acc2,
      providerId,
      quotas: [{ label: "Session (5h)", remainingPercentage: 90, resetAt: t0 + 30 * 60 * 1000 }],
    }),
    t0
  );

  // Same session within 5-minute prompt cache window -> MUST keep acc1!
  const pick2 = LoadBalancer.pickAccount(providerId, { sessionId, now: t0 + 2 * 60 * 1000 });
  assert.equal(pick2?.id, acc1, "Active session within 5-min cache TTL must stay on acc1");

  // Brand new session (different sessionId) immediately picks acc2 (Tier 1 highest burn pressure)!
  const pickNewSession = LoadBalancer.pickAccount(providerId, {
    sessionId: "sq_session_2",
    now: t0 + 2 * 60 * 1000,
  });
  assert.equal(pickNewSession?.id, acc2, "New session picks urgent acc2 without disrupting session 1");

  // Session 1 goes idle for > 5 minutes -> cache expired -> switches to acc2 cleanly
  const pickAfterIdle = LoadBalancer.pickAccount(providerId, {
    sessionId,
    now: t0 + 8 * 60 * 1000,
  });
  assert.equal(pickAfterIdle?.id, acc2, "After 5-min idle, session 1 re-evaluates to acc2");

  // If acc2 hits rate limit (429), failover moves session 1 back to acc1
  LoadBalancer.markRateLimited(acc2, 60_000, providerId);
  const pickFailover = LoadBalancer.pickAccount(providerId, {
    sessionId,
    excludeAccountIds: new Set([acc2]),
    now: t0 + 8 * 60 * 1000 + 1000,
  });
  assert.equal(pickFailover?.id, acc1, "On 429 failover, session switches to healthy acc1");
});

test("SmartQuota - Caps generic 5h burn pressure by weekly remaining and preserves sticky when auxiliary buckets are 0%", () => {
  LoadBalancer.reset();
  const providerId = `codex_smart_aux_${Date.now()}`;
  const t0 = Date.now();

  ProviderRepository.saveProvider({
    id: providerId,
    name: "Codex Smart Quota Aux Test",
    baseUrl: "https://chatgpt.com/backend-api",
    format: "openai",
    isActive: true,
    priority: 1,
    models: ["gpt-5.3-codex"],
    strategy: "smart-quota",
    createdAt: t0,
    updatedAt: t0,
  });

  const acc1 = `acc_codex_1_${Date.now()}`;
  const acc2 = `acc_codex_2_${Date.now()}`;
  ProviderRepository.addAccount({ id: acc1, providerId, name: "Codex 1", rawApiKey: "tok-1" });
  ProviderRepository.addAccount({ id: acc2, providerId, name: "Codex 2", rawApiKey: "tok-2" });

  // acc1: Session 90% (2h left) BUT Weekly only 5% (5d left) + auxiliary Code Review 0%
  // Must NOT be pushed to Tier 1 because Weekly caps effective 5h burn, and must NOT be marked exhausted due to Code Review 0%
  ProviderRepository.updateCachedQuota(
    acc1,
    JSON.stringify({
      accountId: acc1,
      providerId,
      quotas: [
        { label: "Session (5h)", remainingPercentage: 90, resetAt: t0 + 2 * 3600 * 1000 },
        { label: "Weekly (7d)", remainingPercentage: 5, resetAt: t0 + 5 * 86400 * 1000 },
        { label: "Code Review (Session)", remainingPercentage: 0, resetAt: t0 + 3600 * 1000 },
      ],
    }),
    t0
  );

  // acc2: Session 80% (4h left), Weekly 80% (6d left)
  ProviderRepository.updateCachedQuota(
    acc2,
    JSON.stringify({
      accountId: acc2,
      providerId,
      quotas: [
        { label: "Session (5h)", remainingPercentage: 80, resetAt: t0 + 4 * 3600 * 1000 },
        { label: "Weekly (7d)", remainingPercentage: 80, resetAt: t0 + 6 * 86400 * 1000 },
      ],
    }),
    t0
  );

  const prof1 = SmartQuotaSelector.inspectAccountQuota(
    ProviderRepository.getAccountById(acc1)!,
    providerId,
    "gpt-5.3-codex",
    t0
  );
  assert.equal(prof1.isExhausted, false, "Auxiliary Code Review 0% must not mark Codex account exhausted");
  assert.ok(
    prof1.burnPressure < URGENT_BURN_PRESSURE_THRESHOLD,
    "5h pressure must be capped by Weekly 5% instead of spiking to Tier 1"
  );

  // Start a sticky session on acc1 directly via a fresh session when acc2 is excluded, then un-exclude acc2
  const sessionId = "codex_sticky_sess";
  const pick1 = LoadBalancer.pickAccount(providerId, {
    sessionId,
    targetModel: "gpt-5.3-codex",
    excludeAccountIds: new Set([acc2]),
    now: t0,
  });
  assert.equal(pick1?.id, acc1);

  // Next turn within 5m TTL with both accounts eligible -> sticky MUST keep acc1 despite Code Review 0%
  const pick2 = LoadBalancer.pickAccount(providerId, {
    sessionId,
    targetModel: "gpt-5.3-codex",
    now: t0 + 60_000,
  });
  assert.equal(pick2?.id, acc1, "Sticky check must use filtered smart-quota exhaustion and stay on acc1");
});

test("SmartQuota - Antigravity scopes localWokenAt by model family", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  const accA = makeAccount(
    "acc_ag_fam_a",
    "antigravity",
    [
      { label: "Gemini (5h)", remainingPercentage: 100, resetAt: null },
      { label: "Gemini (Weekly)", remainingPercentage: 100, resetAt: null },
      { label: "Claude & GPT (5h)", remainingPercentage: 100, resetAt: null },
      { label: "Claude & GPT (Weekly)", remainingPercentage: 100, resetAt: null },
    ],
    { sortOrder: 0 }
  );

  // Wake Gemini family on accA
  SmartQuotaSelector.pickSmartQuotaAccount("antigravity", [accA], "gemini-2.5-pro", undefined, now);

  const geminiProf = SmartQuotaSelector.inspectAccountQuota(accA, "antigravity", "gemini-2.5-pro", now + 1000);
  const claudeProf = SmartQuotaSelector.inspectAccountQuota(accA, "antigravity", "claude-sonnet-4-5", now + 1000);

  assert.equal(geminiProf.isFullySleeping, false, "Gemini family should be locally woken");
  assert.equal(claudeProf.isFullySleeping, true, "Claude & GPT family on same account must remain sleeping");
});

test("SmartQuota - Macro cap only suppresses 5h urgency when weekly/monthly is scarce (< 25%)", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  // Ample weekly (50%, 5d left) + expiring 5h (90%, 2.5h left) -> pressure = 0.90 * (5 / 2.5) = 1.8 >= 1.5
  const accAmpleWeekly = makeAccount("acc_ample_weekly", "claude", [
    { label: "Session (5h)", remainingPercentage: 90, resetAt: now + 2.5 * 3600 * 1000 },
    { label: "Weekly (7d)", remainingPercentage: 50, resetAt: now + 5 * 86400 * 1000 },
  ]);

  // Scarce weekly (15%, 5d left) + expiring 5h (90%, 2.5h left) -> capped to 15% -> pressure = 0.15 * 2 = 0.3 < 1.5
  const accScarceWeekly = makeAccount("acc_scarce_weekly", "claude", [
    { label: "Session (5h)", remainingPercentage: 90, resetAt: now + 2.5 * 3600 * 1000 },
    { label: "Weekly (7d)", remainingPercentage: 15, resetAt: now + 5 * 86400 * 1000 },
  ]);

  const profAmple = SmartQuotaSelector.inspectAccountQuota(accAmpleWeekly, "claude", undefined, now);
  const profScarce = SmartQuotaSelector.inspectAccountQuota(accScarceWeekly, "claude", undefined, now);

  assert.ok(
    profAmple.burnPressure >= URGENT_BURN_PRESSURE_THRESHOLD,
    "With ample weekly headroom (50%), expiring 5h window must stay Tier 1 urgent"
  );
  assert.ok(
    profScarce.burnPressure < URGENT_BURN_PRESSURE_THRESHOLD,
    "With scarce weekly quota (15%), 5h pressure must be capped to conserve weekly"
  );
});

test("SmartQuota - Preserves Kiro Free Trial non-recurring credits and skips sleeping flag on non-recurring balances", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  // Kiro account with exhausted base Credits (0/50) but active Free Trial (400/500, expires in 3 days)
  const kiroTrialActive = makeAccount("acc_kiro_trial", "kiro", [
    { label: "Credits", used: 50, total: 50, remainingPercentage: 0, resetAt: now + 10 * 86400 * 1000, recurring: true },
    { label: "Credits (Free Trial)", used: 100, total: 500, remainingPercentage: 80, resetAt: now + 3 * 86400 * 1000, recurring: false },
  ]);

  // Kiro account with expired Free Trial (resetAt in the past) and exhausted base Credits
  const kiroTrialExpired = makeAccount("acc_kiro_expired", "kiro", [
    { label: "Credits", used: 50, total: 50, remainingPercentage: 0, resetAt: now + 10 * 86400 * 1000, recurring: true },
    { label: "Credits (Free Trial)", used: 100, total: 500, remainingPercentage: 80, resetAt: now - 3600 * 1000, recurring: false },
  ]);

  // DeepSeek pay-as-you-go balance (recurring: false, resetAt: null) -> must NOT look like sleeping rolling clock
  const deepseekWallet = makeAccount("acc_ds_wallet", "deepseek", [
    { label: "Balance (USD)", used: 0, total: 10, remainingPercentage: 100, resetAt: null, recurring: false },
  ]);

  const profActive = SmartQuotaSelector.inspectAccountQuota(kiroTrialActive, "kiro", undefined, now);
  const profExpired = SmartQuotaSelector.inspectAccountQuota(kiroTrialExpired, "kiro", undefined, now);
  const profDs = SmartQuotaSelector.inspectAccountQuota(deepseekWallet, "deepseek", undefined, now);

  assert.equal(profActive.isExhausted, false, "Active Free Trial must keep Kiro account available");
  assert.equal(profActive.isFullySleeping, false, "Non-recurring Free Trial is not a sleeping rolling clock");
  assert.equal(profExpired.isExhausted, true, "Expired Free Trial + 0 base Credits must mark account exhausted");
  assert.equal(profDs.isExhausted, false);
  assert.equal(profDs.isFullySleeping, false, "Wallet balance must not be treated as a sleeping rolling clock");
});

test("SmartQuota - Shares wake-up cooldown across provider aliases (antigravity / agy)", () => {
  SmartQuotaSelector.clear();
  const t0 = 1740000000000;

  const acc1 = makeAccount(
    "acc_alias_1",
    "antigravity",
    [
      { label: "Gemini (5h)", remainingPercentage: 100, resetAt: null },
      { label: "Gemini (Weekly)", remainingPercentage: 100, resetAt: null },
    ],
    { sortOrder: 0 }
  );
  const acc2 = makeAccount(
    "acc_alias_2",
    "antigravity",
    [
      { label: "Gemini (5h)", remainingPercentage: 100, resetAt: null },
      { label: "Gemini (Weekly)", remainingPercentage: 100, resetAt: null },
    ],
    { sortOrder: 1 }
  );

  const pick1 = SmartQuotaSelector.pickSmartQuotaAccount("antigravity", [acc1, acc2], "gemini-2.5-pro", undefined, t0);
  assert.equal(pick1?.id, "acc_alias_1");

  // Second call via alias "ag" or "agy" within wake-up cooldown must share the same provider cooldown
  const pick2 = SmartQuotaSelector.pickSmartQuotaAccount("ag", [acc1, acc2], "gemini-2.5-pro", undefined, t0 + 5000);
  assert.equal(pick2?.id, "acc_alias_1", "Registry alias 'ag' must respect wake-up cooldown set by 'antigravity'");

  const pick3 = SmartQuotaSelector.pickSmartQuotaAccount("agy", [acc1, acc2], "gemini-2.5-pro", undefined, t0 + 10000);
  assert.equal(pick3?.id, "acc_alias_1", "Legacy alias 'agy' must respect wake-up cooldown set by 'antigravity'");
});

test("SmartQuota - Stale elapsed 5h reset does NOT refill when Antigravity Weekly is 0%", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  // Account with stale 5h resetAt in the past, 0% cached 5h, and 0% Weekly resetting in 6 days
  const accStaleExhausted = makeAccount(
    "acc_ag_stale_exh",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 1000, total: 1000, remainingPercentage: 0, resetAt: now - 120_000 },
      { label: "Gemini (Weekly)", used: 4000, total: 4000, remainingPercentage: 0, resetAt: now + 6 * 86400 * 1000 },
    ],
    { sortOrder: 0 }
  );

  // Healthy account with 50% Weekly
  const accHealthy = makeAccount(
    "acc_ag_healthy",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 0, total: 1000, remainingPercentage: 100, resetAt: now + 4 * 3600 * 1000 },
      { label: "Gemini (Weekly)", used: 2000, total: 4000, remainingPercentage: 50, resetAt: now + 4 * 86400 * 1000 },
    ],
    { sortOrder: 1 }
  );

  const profStale = SmartQuotaSelector.inspectAccountQuota(
    accStaleExhausted,
    "antigravity",
    "gemini-4-hydrogen-xhigh",
    now
  );
  assert.equal(profStale.isExhausted, true, "Elapsed 5h reset with 0% Weekly must remain exhausted");
  assert.equal(profStale.burnPressure, 0, "Exhausted account must not carry non-zero burnPressure");

  const picked = SmartQuotaSelector.pickSmartQuotaAccount(
    "antigravity",
    [accStaleExhausted, accHealthy],
    "gemini-4-hydrogen-xhigh",
    undefined,
    now
  );
  assert.equal(picked?.id, "acc_ag_healthy");
});

test("SmartQuota - findAntigravityModelBucket matches preserved quota key even when displayName differs", () => {
  const bucket = findAntigravityModelBucket(
    [
      {
        key: "model:gemini-4-hydrogen-xhigh",
        label: "Gemini 4 Hydrogen (Extra)",
        used: 1000,
        total: 1000,
        remainingPercentage: 0,
        resetAt: Date.now() + 3600_000,
        resetInText: "1h",
        unlimited: false,
      },
    ],
    "antigravity/gemini-4-hydrogen-xhigh"
  );
  assert.ok(bucket, "Must match model bucket by preserved key");
  assert.equal(bucket?.remainingPercentage, 0);
});

test("LoadBalancer - Smart Quota skips exhausted accounts before capability filtering and isolates tags", () => {
  LoadBalancer.reset();
  const t0 = Date.now();
  const providerId = "antigravity";
  const prevProvider = ProviderRepository.getProviderById(providerId);

  ProviderRepository.saveProvider({
    id: providerId,
    name: "Google Antigravity",
    baseUrl: "https://daily-cloudcode-pa.googleapis.com",
    format: "openai",
    isActive: true,
    priority: 1,
    models: ["gemini-4-hydrogen-xhigh"],
    strategy: "smart-quota",
    createdAt: t0,
    updatedAt: t0,
  });

  const accPlusExh = `acc_plus_exh_${t0}`;
  const accPlusHealthy = `acc_plus_ok_${t0}`;
  const accFreeExh = `acc_free_exh_${t0}`;
  const accProSleep = `acc_pro_sleep_${t0}`;
  const accFreeSleep = `acc_free_sleep_${t0}`;

  try {
    ProviderRepository.addAccount({
      id: accPlusExh,
      providerId,
      name: "Plus Exhausted",
      rawApiKey: "tok-plus-exh",
      providerSpecificData: { tag: "plus" },
    });
    ProviderRepository.addAccount({
      id: accPlusHealthy,
      providerId,
      name: "Plus Healthy",
      rawApiKey: "tok-plus-ok",
      providerSpecificData: { tag: "plus" },
    });
    ProviderRepository.addAccount({
      id: accFreeExh,
      providerId,
      name: "Free Exhausted",
      rawApiKey: "tok-free-exh",
      providerSpecificData: { tag: "free" },
    });
    ProviderRepository.addAccount({
      id: accProSleep,
      providerId,
      name: "Pro Sleeping",
      rawApiKey: "tok-pro-sleep",
      providerSpecificData: { tag: "pro" },
    });

    // Plus Exhausted has auto-learned the -tiered- model name, while Plus Healthy only has scanned base name
    AccountModelRepository.setAccountModels(accPlusExh, ["gemini-4-hydrogen-tiered-xhigh"]);
    AccountModelRepository.setAccountModels(accPlusHealthy, ["gemini-4-hydrogen-xhigh"]);

    ProviderRepository.updateCachedQuota(
      accPlusExh,
      JSON.stringify({
        accountId: accPlusExh,
        providerId,
        quotas: [
          { label: "Gemini (5h)", used: 1000, total: 1000, remainingPercentage: 0, resetAt: t0 - 60_000 },
          { label: "Gemini (Weekly)", used: 4000, total: 4000, remainingPercentage: 0, resetAt: t0 + 6 * 86400_000 },
        ],
      }),
      t0
    );
    ProviderRepository.updateCachedQuota(
      accPlusHealthy,
      JSON.stringify({
        accountId: accPlusHealthy,
        providerId,
        quotas: [
          { label: "Gemini (5h)", used: 0, total: 1000, remainingPercentage: 100, resetAt: t0 + 5 * 3600_000 },
          { label: "Gemini (Weekly)", used: 1000, total: 4000, remainingPercentage: 75, resetAt: t0 + 3 * 86400_000 },
        ],
      }),
      t0
    );
    ProviderRepository.updateCachedQuota(
      accFreeExh,
      JSON.stringify({
        accountId: accFreeExh,
        providerId,
        quotas: [
          { label: "Gemini (Weekly)", used: 4000, total: 4000, remainingPercentage: 0, resetAt: t0 + 6 * 86400_000 },
        ],
      }),
      t0
    );
    ProviderRepository.updateCachedQuota(
      accProSleep,
      JSON.stringify({
        accountId: accProSleep,
        providerId,
        quotas: [
          { label: "Gemini (5h)", remainingPercentage: 100, resetAt: null },
          { label: "Gemini (Weekly)", remainingPercentage: 100, resetAt: null },
        ],
      }),
      t0
    );

    // 1. Plus tag must pick Plus Healthy despite Plus Exhausted having the exact auto-learned model string
    const pickedPlus = LoadBalancer.pickAccount(providerId, {
      targetTag: "plus",
      targetModel: "gemini-4-hydrogen-tiered-xhigh",
      sessionId: "shared_combo_session",
      now: t0,
    });
    assert.equal(pickedPlus?.id, accPlusHealthy);

    // 2. Switching to Pro tag on same sessionId must pick Pro Sleeping and NOT overwrite Plus session stickiness
    const pickedPro = LoadBalancer.pickAccount(providerId, {
      targetTag: "pro",
      targetModel: "claude-sonnet-5-5-medium",
      sessionId: "shared_combo_session",
      now: t0 + 1000,
    });
    assert.equal(pickedPro?.id, accProSleep);

    // Verify Plus stickiness still resolves to Plus Healthy
    assert.equal(
      LoadBalancer.getStickyAccountId(`${providerId}[plus]`, "shared_combo_session", t0 + 2000),
      accPlusHealthy
    );

    // 3. Free tag has only exhausted accounts -> must return undefined instead of firing 429s or leaking into plus/pro
    const pickedFree = LoadBalancer.pickAccount(providerId, {
      targetTag: "free",
      targetModel: "gemini-4-hydrogen-xhigh",
      now: t0 + 2000,
    });
    assert.equal(pickedFree, undefined, "All-exhausted tag pool must return undefined rather than picking 0% or other tags");

    // 4. Wake-up cooldown is scoped per tag: waking Pro does not block waking Free
    ProviderRepository.addAccount({
      id: accFreeSleep,
      providerId,
      name: "Free Sleeping",
      rawApiKey: "tok-free-sleep",
      providerSpecificData: { tag: "free" },
    });
    ProviderRepository.updateCachedQuota(
      accFreeSleep,
      JSON.stringify({
        accountId: accFreeSleep,
        providerId,
        quotas: [{ label: "Gemini (Weekly)", remainingPercentage: 100, resetAt: null }],
      }),
      t0
    );
    const pickedFreeSleep = LoadBalancer.pickAccount(providerId, {
      targetTag: "free",
      targetModel: "gemini-4-hydrogen-xhigh",
      now: t0 + 3000,
    });
    assert.equal(pickedFreeSleep?.id, accFreeSleep);
  } finally {
    ProviderRepository.deleteAccount(accPlusExh);
    ProviderRepository.deleteAccount(accPlusHealthy);
    ProviderRepository.deleteAccount(accFreeExh);
    ProviderRepository.deleteAccount(accProSleep);
    ProviderRepository.deleteAccount(accFreeSleep);
    if (prevProvider) {
      ProviderRepository.saveProvider(prevProvider);
    } else {
      ProviderRepository.deleteProvider(providerId);
    }
    LoadBalancer.reset();
  }
});

test("LoadBalancer - Smart Quota tries all remaining healthy accounts in tag on 429 failover instead of stopping after 2", () => {
  LoadBalancer.reset();
  const t0 = Date.now();
  const providerId = "antigravity";
  const prevProvider = ProviderRepository.getProviderById(providerId);

  ProviderRepository.saveProvider({
    id: providerId,
    name: "Google Antigravity",
    baseUrl: "https://daily-cloudcode-pa.googleapis.com",
    format: "openai",
    isActive: true,
    priority: 1,
    models: ["gemini-4-hydrogen-xhigh"],
    strategy: "smart-quota",
    createdAt: t0,
    updatedAt: t0,
  });

  const ids: string[] = [];
  try {
    // 2 exhausted plus accounts + 5 healthy plus accounts (matching user's 7 plus setup)
    for (let i = 0; i < 2; i++) {
      const id = `acc_multi_exh_${i}_${t0}`;
      ids.push(id);
      ProviderRepository.addAccount({
        id,
        providerId,
        name: `Plus Exh ${i}`,
        rawApiKey: `tok-exh-${i}`,
        providerSpecificData: { tag: "plus" },
      });
      ProviderRepository.updateCachedQuota(
        id,
        JSON.stringify({
          accountId: id,
          providerId,
          quotas: [
            { label: "Gemini (5h)", used: 1000, total: 1000, remainingPercentage: 0, resetAt: t0 - 60_000 },
            { label: "Gemini (Weekly)", used: 4000, total: 4000, remainingPercentage: 0, resetAt: t0 + 6 * 86400_000 },
          ],
        }),
        t0
      );
    }

    for (let i = 0; i < 5; i++) {
      const id = `acc_multi_ok_${i}_${t0}`;
      ids.push(id);
      ProviderRepository.addAccount({
        id,
        providerId,
        name: `Plus Healthy ${i}`,
        rawApiKey: `tok-ok-${i}`,
        providerSpecificData: { tag: "plus" },
      });
      ProviderRepository.updateCachedQuota(
        id,
        JSON.stringify({
          accountId: id,
          providerId,
          quotas: [
            { label: "Gemini (5h)", used: 100 * i, total: 1000, remainingPercentage: 100 - 10 * i, resetAt: t0 + (i + 1) * 3600_000 },
            { label: "Gemini (Weekly)", used: 500 * i, total: 4000, remainingPercentage: 100 - 12 * i, resetAt: t0 + (i + 2) * 86400_000 },
          ],
        }),
        t0
      );
    }

    const tried = new Set<string>();
    const pickedOrder: string[] = [];
    while (true) {
      const next = LoadBalancer.pickAccount(providerId, {
        targetTag: "plus",
        targetModel: "gemini-4-hydrogen-tiered-xhigh",
        excludeAccountIds: tried,
        now: t0,
      });
      if (!next) break;
      pickedOrder.push(next.id);
      tried.add(next.id);
      LoadBalancer.markRateLimited(next.id, 5000, providerId);
    }

    assert.equal(pickedOrder.length, 5, "Must try all 5 healthy plus accounts on consecutive 429 failovers");
    assert.ok(
      pickedOrder.every((id) => id.startsWith("acc_multi_ok_")),
      "Must never pick either of the 2 exhausted plus accounts"
    );
  } finally {
    for (const id of ids) ProviderRepository.deleteAccount(id);
    if (prevProvider) {
      ProviderRepository.saveProvider(prevProvider);
    } else {
      ProviderRepository.deleteProvider(providerId);
    }
    LoadBalancer.reset();
  }
});

test("LoadBalancer - failover probe must not consume a sleeping account before dispatch", () => {
  LoadBalancer.reset();
  const now = Date.now();
  const providerId = "antigravity";
  const provider = ProviderRepository.getProviderById(providerId);
  ProviderRepository.ensureProviderExists(providerId);
  const configured = ProviderRepository.getProviderById(providerId)!;
  const tag = `probe-${now}`;
  const current = `probe-current-${now}`;
  const sleeping = `probe-sleeping-${now}`;
  const active = `probe-active-${now}`;

  try {
    ProviderRepository.saveProvider({ ...configured, strategy: "smart-quota" });
    for (const [id, sortOrder] of [[current, 0], [sleeping, 1], [active, 2]] as const) {
      ProviderRepository.addAccount({
        id, providerId, name: id, rawApiKey: `token-${id}`, isActive: true,
        sortOrder, providerSpecificData: { tag },
      });
    }
    const update = (id: string, percent: number, resetAt: number | null) => {
      ProviderRepository.updateCachedQuota(id, JSON.stringify({
        accountId: id, providerId,
        quotas: [{ label: "Gemini (Weekly)", remainingPercentage: percent, resetAt }],
      }), now);
    };
    update(current, 50, now + 4 * 86400_000);
    update(sleeping, 100, null);
    update(active, 80, now + 5 * 86400_000);

    const attempted = new Set([current]);
    assert.equal(tryFailover(
      providerId, { id: current, name: current }, 429, 60_000, attempted,
      "gemini-4-hydrogen-tiered-xhigh", "TEST", true, undefined, undefined, tag
    ), true);

    assert.equal(
      SmartQuotaSelector.isLocallyWoken(sleeping, now, providerId, "gemini-4-hydrogen-tiered-xhigh"),
      false,
      "Checking for a backup must not mark an account as used before upstream dispatch"
    );
    assert.equal(LoadBalancer.pickAccount(providerId, {
      targetTag: tag, targetModel: "gemini-4-hydrogen-tiered-xhigh", excludeAccountIds: attempted,
    })?.id, sleeping);
  } finally {
    LoadBalancer.reset();
    for (const id of [current, sleeping, active]) ProviderRepository.deleteAccount(id);
    if (provider) ProviderRepository.saveProvider(provider);
    else ProviderRepository.deleteProvider(providerId);
  }
});

test("LoadBalancer - blocked accounts do not hide non-exhausted accounts in the same tag", () => {
  LoadBalancer.reset();
  modelLockoutManager.reset();
  const now = Date.now();
  const providerId = "antigravity";
  const previous = ProviderRepository.getProviderById(providerId);
  ProviderRepository.ensureProviderExists(providerId);
  const configured = ProviderRepository.getProviderById(providerId)!;
  const tag = `available-${now}`;
  const ids = ["terminal", "cooldown", "locked", "exhausted", "available", "other-tag"]
    .map((suffix) => `acc-${suffix}-${now}`);
  const targetModel = "gemini-4-hydrogen-tiered-xhigh";

  try {
    ProviderRepository.saveProvider({ ...configured, strategy: "smart-quota" });
    ids.forEach((id, index) => {
      ProviderRepository.addAccount({
        id, providerId, name: id, rawApiKey: `token-${id}`, isActive: true,
        sortOrder: index, providerSpecificData: { tag: index === 5 ? `${tag}-other` : tag },
      });
      ProviderRepository.updateCachedQuota(id, JSON.stringify({
        accountId: id, providerId,
        quotas: [{ label: "Gemini (Weekly)", remainingPercentage: index === 3 ? 0 : 100, resetAt: null }],
      }), now);
    });
    cooldownManager.markTerminal(ids[0], "synthetic");
    cooldownManager.markRateLimited(ids[1], 60_000, providerId);
    modelLockoutManager.lockModel(providerId, ids[2], targetModel);
    const options = { targetTag: tag, targetModel, excludeAccountIds: new Set<string>(), now };
    assert.equal(LoadBalancer.pickAccount(providerId, options)?.id, ids[4]);

    options.excludeAccountIds.add(ids[4]);
    assert.equal(LoadBalancer.pickAccount(providerId, options), undefined);
    cooldownManager.clearAccount(ids[1]);
    assert.equal(LoadBalancer.pickAccount(providerId, options)?.id, ids[1]);
  } finally {
    LoadBalancer.reset();
    modelLockoutManager.reset();
    for (const id of ids) ProviderRepository.deleteAccount(id);
    if (previous) ProviderRepository.saveProvider(previous);
    else ProviderRepository.deleteProvider(providerId);
  }
});

test("SmartQuota - Antigravity Weekly-first ignores 5h burn inflation and lets sleeping Weekly 100% wake", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  // Account A: Weekly still has 80% with 5d remaining (burnPressure = 0.8 * 168/120 = 1.12 < 1.5),
  // while 5h is 80% with 1h left (would be 4.0 if 5h were evaluated -> must NOT spike to Tier 1!).
  const accWeeklyComfortable = makeAccount(
    "acc_ag_weekly_comfy",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 200, total: 1000, remainingPercentage: 80, resetAt: now + 1 * 3600 * 1000 },
      { label: "Gemini (Weekly)", used: 800, total: 4000, remainingPercentage: 80, resetAt: now + 5 * 86400 * 1000 },
    ],
    { sortOrder: 0 }
  );

  // Account B: Weekly is 100% sleeping (resetAt: null), even though 5h already has a resetAt timestamp.
  const accWeeklySleeping = makeAccount(
    "acc_ag_weekly_sleep",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 0, total: 1000, remainingPercentage: 100, resetAt: now + 4 * 3600 * 1000 },
      { label: "Gemini (Weekly)", used: 0, total: 4000, remainingPercentage: 100, resetAt: null },
    ],
    { sortOrder: 1 }
  );

  try {
    const profComfy = SmartQuotaSelector.inspectAccountQuota(
      accWeeklyComfortable,
      "antigravity",
      "gemini-4-hydrogen",
      now
    );
    assert.ok(
      profComfy.burnPressure < URGENT_BURN_PRESSURE_THRESHOLD,
      `5h bucket must not inflate Weekly-first burnPressure into Tier 1 (got ${profComfy.burnPressure})`
    );
    assert.equal(profComfy.isFullySleeping, false);

    const profSleep = SmartQuotaSelector.inspectAccountQuota(
      accWeeklySleeping,
      "antigravity",
      "gemini-4-hydrogen",
      now
    );
    assert.equal(
      profSleep.isFullySleeping,
      true,
      "Active 5h resetAt must not block Weekly 100% (resetAt: null) from being marked sleeping"
    );

    // Tier 2 wakes sleeping Weekly 100% account over Tier 3 comfortable account
    const picked = SmartQuotaSelector.pickSmartQuotaAccount(
      "antigravity",
      [accWeeklyComfortable, accWeeklySleeping],
      "gemini-4-hydrogen",
      undefined,
      now
    );
    assert.equal(picked?.id, "acc_ag_weekly_sleep");
  } finally {
    SmartQuotaSelector.clear();
  }
});

test("SmartQuota - Antigravity wakes Weekly 100% accounts via Tier 2 even when resetAt is non-null or < 7d", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  // Active account in Tier 3 (99% left, 5d 21h remaining -> burnPressure = 1.173 < 1.5)
  const accActive99 = makeAccount(
    "acc_ag_active_99",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 0, total: 1000, remainingPercentage: 100, resetAt: now + 5 * 3600 * 1000 },
      { label: "Gemini (Weekly)", used: 20, total: 4000, remainingPercentage: 99, resetAt: now + (5 * 86400 + 21 * 3600) * 1000 },
    ],
    { sortOrder: 0 }
  );

  // Weekly 100% account with non-null resetAt < 7d (e.g. 5d 12h -> burnPressure = 1.27 < 1.5)
  const accWeekly100NonNull = makeAccount(
    "acc_ag_weekly_100_non_null",
    "antigravity",
    [
      { label: "Gemini (5h)", used: 0, total: 1000, remainingPercentage: 100, resetAt: now + 5 * 3600 * 1000 },
      { label: "Gemini (Weekly)", used: 0, total: 4000, remainingPercentage: 100, resetAt: now + (5 * 86400 + 12 * 3600) * 1000 },
    ],
    { sortOrder: 1 }
  );

  try {
    const prof99 = SmartQuotaSelector.inspectAccountQuota(accActive99, "antigravity", "gemini-4-hydrogen", now);
    const prof100 = SmartQuotaSelector.inspectAccountQuota(accWeekly100NonNull, "antigravity", "gemini-4-hydrogen", now);

    assert.equal(prof99.isFullySleeping, false);
    assert.equal(prof100.isFullySleeping, true, "Weekly 100% must enter Tier 2 regardless of non-null resetAt");

    const picked = SmartQuotaSelector.pickSmartQuotaAccount(
      "antigravity",
      [accActive99, accWeekly100NonNull],
      "gemini-4-hydrogen",
      undefined,
      now
    );
    assert.equal(picked?.id, "acc_ag_weekly_100_non_null");
  } finally {
    SmartQuotaSelector.clear();
  }
});

test("SmartQuota - Antigravity still drains 5h when Weekly is 0% (strict or rounded 0%) or absent", () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;

  // Rounded Weekly 0% (3989/4000 -> remainingPercentage: 0) with urgent 5h leftover (40%, 45m left)
  const accRoundedZeroWeekly = makeAccount("acc_ag_rounded_zero_weekly", "antigravity", [
    { label: "Gemini (5h)", used: 600, total: 1000, remainingPercentage: 40, resetAt: now + 45 * 60 * 1000 },
    { label: "Gemini (Weekly)", used: 3989, total: 4000, remainingPercentage: 0, resetAt: now + 4 * 86400 * 1000 },
  ]);

  // Session-only account (no Weekly bucket) with urgent 5h (40%, 45m left)
  const accSessionOnly = makeAccount("acc_ag_session_only", "antigravity", [
    { label: "Gemini (5h)", used: 600, total: 1000, remainingPercentage: 40, resetAt: now + 45 * 60 * 1000 },
  ]);

  const profRounded = SmartQuotaSelector.inspectAccountQuota(
    accRoundedZeroWeekly,
    "antigravity",
    "gemini-4-hydrogen",
    now
  );
  assert.equal(profRounded.isExhausted, false);
  assert.ok(
    profRounded.burnPressure >= URGENT_BURN_PRESSURE_THRESHOLD,
    "5h leftover must stay Tier 1 urgent when Weekly is rounded 0%"
  );

  const profSessionOnly = SmartQuotaSelector.inspectAccountQuota(
    accSessionOnly,
    "antigravity",
    "gemini-4-hydrogen",
    now
  );
  assert.equal(profSessionOnly.isExhausted, false);
  assert.ok(
    profSessionOnly.burnPressure >= URGENT_BURN_PRESSURE_THRESHOLD,
    "Account with only 5h bucket must evaluate 5h burnPressure"
  );
});

test("SmartQuota - getBucketRemaining reduces Math.round noise using used/total within ±1% without inflating defaults", () => {
  // 79.5% (205/1000 used) rounded to 80% vs 79.4% (206/1000 used) rounded to 79%
  const remA = getBucketRemaining({
    label: "Gemini (Weekly)",
    used: 205,
    total: 1000,
    remainingPercentage: 80,
    resetAt: null,
    resetInText: "",
    unlimited: false,
  });
  const remB = getBucketRemaining({
    label: "Gemini (Weekly)",
    used: 206,
    total: 1000,
    remainingPercentage: 79,
    resetAt: null,
    resetInText: "",
    unlimited: false,
  });
  assert.equal(remA.remainingPct, 79.5);
  assert.equal(remB.remainingPct, 79.4);

  // Default used=0, total=100 fallback with remainingPercentage=99 must NOT be inflated to 100%
  const remDefaultFallback = getBucketRemaining({
    label: "Session (5h)",
    used: 0,
    total: 100,
    remainingPercentage: 99,
    resetAt: null,
    resetInText: "",
    unlimited: false,
  });
  assert.equal(remDefaultFallback.remainingPct, 99);

  // Divergent remainingPercentage (>1% diff) keeps remainingPercentage
  const remDivergent = getBucketRemaining({
    label: "Session (5h)",
    used: 10,
    total: 100,
    remainingPercentage: 50,
    resetAt: null,
    resetInText: "",
    unlimited: false,
  });
  assert.equal(remDivergent.remainingPct, 50);
});

test("SmartQuota - Wake-up schedules deduplicated background quota refresh and clears cleanly", async () => {
  SmartQuotaSelector.clear();
  const now = 1740000000000;
  const quotaService = QuotaService.getInstance();
  const originalFetch = quotaService.fetchQuotaForAccount.bind(quotaService);
  const fetchedIds: Array<{ id: string; force: boolean }> = [];

  (quotaService as any).fetchQuotaForAccount = async (id: string, force = false) => {
    fetchedIds.push({ id, force });
    return {
      accountId: id,
      providerId: "antigravity",
      accountName: id,
      plan: "Pro",
      isActive: true,
      quotas: [],
      lastFetchedAt: Date.now(),
    };
  };

  try {
    const accSleep = makeAccount("acc_wake_bg_1", "antigravity", [
      { label: "Gemini (Weekly)", used: 0, total: 4000, remainingPercentage: 100, resetAt: null },
    ]);

    SmartQuotaSelector.pickSmartQuotaAccount(
      "antigravity",
      [accSleep],
      "gemini-4-hydrogen",
      undefined,
      now
    );
    assert.equal(SmartQuotaSelector.getPendingRefreshCount(), 1);

    // Duplicate schedule for same accountId (e.g. another model family) must deduplicate
    assert.equal(
      SmartQuotaSelector.scheduleWakeUpQuotaRefresh("acc_wake_bg_1", "antigravity", 10),
      false
    );
    assert.equal(SmartQuotaSelector.getPendingRefreshCount(), 1);

    // Clear cancels pending timer before firing
    SmartQuotaSelector.clear();
    assert.equal(SmartQuotaSelector.getPendingRefreshCount(), 0);

    // Schedule with short delay to verify QuotaService.fetchQuotaForAccount(id, true) fires
    assert.equal(
      SmartQuotaSelector.scheduleWakeUpQuotaRefresh("acc_wake_bg_1", "antigravity", 20),
      true
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(fetchedIds, [{ id: "acc_wake_bg_1", force: true }]);
    assert.equal(SmartQuotaSelector.getPendingRefreshCount(), 0);
  } finally {
    (quotaService as any).fetchQuotaForAccount = originalFetch;
    SmartQuotaSelector.clear();
  }
});

test("extractSessionId - recognizes prompt_cache_key, Claude Code header, and metadata.user_id session", () => {
  assert.equal(
    extractSessionId({ headers: { "x-claude-code-session-id": "cc-sess-123" } }, {}),
    "cc-sess-123"
  );
  assert.equal(
    extractSessionId({}, { prompt_cache_key: "codex-thread-xyz" }),
    "codex-thread-xyz"
  );
  assert.equal(
    extractSessionId(
      {},
      { metadata: { user_id: "user_abc_account_def_session_1111-2222-3333" } }
    ),
    "1111-2222-3333"
  );
  assert.equal(
    extractSessionId(
      {},
      { metadata: { user_id: JSON.stringify({ device_id: "d1", session_id: "json-sess-9" }) } }
    ),
    "json-sess-9"
  );
  // Plain user_id without session segment must NOT be treated as a sessionId
  assert.equal(extractSessionId({}, { metadata: { user_id: "user_only_hash" } }), undefined);
});




