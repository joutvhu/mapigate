process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import {
  compareAccountsEarliestReset,
} from "../src/core/router/earliestResetComparator.js";
import { getAntigravityMetrics } from "../src/providers/runtime/antigravity/quotaRouting.js";
import { LoadBalancer } from "../src/core/router/loadBalancer.js";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";
import type { ProviderAccount } from "../src/shared/types/index.js";

test("Antigravity - Weekly reset is prioritized over 5h session reset", () => {
  const fixedNow = 1740000000000;

  // Account 1 (matches user's Image 1):
  // Gemini Weekly resets in 2h 14m (8,040,000 ms), 5h resets in 5h 0m (18,000,000 ms)
  const account1: ProviderAccount = {
    id: "acc_anti_1",
    providerId: "antigravity",
    name: "Account 1 (Weekly Soon)",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_anti_1",
      providerId: "antigravity",
      quotas: [
        {
          label: "Gemini (5h)",
          used: 0,
          total: 1000,
          remainingPercentage: 100,
          resetAt: fixedNow + 5 * 3600 * 1000, // 5h 0m
        },
        {
          label: "Gemini (Weekly)",
          used: 1246,
          total: 3000,
          remainingPercentage: 58,
          resetAt: fixedNow + (2 * 3600 + 14 * 60) * 1000, // 2h 14m
        },
        {
          label: "Claude & GPT (5h)",
          used: 0,
          total: 1000,
          remainingPercentage: 100,
          resetAt: fixedNow + 5 * 3600 * 1000,
        },
        {
          label: "Claude & GPT (Weekly)",
          used: 0,
          total: 3000,
          remainingPercentage: 100,
          resetAt: fixedNow + 7 * 86400 * 1000,
        },
      ],
    }),
  };

  // Account 2 (matches user's Image 2):
  // Gemini Weekly resets in 4d 5h (363,600,000 ms), 5h resets in 4h 50m (17,400,000 ms)
  const account2: ProviderAccount = {
    id: "acc_anti_2",
    providerId: "antigravity",
    name: "Account 2 (Weekly Far, 5h Soon)",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_anti_2",
      providerId: "antigravity",
      quotas: [
        {
          label: "Gemini (5h)",
          used: 23,
          total: 1000,
          remainingPercentage: 98,
          resetAt: fixedNow + (4 * 3600 + 50 * 60) * 1000, // 4h 50m (earlier 5h!)
        },
        {
          label: "Gemini (Weekly)",
          used: 2813,
          total: 3000,
          remainingPercentage: 6,
          resetAt: fixedNow + (4 * 86400 + 5 * 3600) * 1000, // 4d 5h
        },
        {
          label: "Claude & GPT (5h)",
          used: 0,
          total: 1000,
          remainingPercentage: 100,
          resetAt: fixedNow + 5 * 3600 * 1000,
        },
        {
          label: "Claude & GPT (Weekly)",
          used: 0,
          total: 3000,
          remainingPercentage: 100,
          resetAt: fixedNow + 7 * 86400 * 1000,
        },
      ],
    }),
  };

  // When comparing for Gemini model:
  // Account 1 Weekly resets in 2h 14m, Account 2 Weekly resets in 4d 5h
  // Even though Account 2's 5h resets in 4h 50m (vs 5h 0m), Account 1 MUST be preferred!
  const cmp = compareAccountsEarliestReset(account1, account2, "antigravity", "gemini-2.5-pro", fixedNow);
  assert.ok(cmp < 0, "Account 1 must come first because its Weekly quota resets earlier (2h 14m < 4d 5h)");

  const metrics1 = getAntigravityMetrics(account1, "gemini-2.5-pro", fixedNow);
  const metrics2 = getAntigravityMetrics(account2, "gemini-2.5-pro", fixedNow);
  assert.equal(metrics1.isExhausted, false);
  assert.equal(metrics2.isExhausted, false);
  assert.ok(metrics1.weeklyResetRemainingMs < metrics2.weeklyResetRemainingMs);
});

test("Antigravity - Model family differentiation (Gemini vs Claude/GPT)", () => {
  const fixedNow = 1740000000000;

  // Account A: Gemini Weekly resets soon (1h), Claude Weekly resets late (6d)
  const accountA: ProviderAccount = {
    id: "acc_a",
    providerId: "antigravity",
    name: "Account A",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_a",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 50, resetAt: fixedNow + 1 * 3600 * 1000 },
        { label: "Claude & GPT (Weekly)", remainingPercentage: 50, resetAt: fixedNow + 6 * 86400 * 1000 },
      ],
    }),
  };

  // Account B: Gemini Weekly resets late (5d), Claude Weekly resets soon (2h)
  const accountB: ProviderAccount = {
    id: "acc_b",
    providerId: "antigravity",
    name: "Account B",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_b",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 50, resetAt: fixedNow + 5 * 86400 * 1000 },
        { label: "Claude & GPT (Weekly)", remainingPercentage: 50, resetAt: fixedNow + 2 * 3600 * 1000 },
      ],
    }),
  };

  // For Gemini: Account A has earlier weekly reset (1h vs 5d) -> Account A wins
  const cmpGemini = compareAccountsEarliestReset(accountA, accountB, "antigravity", "gemini-2.5-flash", fixedNow);
  assert.ok(cmpGemini < 0, "Account A should be picked for Gemini because its Gemini Weekly resets sooner");

  // For Claude: Account B has earlier weekly reset (2h vs 6d) -> Account B wins
  const cmpClaude = compareAccountsEarliestReset(accountA, accountB, "antigravity", "claude-3-7-sonnet", fixedNow);
  assert.ok(cmpClaude > 0, "Account B should be picked for Claude because its Claude & GPT Weekly resets sooner");
});

test("Antigravity - Exhausted accounts (5h = 0% or weekly-only = 0%) are deprioritized", () => {
  const fixedNow = 1740000000000;

  // Account Exhausted: 5h session is at 0% (resets in 30m), even though Weekly still has 80%
  const accountExhausted5h: ProviderAccount = {
    id: "acc_exh_5h",
    providerId: "antigravity",
    name: "Account Exhausted 5h",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_exh_5h",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 80, resetAt: fixedNow + 2 * 86400 * 1000 },
        { label: "Gemini (5h)", remainingPercentage: 0, used: 1000, total: 1000, resetAt: fixedNow + 30 * 60 * 1000 },
      ],
    }),
  };

  // Account Exhausted (Weekly-only bucket like Argon): Weekly is 0% with no 5h bucket
  const accountExhaustedWeeklyOnly: ProviderAccount = {
    id: "acc_exh_weekly_only",
    providerId: "antigravity",
    name: "Account Exhausted Weekly Only",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_exh_weekly_only",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini 4 Argon (Weekly)", remainingPercentage: 0, used: 4000, total: 4000, resetAt: fixedNow + 30 * 60 * 1000 },
      ],
    }),
  };

  // Account Healthy: Weekly resets in 3 days, remaining is 50%
  const accountHealthy: ProviderAccount = {
    id: "acc_health",
    providerId: "antigravity",
    name: "Account Healthy",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_health",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 50, resetAt: fixedNow + 3 * 86400 * 1000 },
        { label: "Gemini (5h)", remainingPercentage: 100, resetAt: fixedNow + 3 * 3600 * 1000 },
        { label: "Gemini 4 Argon (Weekly)", remainingPercentage: 50, resetAt: fixedNow + 3 * 86400 * 1000 },
      ],
    }),
  };

  const cmp5h = compareAccountsEarliestReset(accountExhausted5h, accountHealthy, "antigravity", "gemini-2.5-pro", fixedNow);
  assert.ok(cmp5h > 0, "Healthy account must be preferred over account whose 5h quota is exhausted (0%)");

  const cmpArgon = compareAccountsEarliestReset(accountExhaustedWeeklyOnly, accountHealthy, "antigravity", "gemini-4-argon", fixedNow);
  assert.ok(cmpArgon > 0, "Healthy account must be preferred over weekly-only exhausted account");
});

test("Antigravity - Leftover 5h quota is utilized when Weekly is 0% (or rounded to 0%)", () => {
  const fixedNow = 1740000000000;

  // Matches real scenario: Gemini (5h) = 14% (857/1000, resets in 44m),
  // Gemini (Weekly) = 0% rounded (3989/4000, resets in 4d 12h)
  const accountLeftover5hRounded: ProviderAccount = {
    id: "acc_leftover_rounded",
    providerId: "antigravity",
    name: "Account Leftover 5h (Rounded Weekly 0%)",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_leftover_rounded",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (5h)", used: 857, total: 1000, remainingPercentage: 14, resetAt: fixedNow + 44 * 60 * 1000 },
        { label: "Gemini (Weekly)", used: 3989, total: 4000, remainingPercentage: 0, resetAt: fixedNow + (4 * 86400 + 12 * 3600) * 1000 },
      ],
    }),
  };

  // Same 5h leftover (14%, 44m), but Weekly is strictly 0 (4000/4000)
  const accountLeftover5hStrictZeroWeekly: ProviderAccount = {
    id: "acc_leftover_strict",
    providerId: "antigravity",
    name: "Account Leftover 5h (Strict Weekly 0%)",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_leftover_strict",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (5h)", used: 857, total: 1000, remainingPercentage: 14, resetAt: fixedNow + 44 * 60 * 1000 },
        { label: "Gemini (Weekly)", used: 4000, total: 4000, remainingPercentage: 0, resetAt: fixedNow + (4 * 86400 + 12 * 3600) * 1000 },
      ],
    }),
  };

  // Fresh account: Weekly 100% resets in 7d, 5h 100% resets in 5h
  const accountFresh: ProviderAccount = {
    id: "acc_fresh",
    providerId: "antigravity",
    name: "Account Fresh",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_fresh",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (5h)", used: 0, total: 1000, remainingPercentage: 100, resetAt: fixedNow + 5 * 3600 * 1000 },
        { label: "Gemini (Weekly)", used: 0, total: 4000, remainingPercentage: 100, resetAt: fixedNow + 7 * 86400 * 1000 },
      ],
    }),
  };

  // Account with Weekly resetting even sooner (30m) than the 44m 5h window
  const accountWeekly30m: ProviderAccount = {
    id: "acc_weekly_30m",
    providerId: "antigravity",
    name: "Account Weekly 30m",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_weekly_30m",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (5h)", used: 0, total: 1000, remainingPercentage: 100, resetAt: fixedNow + 5 * 3600 * 1000 },
        { label: "Gemini (Weekly)", used: 2000, total: 4000, remainingPercentage: 50, resetAt: fixedNow + 30 * 60 * 1000 },
      ],
    }),
  };

  const mRounded = getAntigravityMetrics(accountLeftover5hRounded, "gemini-2.5-pro", fixedNow);
  assert.equal(mRounded.isExhausted, false, "Account with remaining 5h quota must NOT be marked exhausted");
  assert.equal(mRounded.effectiveResetRemainingMs, 44 * 60 * 1000);

  const mStrict = getAntigravityMetrics(accountLeftover5hStrictZeroWeekly, "gemini-2.5-pro", fixedNow);
  assert.equal(mStrict.isExhausted, false, "Account with remaining 5h quota and 0% weekly must still drain 5h quota");
  assert.equal(mStrict.effectiveResetRemainingMs, 44 * 60 * 1000);

  // Should pick leftover 5h (44m) before Fresh (7d)
  assert.ok(
    compareAccountsEarliestReset(accountLeftover5hRounded, accountFresh, "antigravity", "gemini-2.5-pro", fixedNow) < 0,
    "Should use leftover 5h quota (44m) before switching to fresh account (7d)"
  );
  assert.ok(
    compareAccountsEarliestReset(accountLeftover5hStrictZeroWeekly, accountFresh, "antigravity", "gemini-2.5-pro", fixedNow) < 0,
    "Should use leftover 5h quota (44m) even when Weekly is strictly 0% before fresh account (7d)"
  );

  // Should still prefer account whose Weekly resets in 30m (30m < 44m)
  assert.ok(
    compareAccountsEarliestReset(accountWeekly30m, accountLeftover5hStrictZeroWeekly, "antigravity", "gemini-2.5-pro", fixedNow) < 0,
    "Account with Weekly resetting in 30m should beat 5h resetting in 44m"
  );
});

test("Antigravity - Tie-breaker when Weekly resets at the same time", () => {
  const fixedNow = 1740000000000;
  const sameWeeklyReset = fixedNow + 2 * 86400 * 1000; // both reset in 2 days

  // Account 1: 5h resets in 1h
  const account1: ProviderAccount = {
    id: "acc_tie_1",
    providerId: "antigravity",
    name: "Account Tie 1",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_tie_1",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 80, resetAt: sameWeeklyReset },
        { label: "Gemini (5h)", remainingPercentage: 100, resetAt: fixedNow + 1 * 3600 * 1000 },
      ],
    }),
  };

  // Account 2: 5h resets in 4h
  const account2: ProviderAccount = {
    id: "acc_tie_2",
    providerId: "antigravity",
    name: "Account Tie 2",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_tie_2",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 80, resetAt: sameWeeklyReset },
        { label: "Gemini (5h)", remainingPercentage: 100, resetAt: fixedNow + 4 * 3600 * 1000 },
      ],
    }),
  };

  const cmp = compareAccountsEarliestReset(account1, account2, "antigravity", "gemini-2.5-pro", fixedNow);
  assert.ok(cmp < 0, "Account 1 should win tie-breaker because its 5h session resets sooner (1h < 4h)");
});

test("LoadBalancer - End-to-end pickAccount with Earliest Reset strategy on Antigravity", () => {
  const providerId = `antigravity_test_${Date.now()}`;
  const now = Date.now();

  ProviderRepository.saveProvider({
    id: providerId,
    name: "Antigravity Earliest Reset Test",
    baseUrl: "https://cloudcode-pa.googleapis.com",
    format: "openai",
    isActive: true,
    priority: 1,
    models: ["gemini-2.5-pro", "claude-3-7-sonnet"],
    strategy: "earliest-reset",
    createdAt: now,
    updatedAt: now,
  });

  const accId1 = `acc_e2e_weekly_soon_${Date.now()}`;
  const accId2 = `acc_e2e_weekly_far_${Date.now()}`;

  // Account 1: Weekly resets in 2 hours
  ProviderRepository.addAccount({
    id: accId1,
    providerId,
    name: "Weekly Soon Account",
    rawApiKey: "token-1",
  });
  ProviderRepository.updateCachedQuota(
    accId1,
    JSON.stringify({
      accountId: accId1,
      providerId,
      quotas: [
        { label: "Gemini (5h)", remainingPercentage: 100, resetAt: now + 5 * 3600 * 1000 },
        { label: "Gemini (Weekly)", remainingPercentage: 58, resetAt: now + 2 * 3600 * 1000 },
      ],
    }),
    now
  );

  // Account 2: Weekly resets in 4 days, but 5h resets in 3 hours
  ProviderRepository.addAccount({
    id: accId2,
    providerId,
    name: "Weekly Far Account",
    rawApiKey: "token-2",
  });
  ProviderRepository.updateCachedQuota(
    accId2,
    JSON.stringify({
      accountId: accId2,
      providerId,
      quotas: [
        { label: "Gemini (5h)", remainingPercentage: 98, resetAt: now + 3 * 3600 * 1000 },
        { label: "Gemini (Weekly)", remainingPercentage: 10, resetAt: now + 4 * 86400 * 1000 },
      ],
    }),
    now
  );

  const picked = LoadBalancer.pickAccount(providerId, { targetModel: "gemini-2.5-pro" });
  assert.ok(picked, "Must pick an account");
  assert.equal(
    picked.id,
    accId1,
    "LoadBalancer under earliest-reset must select Account 1 whose Weekly resets in 2 hours rather than Account 2"
  );
});

test("Antigravity - Re-evaluates when an account resets and rolls over to a new 7-day cycle", () => {
  const t0 = 1740000000000;

  // Account 1 was set to reset at t0 + 1 hour (so at t0, it has 1h left)
  const account1: ProviderAccount = {
    id: "acc_anti_rollover_1",
    providerId: "antigravity",
    name: "Account 1",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_anti_rollover_1",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 30, resetAt: t0 + 1 * 3600 * 1000 },
      ],
    }),
  };

  // Account 2 resets at t0 + 4 days (4 days left)
  const account2: ProviderAccount = {
    id: "acc_anti_rollover_2",
    providerId: "antigravity",
    name: "Account 2",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_anti_rollover_2",
      providerId: "antigravity",
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 50, resetAt: t0 + 4 * 86400 * 1000 },
      ],
    }),
  };

  // Phase 1: At t0, Account 1 has 1h remaining, Account 2 has 4 days remaining
  // Account 1 MUST win
  const cmpBefore = compareAccountsEarliestReset(account1, account2, "antigravity", "gemini-2.5-pro", t0);
  assert.ok(cmpBefore < 0, "Account 1 must win before reset (1h < 4d)");

  // Phase 2: At t0 + 1h 15m (75 minutes later), Account 1's reset time has passed!
  // Account 1's reset has rolled over into a new 7-day cycle (effective ~7 days left).
  // Account 2 still has ~4 days left.
  // Account 2 MUST now win because 4 days < 7 days!
  const tAfter = t0 + 75 * 60 * 1000;
  const cmpAfter = compareAccountsEarliestReset(account1, account2, "antigravity", "gemini-2.5-pro", tAfter);
  assert.ok(
    cmpAfter > 0,
    "After Account 1 resets, its time increases to 7 days, so Account 2 (4 days) must be evaluated as having less time and win!"
  );
});

test("LoadBalancer - Earliest Reset dynamically switches accounts even with same sessionId", () => {
  LoadBalancer.reset();

  const providerId = `antigravity_dynamic_${Date.now()}`;
  const now = Date.now();

  ProviderRepository.saveProvider({
    id: providerId,
    name: "Antigravity Dynamic Reset Test",
    baseUrl: "https://cloudcode-pa.googleapis.com",
    format: "openai",
    isActive: true,
    priority: 1,
    models: ["gemini-2.5-pro"],
    strategy: "earliest-reset",
    createdAt: now,
    updatedAt: now,
  });

  const accId1 = `acc_dyn_1_${Date.now()}`;
  const accId2 = `acc_dyn_2_${Date.now()}`;

  // Account 1 initially has 10 minutes left until weekly reset
  ProviderRepository.addAccount({
    id: accId1,
    providerId,
    name: "Account 1 (Soon)",
    rawApiKey: "tok-1",
  });
  ProviderRepository.updateCachedQuota(
    accId1,
    JSON.stringify({
      accountId: accId1,
      providerId,
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 50, resetAt: now + 10 * 60 * 1000 },
      ],
    }),
    now
  );

  // Account 2 has 3 days left until weekly reset
  ProviderRepository.addAccount({
    id: accId2,
    providerId,
    name: "Account 2 (3 Days)",
    rawApiKey: "tok-2",
  });
  ProviderRepository.updateCachedQuota(
    accId2,
    JSON.stringify({
      accountId: accId2,
      providerId,
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 50, resetAt: now + 3 * 86400 * 1000 },
      ],
    }),
    now
  );

  const sessionId = "chat-session-user-123";

  // Request 1: Account 1 is picked because 10m < 3d
  const pick1 = LoadBalancer.pickAccount(providerId, { sessionId, targetModel: "gemini-2.5-pro" });
  assert.equal(pick1?.id, accId1, "Request 1 must pick Account 1 (10m < 3d)");

  // Now simulate that Account 1 reset, and its quota now has a new 7-day reset date!
  ProviderRepository.updateCachedQuota(
    accId1,
    JSON.stringify({
      accountId: accId1,
      providerId,
      quotas: [
        { label: "Gemini (Weekly)", remainingPercentage: 100, resetAt: now + 7 * 86400 * 1000 },
      ],
    }),
    now
  );

  // Request 2 (same sessionId!): Router MUST re-evaluate and switch to Account 2 (3d < 7d)
  const pick2 = LoadBalancer.pickAccount(providerId, { sessionId, targetModel: "gemini-2.5-pro" });
  assert.equal(
    pick2?.id,
    accId2,
    "Request 2 must re-evaluate and switch to Account 2 because Account 1 reset and increased its time to 7 days"
  );
});

test("Generic Providers (Claude / GitHub Copilot / Codex) - Earliest Reset works across non-Antigravity providers", () => {
  const fixedNow = 1740000000000;

  // Account Claude 1: Weekly (7d) resets in 6 hours (6 * 3600 * 1000)
  const claudeAcc1: ProviderAccount = {
    id: "acc_claude_1",
    providerId: "claude",
    name: "Claude Code 1",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_claude_1",
      providerId: "claude",
      quotas: [
        { label: "Session (5h)", remainingPercentage: 100, resetAt: fixedNow + 4 * 3600 * 1000 },
        { label: "Weekly (7d)", remainingPercentage: 40, resetAt: fixedNow + 6 * 3600 * 1000 },
      ],
    }),
  };

  // Account Claude 2: Weekly (7d) resets in 5 days (5 * 86400 * 1000)
  const claudeAcc2: ProviderAccount = {
    id: "acc_claude_2",
    providerId: "claude",
    name: "Claude Code 2",
    apiKeyEncrypted: "",
    isActive: true,
    rateLimitHits: 0,
    cachedQuotas: JSON.stringify({
      accountId: "acc_claude_2",
      providerId: "claude",
      quotas: [
        { label: "Session (5h)", remainingPercentage: 90, resetAt: fixedNow + 2 * 3600 * 1000 },
        { label: "Weekly (7d)", remainingPercentage: 80, resetAt: fixedNow + 5 * 86400 * 1000 },
      ],
    }),
  };

  const cmp = compareAccountsEarliestReset(claudeAcc1, claudeAcc2, "claude", undefined, fixedNow);
  assert.ok(
    cmp < 0,
    "Claude Account 1 must be picked because its Weekly (7d) resets earlier (6h < 5d)"
  );
});

test("LoadBalancer - Earliest Reset preserves prompt cache within 5-minute TTL for same session/prefix and avoids 100% ping-pong", () => {
  LoadBalancer.reset();

  const providerId = `claude_er_cache_${Date.now()}`;
  const t0 = Date.now();

  ProviderRepository.saveProvider({
    id: providerId,
    name: "Claude Earliest Reset Cache Test",
    baseUrl: "https://api.anthropic.com",
    format: "anthropic",
    isActive: true,
    priority: 1,
    models: ["claude-sonnet-4-5"],
    strategy: "earliest-reset",
    createdAt: t0,
    updatedAt: t0,
  });

  const acc1 = `acc_er_fresh_1_${Date.now()}`;
  const acc2 = `acc_er_fresh_2_${Date.now()}`;

  // Both accounts start at 100% with no resetAt (rolling clock not started)
  ProviderRepository.addAccount({ id: acc1, providerId, name: "Fresh 1", rawApiKey: "tok-1" });
  ProviderRepository.addAccount({ id: acc2, providerId, name: "Fresh 2", rawApiKey: "tok-2" });

  const freshQuota = (accountId: string) =>
    JSON.stringify({
      accountId,
      providerId,
      quotas: [
        { label: "Session (5h)", remainingPercentage: 100, resetAt: null },
        { label: "Weekly (7d)", remainingPercentage: 100, resetAt: null },
      ],
    });
  ProviderRepository.updateCachedQuota(acc1, freshQuota(acc1), t0);
  ProviderRepository.updateCachedQuota(acc2, freshQuota(acc2), t0);

  // Even without sessionId/prefixHash, sortOrder tie-breaker stays deterministic (no turn-by-turn ping-pong)
  const noSession1 = LoadBalancer.pickAccount(providerId, { now: t0 });
  const noSession2 = LoadBalancer.pickAccount(providerId, { now: t0 + 1000 });
  assert.equal(noSession1?.id, acc1);
  assert.equal(noSession2?.id, acc1, "Tied 100% accounts must not ping-pong turn-by-turn");

  // With prefixHash (and no sessionId), stickiness holds within 5m even if acc2 later gets an earlier resetAt
  const prefixHash = "prefix_hash_abc123";
  const pickTurn1 = LoadBalancer.pickAccount(providerId, { prefixHash, now: t0 });
  assert.equal(pickTurn1?.id, acc1);

  // Now acc2 gets an earlier reset window while acc1 is mid-conversation
  ProviderRepository.updateCachedQuota(
    acc2,
    JSON.stringify({
      accountId: acc2,
      providerId,
      quotas: [{ label: "Weekly (7d)", remainingPercentage: 50, resetAt: t0 + 2 * 3600 * 1000 }],
    }),
    t0
  );

  // Within 5m cache TTL (e.g. +2 minutes): MUST stay on acc1 to preserve prompt cache
  const pickTurn2 = LoadBalancer.pickAccount(providerId, { prefixHash, now: t0 + 2 * 60 * 1000 });
  assert.equal(pickTurn2?.id, acc1, "Must preserve prompt cache within 5-minute TTL");

  // After >5m idle (e.g. +8 minutes from last turn, >5m since t0+2m): cache expired -> switches to acc2
  const pickAfterIdle = LoadBalancer.pickAccount(providerId, {
    prefixHash,
    now: t0 + 8 * 60 * 1000,
  });
  assert.equal(pickAfterIdle?.id, acc2, "After 5-minute cache TTL expires, must re-evaluate to acc2");
});

test("LoadBalancer - Earliest Reset captures resetAtSnapshot once populated and detects rollover within active session", () => {
  LoadBalancer.reset();

  const providerId = `claude_er_snapshot_${Date.now()}`;
  const t0 = Date.now();

  ProviderRepository.saveProvider({
    id: providerId,
    name: "Claude ER Snapshot Test",
    baseUrl: "https://api.anthropic.com",
    format: "anthropic",
    isActive: true,
    priority: 1,
    models: ["claude-sonnet-4-5"],
    strategy: "earliest-reset",
    createdAt: t0,
    updatedAt: t0,
  });

  const acc1 = `acc_er_snap_1_${Date.now()}`;
  const acc2 = `acc_er_snap_2_${Date.now()}`;
  ProviderRepository.addAccount({ id: acc1, providerId, name: "Snap 1", rawApiKey: "tok-1" });
  ProviderRepository.addAccount({ id: acc2, providerId, name: "Snap 2", rawApiKey: "tok-2" });

  // Initially acc1 is 100% with resetAt: null, acc2 resets in 3 days
  ProviderRepository.updateCachedQuota(
    acc1,
    JSON.stringify({
      accountId: acc1,
      providerId,
      quotas: [{ label: "Weekly (7d)", remainingPercentage: 100, resetAt: null }],
    }),
    t0
  );
  ProviderRepository.updateCachedQuota(
    acc2,
    JSON.stringify({
      accountId: acc2,
      providerId,
      quotas: [{ label: "Weekly (7d)", remainingPercentage: 50, resetAt: t0 + 3 * 86400 * 1000 }],
    }),
    t0
  );

  // Exclude acc2 on Turn 1 so sticky binds to acc1 while resetAt is still null
  const sessionId = "er_snapshot_sess";
  const pick1 = LoadBalancer.pickAccount(providerId, {
    sessionId,
    excludeAccountIds: new Set([acc2]),
    now: t0,
  });
  assert.equal(pick1?.id, acc1);

  // Quota refreshes for acc1: resetAt is now t0 + 1h (earlier than acc2's 3d)
  ProviderRepository.updateCachedQuota(
    acc1,
    JSON.stringify({
      accountId: acc1,
      providerId,
      quotas: [{ label: "Weekly (7d)", remainingPercentage: 95, resetAt: t0 + 3600 * 1000 }],
    }),
    t0
  );

  // Turn 2 within 5m TTL stays on acc1 and backfills resetAtSnapshot
  const pick2 = LoadBalancer.pickAccount(providerId, { sessionId, now: t0 + 60_000 });
  assert.equal(pick2?.id, acc1);

  // Turn 3: acc1 rolls over to a new 7-day cycle (now + 7d) within 5m of Turn 2 -> MUST detect rollover and switch to acc2!
  ProviderRepository.updateCachedQuota(
    acc1,
    JSON.stringify({
      accountId: acc1,
      providerId,
      quotas: [{ label: "Weekly (7d)", remainingPercentage: 100, resetAt: t0 + 7 * 86400 * 1000 }],
    }),
    t0
  );
  const pick3 = LoadBalancer.pickAccount(providerId, { sessionId, now: t0 + 120_000 });
  assert.equal(pick3?.id, acc2, "Backfilled resetAtSnapshot must detect cycle rollover and switch to acc2");
});

