import type { ProviderAccount } from "../../shared/types/index.js";
import type { AccountQuotaResult, NormalizedQuotaItem } from "../usage/types.js";
import { QuotaService } from "../usage/quotaService.js";
import { cooldownManager } from "../resilience/index.js";

export interface AntigravityQuotaMetrics {
  hasQuotaData: boolean;
  isExhausted: boolean;
  weeklyResetRemainingMs: number;
  sessionResetRemainingMs: number;
  effectiveResetRemainingMs: number;
  remainingPercentage: number;
}

export interface GenericQuotaMetrics {
  hasQuotaData: boolean;
  isExhausted: boolean;
  resetRemainingMs: number;
  remainingPercentage: number;
}

export function getBucketRemaining(
  bucket: NormalizedQuotaItem | undefined,
  hasReset: boolean = false
): { remainingPct: number; hasRemaining: boolean } {
  if (!bucket || hasReset) {
    return { remainingPct: 100, hasRemaining: true };
  }
  const pct = bucket.remainingPercentage ?? 100;
  if (pct > 0) {
    return { remainingPct: pct, hasRemaining: true };
  }
  if (
    typeof bucket.total === "number" &&
    bucket.total > 0 &&
    typeof bucket.used === "number" &&
    bucket.used < bucket.total
  ) {
    const exactPct = ((bucket.total - bucket.used) / bucket.total) * 100;
    return { remainingPct: exactPct, hasRemaining: true };
  }
  return { remainingPct: 0, hasRemaining: false };
}

/**
 * Safely parse timestamp to numeric milliseconds.
 */
export function toEpochMs(val: unknown): number | null {
  if (typeof val === "number" && !Number.isNaN(val)) return val;
  if (typeof val === "string") {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * Resolve model-family weekly and 5h session buckets for Antigravity quotas.
 */
export function getAntigravityTargetBuckets(
  quotas: NormalizedQuotaItem[],
  targetModel?: string
): { weeklyBucket?: NormalizedQuotaItem; sessionBucket?: NormalizedQuotaItem } {
  const isClaudeGptModel = Boolean(targetModel && /claude|gpt/i.test(targetModel));
  const isArgonModel = Boolean(targetModel && /argon/i.test(targetModel));
  const isGeminiModel = Boolean(targetModel && /gemini/i.test(targetModel) && !isArgonModel);

  let weeklyBucket: NormalizedQuotaItem | undefined;
  let sessionBucket: NormalizedQuotaItem | undefined;

  if (isArgonModel) {
    weeklyBucket = quotas.find((q) => /argon/i.test(q.label) && /weekly/i.test(q.label));
    if (!weeklyBucket) {
      weeklyBucket = quotas.find((q) => /gemini/i.test(q.label) && !/argon/i.test(q.label) && /weekly/i.test(q.label));
      sessionBucket = quotas.find((q) => /gemini/i.test(q.label) && !/argon/i.test(q.label) && /5h|session|daily/i.test(q.label));
    }
  } else if (isClaudeGptModel) {
    weeklyBucket = quotas.find((q) => /claude|gpt/i.test(q.label) && /weekly/i.test(q.label));
    sessionBucket = quotas.find((q) => /claude|gpt/i.test(q.label) && /5h|session|daily/i.test(q.label));
  } else if (isGeminiModel) {
    weeklyBucket = quotas.find((q) => /gemini/i.test(q.label) && !/argon/i.test(q.label) && /weekly/i.test(q.label));
    sessionBucket = quotas.find((q) => /gemini/i.test(q.label) && !/argon/i.test(q.label) && /5h|session|daily/i.test(q.label));
  } else {
    const weeklyBuckets = quotas.filter((q) => /weekly/i.test(q.label));
    const availableWeeklies = weeklyBuckets.filter((q) => getBucketRemaining(q).hasRemaining);
    const candidateWeeklies = availableWeeklies.length > 0 ? availableWeeklies : weeklyBuckets;

    weeklyBucket = candidateWeeklies.reduce<NormalizedQuotaItem | undefined>((earliest, cur) => {
      if (!earliest) return cur;
      const tCur = toEpochMs(cur.resetAt) ?? Infinity;
      const tEarliest = toEpochMs(earliest.resetAt) ?? Infinity;
      return tCur < tEarliest ? cur : earliest;
    }, undefined);

    const sessionBuckets = quotas.filter((q) => /5h|session|daily/i.test(q.label));
    sessionBucket = sessionBuckets.find((q) => getBucketRemaining(q).hasRemaining) ?? sessionBuckets[0];
  }

  return { weeklyBucket, sessionBucket };
}

export function findAntigravityModelBucket(
  quotas: NormalizedQuotaItem[],
  targetModel?: string
): NormalizedQuotaItem | undefined {
  const normalized = (targetModel || "")
    .replace(/^(?:antigravity|agy|ag)\//i, "")
    .replace(/\([^()]+\)\s*$/, "")
    .trim()
    .toLowerCase();
  if (!normalized) return undefined;
  const targetKey = `model:${normalized}`;
  return quotas.find(
    (q) =>
      q.key?.trim().toLowerCase() === targetKey ||
      q.label.trim().toLowerCase() === targetKey
  );
}

/**
 * Retrieve cached quota result for an account (memory cache first, then DB).
 */
export function getAccountCachedQuotaResult(account: ProviderAccount): AccountQuotaResult | null {
  try {
    const memory = QuotaService.getInstance().getCachedQuota(account.id);
    if (memory) return memory;
  } catch {}

  if (account.cachedQuotas) {
    try {
      const parsed = JSON.parse(account.cachedQuotas) as AccountQuotaResult;
      if (parsed && Array.isArray(parsed.quotas)) {
        return parsed;
      }
    } catch {}
  }

  return null;
}

/**
 * Extract Antigravity quota metrics prioritizing weekly quotas over 5h session quotas.
 */
export function getAntigravityMetrics(
  account: ProviderAccount,
  targetModel?: string,
  now: number = Date.now()
): AntigravityQuotaMetrics {
  const quotaResult = getAccountCachedQuotaResult(account);
  if (!quotaResult || !Array.isArray(quotaResult.quotas) || quotaResult.quotas.length === 0) {
    return {
      hasQuotaData: false,
      isExhausted: false,
      weeklyResetRemainingMs: Infinity,
      sessionResetRemainingMs: Infinity,
      effectiveResetRemainingMs: Infinity,
      remainingPercentage: 100,
    };
  }

  const { weeklyBucket, sessionBucket } = getAntigravityTargetBuckets(quotaResult.quotas, targetModel);
  const modelBucket = findAntigravityModelBucket(quotaResult.quotas, targetModel);

  const WEEKLY_CYCLE_MS = 7 * 86400 * 1000;
  const SESSION_CYCLE_MS = 5 * 3600 * 1000;

  // Calculate remaining ms until reset
  const weeklyTs = toEpochMs(weeklyBucket?.resetAt);
  let weeklyResetRemainingMs = Infinity;
  let weeklyHasReset = false;

  if (weeklyTs !== null) {
    if (weeklyTs > now) {
      weeklyResetRemainingMs = weeklyTs - now;
    } else {
      // Reset time has already elapsed! The account has rolled over into a new 7-day cycle.
      // Trigger background refresh so fresh numbers are retrieved from Google.
      weeklyHasReset = true;
      try {
        QuotaService.getInstance().fetchQuotaForAccount(account.id, true).catch(() => {});
      } catch {}
      const elapsed = now - weeklyTs;
      weeklyResetRemainingMs = WEEKLY_CYCLE_MS - (elapsed % WEEKLY_CYCLE_MS);
    }
  }

  const hasWeeklyBucket = Boolean(weeklyBucket);
  const hasSessionBucket = Boolean(sessionBucket);
  const weeklyRem = getBucketRemaining(weeklyBucket, weeklyHasReset);

  const sessionTs = toEpochMs(sessionBucket?.resetAt);
  let sessionResetRemainingMs = Infinity;
  let sessionHasReset = false;

  if (sessionTs !== null) {
    if (sessionTs > now) {
      sessionResetRemainingMs = sessionTs - now;
    } else {
      // 5h session reset time has elapsed!
      // Only treat the 5h bucket as refilled to 100% if Weekly quota is NOT exhausted;
      // when Weekly is at 0%, Google keeps 5h locked at 0% across 5h window rollovers.
      sessionHasReset = !hasWeeklyBucket || weeklyRem.hasRemaining;
      try {
        QuotaService.getInstance().fetchQuotaForAccount(account.id, true).catch(() => {});
      } catch {}
      const elapsed = now - sessionTs;
      sessionResetRemainingMs = SESSION_CYCLE_MS - (elapsed % SESSION_CYCLE_MS);
    }
  }

  const modelTs = toEpochMs(modelBucket?.resetAt);
  const modelHasReset =
    modelTs !== null && modelTs <= now && (!hasWeeklyBucket || weeklyRem.hasRemaining);
  const modelRem = getBucketRemaining(modelBucket, modelHasReset);
  const sessionRem = getBucketRemaining(sessionBucket, sessionHasReset);

  // An account is only exhausted if:
  // - Its 5h session bucket is exhausted (cannot make calls in the current 5h window), OR
  // - It has no 5h session bucket and its weekly bucket is exhausted.
  // If weekly is 0% (or rounded down to 0% while used < total) but 5h still has quota,
  // keep the account active so the remaining 5h quota is not wasted.
  const isExhausted = modelBucket
    ? !modelRem.hasRemaining
    : hasSessionBucket
    ? !sessionRem.hasRemaining
    : hasWeeklyBucket
    ? !weeklyRem.hasRemaining
    : false;

  const weeklyHasPositivePct =
    hasWeeklyBucket &&
    weeklyRem.hasRemaining &&
    (weeklyHasReset || (weeklyBucket?.remainingPercentage ?? 100) > 0);

  // When weekly still has >0% quota, prioritize weekly reset window.
  // When weekly is at 0% (or rounded to 0% with tiny remainder) and 5h still has quota,
  // track the 5h session reset window so the leftover 5h quota is drained before it expires.
  const effectiveResetRemainingMs = weeklyHasPositivePct
    ? weeklyResetRemainingMs
    : hasSessionBucket && sessionRem.hasRemaining
    ? Math.min(weeklyResetRemainingMs, sessionResetRemainingMs)
    : Math.min(weeklyResetRemainingMs, sessionResetRemainingMs);

  const remainingPercentage =
    hasSessionBucket && sessionRem.hasRemaining && !weeklyHasPositivePct
      ? sessionRem.remainingPct
      : Math.min(weeklyRem.remainingPct, sessionRem.remainingPct);

  return {
    hasQuotaData: true,
    isExhausted,
    weeklyResetRemainingMs,
    sessionResetRemainingMs,
    effectiveResetRemainingMs,
    remainingPercentage,
  };
}

/**
 * Extract generic quota metrics for non-Antigravity providers that have cached quotas.
 */
export function getGenericQuotaMetrics(
  account: ProviderAccount,
  now: number = Date.now()
): GenericQuotaMetrics | null {
  const quotaResult = getAccountCachedQuotaResult(account);
  if (!quotaResult || !Array.isArray(quotaResult.quotas) || quotaResult.quotas.length === 0) {
    return null;
  }

  // Prioritize primary macro-period bucket (weekly / monthly) if available
  // e.g. Claude "Weekly (7d)", GitHub Copilot "monthly"
  const weeklyOrMonthly = quotaResult.quotas.find(
    (q) => /weekly|7d|7_day|month/i.test(q.label) && toEpochMs(q.resetAt) !== null
  );

  let targetBucket = weeklyOrMonthly;
  if (!targetBucket) {
    targetBucket = quotaResult.quotas.find((q) => toEpochMs(q.resetAt) !== null);
  }

  let minRemainingPct = 100;
  let anyExhausted = false;

  for (const bucket of quotaResult.quotas) {
    const bTs = toEpochMs(bucket.resetAt);
    const hasReset = bTs !== null && bTs <= now;
    const rem = getBucketRemaining(bucket, hasReset);
    if (!rem.hasRemaining) anyExhausted = true;
    if (rem.remainingPct < minRemainingPct) minRemainingPct = rem.remainingPct;
  }

  const ts = toEpochMs(targetBucket?.resetAt);
  if (ts === null && minRemainingPct === 100) return null;

  let resetRemainingMs = Infinity;
  if (ts !== null) {
    if (ts > now) {
      resetRemainingMs = ts - now;
    } else {
      try {
        QuotaService.getInstance().fetchQuotaForAccount(account.id, true).catch(() => {});
      } catch {}
      const isMonthly = /month/i.test(targetBucket?.label || "");
      const isWeekly = /weekly|7d|7_day/i.test(targetBucket?.label || "");
      const isSession = /session|5h/i.test(targetBucket?.label || "");

      const cycleMs = isMonthly
        ? 30 * 86400 * 1000
        : isWeekly
        ? 7 * 86400 * 1000
        : isSession
        ? 5 * 3600 * 1000
        : 24 * 3600 * 1000;

      const elapsed = now - ts;
      resetRemainingMs = cycleMs - (elapsed % cycleMs);
    }
  }

  return {
    hasQuotaData: true,
    isExhausted: anyExhausted,
    resetRemainingMs,
    remainingPercentage: minRemainingPct,
  };
}

/**
 * Compare two accounts under the 'earliest-reset' strategy.
 * For Antigravity: prioritizes accounts whose Weekly quota resets sooner (rather than 5h session).
 */
export function compareAccountsEarliestReset(
  a: ProviderAccount,
  b: ProviderAccount,
  providerId: string,
  targetModel?: string,
  now: number = Date.now()
): number {
  // 1. Cooldown manager check (accounts recovering from 429 rate limit)
  const cdA = cooldownManager.getCooldownRemainingMs(a.id);
  const cdB = cooldownManager.getCooldownRemainingMs(b.id);
  if (cdA !== cdB) {
    return cdA - cdB;
  }

  const pId = providerId.toLowerCase();
  const isAntigravity = pId === "antigravity" || pId === "agy";

  if (isAntigravity) {
    const mA = getAntigravityMetrics(a, targetModel, now);
    const mB = getAntigravityMetrics(b, targetModel, now);

    if (mA.hasQuotaData && mB.hasQuotaData) {
      // 2a. Exhausted accounts (0% quota) are deprioritized behind active accounts
      if (!mA.isExhausted && mB.isExhausted) return -1;
      if (mA.isExhausted && !mB.isExhausted) return 1;

      // 2b. Both are NOT exhausted:
      // KEY PRINCIPLE: Prioritize the account whose active quota window resets sooner!
      // Normally this is the Weekly reset window; when Weekly is at 0% (or rounded to 0%)
      // and 5h still has remaining quota, effectiveResetRemainingMs tracks the 5h reset window
      // so leftover 5h quota is consumed before expiring.
      if (!mA.isExhausted && !mB.isExhausted) {
        if (mA.effectiveResetRemainingMs !== mB.effectiveResetRemainingMs) {
          return mA.effectiveResetRemainingMs - mB.effectiveResetRemainingMs;
        }

        // Secondary tie-breaker: weekly reset time, then 5h session reset time
        if (mA.weeklyResetRemainingMs !== mB.weeklyResetRemainingMs) {
          return mA.weeklyResetRemainingMs - mB.weeklyResetRemainingMs;
        }

        if (mA.sessionResetRemainingMs !== mB.sessionResetRemainingMs) {
          return mA.sessionResetRemainingMs - mB.sessionResetRemainingMs;
        }

        // Tertiary tie-breaker: remaining quota percentage (higher percentage first)
        if (mA.remainingPercentage !== mB.remainingPercentage) {
          return mB.remainingPercentage - mA.remainingPercentage;
        }
      } else {
        // Both ARE exhausted: pick whichever will recover soonest
        const recoveryA = Math.min(mA.weeklyResetRemainingMs, mA.sessionResetRemainingMs);
        const recoveryB = Math.min(mB.weeklyResetRemainingMs, mB.sessionResetRemainingMs);
        if (recoveryA !== recoveryB) {
          return recoveryA - recoveryB;
        }
      }
    } else if (mA.hasQuotaData && !mB.hasQuotaData) {
      return mA.isExhausted ? 1 : -1;
    } else if (!mA.hasQuotaData && mB.hasQuotaData) {
      return mB.isExhausted ? -1 : 1;
    }
  } else {
    // Generic provider cached quota comparison
    const gA = getGenericQuotaMetrics(a, now);
    const gB = getGenericQuotaMetrics(b, now);

    if (gA && gB) {
      if (!gA.isExhausted && gB.isExhausted) return -1;
      if (gA.isExhausted && !gB.isExhausted) return 1;

      if (gA.resetRemainingMs !== gB.resetRemainingMs) {
        return gA.resetRemainingMs - gB.resetRemainingMs;
      }
    } else if (gA && !gB) {
      return gA.isExhausted ? 1 : -1;
    } else if (!gA && gB) {
      return gB.isExhausted ? -1 : 1;
    }
  }

  // 3. Fallback tie-breakers: least rateLimitHits, then deterministic sortOrder / id
  // (Avoids lastUsedAt tie-breaker which causes turn-by-turn rotation when accounts are tied at 100%)
  if (a.rateLimitHits !== b.rateLimitHits) {
    return a.rateLimitHits - b.rateLimitHits;
  }
  const sortDiff = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
  if (sortDiff !== 0) {
    return sortDiff;
  }
  return a.id.localeCompare(b.id);
}

/**
 * Compute the active reset epoch timestamp (ms) for an account, used to detect
 * cycle rollovers while maintaining short-TTL prompt cache stickiness.
 */
export function getEffectiveResetAtMs(
  account: ProviderAccount,
  providerId: string,
  targetModel?: string,
  now: number = Date.now()
): number | null {
  const pId = providerId.toLowerCase();
  if (pId === "antigravity" || pId === "agy") {
    const m = getAntigravityMetrics(account, targetModel, now);
    if (m.hasQuotaData && Number.isFinite(m.effectiveResetRemainingMs)) {
      return now + m.effectiveResetRemainingMs;
    }
    return null;
  }
  const g = getGenericQuotaMetrics(account, now);
  if (g && Number.isFinite(g.resetRemainingMs)) {
    return now + g.resetRemainingMs;
  }
  return null;
}
