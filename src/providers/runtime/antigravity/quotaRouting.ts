import type { ProviderAccount } from "../../../shared/types/index.js";
import type { NormalizedQuotaItem, RawQuotaBucket } from "../../../core/usage/types.js";
import type { ProviderQuotaEvaluation, QuotaEvaluationContext } from "../../core/types.js";
import {
  evaluateBuckets,
  getBucketRemaining,
  parseCachedQuotasFromAccount,
  toEpochMs,
} from "../../../core/router/quotaEvaluation.js";

const ALLOWED_ANTIGRAVITY_KEYS = new Set([
  "gemini_session",
  "gemini_weekly",
  "claude_gpt_session",
  "claude_gpt_weekly",
]);

const ALLOWED_ANTIGRAVITY_LABELS = new Set([
  "gemini (5h)",
  "gemini (weekly)",
  "claude & gpt (5h)",
  "claude & gpt (weekly)",
]);

export function isAllowedAntigravityQuotaEntry(key: string, bucket: RawQuotaBucket): boolean {
  const lowerKey = key.toLowerCase();
  if (lowerKey.startsWith("model:") || ALLOWED_ANTIGRAVITY_KEYS.has(lowerKey)) {
    return true;
  }
  return ALLOWED_ANTIGRAVITY_LABELS.has((bucket.displayName || "").toLowerCase());
}

export function getAntigravityWakeUpScopeKey(targetModel?: string): string {
  if (targetModel && /claude|gpt/i.test(targetModel)) return "claude_gpt";
  if (targetModel && /gemini/i.test(targetModel)) return "gemini";
  return "default";
}

export function getAntigravityTargetBuckets(
  quotas: NormalizedQuotaItem[],
  targetModel?: string
): { weeklyBucket?: NormalizedQuotaItem; sessionBucket?: NormalizedQuotaItem } {
  const isClaudeGptModel = Boolean(targetModel && /claude|gpt/i.test(targetModel));
  const isGeminiModel = Boolean(targetModel && /gemini/i.test(targetModel));

  let weeklyBucket: NormalizedQuotaItem | undefined;
  let sessionBucket: NormalizedQuotaItem | undefined;

  if (isClaudeGptModel) {
    weeklyBucket = quotas.find((q) => /claude|gpt/i.test(q.label) && /weekly/i.test(q.label));
    sessionBucket = quotas.find(
      (q) => /claude|gpt/i.test(q.label) && /5h|session|daily/i.test(q.label)
    );
  } else if (isGeminiModel) {
    weeklyBucket = quotas.find(
      (q) => /gemini/i.test(q.label) && /weekly/i.test(q.label)
    );
    sessionBucket = quotas.find(
      (q) =>
        /gemini/i.test(q.label) &&
        /5h|session|daily/i.test(q.label)
    );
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
    sessionBucket =
      sessionBuckets.find((q) => getBucketRemaining(q).hasRemaining) ?? sessionBuckets[0];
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

export interface AntigravityQuotaMetrics {
  hasQuotaData: boolean;
  isExhausted: boolean;
  weeklyResetRemainingMs: number;
  sessionResetRemainingMs: number;
  effectiveResetRemainingMs: number;
  remainingPercentage: number;
}

export function computeAntigravityMetrics(
  account: ProviderAccount,
  quotas: NormalizedQuotaItem[],
  targetModel?: string,
  now: number = Date.now(),
  onStaleResetDetected?: (accountId: string) => void
): AntigravityQuotaMetrics {
  if (!Array.isArray(quotas) || quotas.length === 0) {
    return {
      hasQuotaData: false,
      isExhausted: false,
      weeklyResetRemainingMs: Infinity,
      sessionResetRemainingMs: Infinity,
      effectiveResetRemainingMs: Infinity,
      remainingPercentage: 100,
    };
  }

  const { weeklyBucket, sessionBucket } = getAntigravityTargetBuckets(quotas, targetModel);
  const modelBucket = findAntigravityModelBucket(quotas, targetModel);

  const WEEKLY_CYCLE_MS = 7 * 86400 * 1000;
  const SESSION_CYCLE_MS = 5 * 3600 * 1000;

  const weeklyTs = toEpochMs(weeklyBucket?.resetAt);
  let weeklyResetRemainingMs = Infinity;
  let weeklyHasReset = false;

  if (weeklyTs !== null) {
    if (weeklyTs > now) {
      weeklyResetRemainingMs = weeklyTs - now;
    } else {
      weeklyHasReset = true;
      onStaleResetDetected?.(account.id);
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
      sessionHasReset = !hasWeeklyBucket || weeklyRem.hasRemaining;
      onStaleResetDetected?.(account.id);
      const elapsed = now - sessionTs;
      sessionResetRemainingMs = SESSION_CYCLE_MS - (elapsed % SESSION_CYCLE_MS);
    }
  }

  const modelTs = toEpochMs(modelBucket?.resetAt);
  const modelHasReset =
    modelTs !== null && modelTs <= now && (!hasWeeklyBucket || weeklyRem.hasRemaining);
  const modelRem = getBucketRemaining(modelBucket, modelHasReset);
  const sessionRem = getBucketRemaining(sessionBucket, sessionHasReset);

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

export function getAntigravityMetrics(
  account: ProviderAccount,
  targetModel?: string,
  now: number = Date.now(),
  onStaleResetDetected?: (accountId: string) => void
): AntigravityQuotaMetrics {
  const parsed = parseCachedQuotasFromAccount(account);
  return computeAntigravityMetrics(
    account,
    parsed?.quotas || [],
    targetModel,
    now,
    onStaleResetDetected
  );
}

export function evaluateAntigravityAccountQuota(
  ctx: QuotaEvaluationContext
): ProviderQuotaEvaluation {
  const { account, quotas, targetModel, now, isLocallyWoken, onStaleResetDetected } = ctx;
  const agMetrics = computeAntigravityMetrics(
    account,
    quotas,
    targetModel,
    now,
    onStaleResetDetected
  );
  if (!agMetrics.hasQuotaData) {
    return {
      hasQuotaData: false,
      isExhausted: false,
      effectiveResetRemainingMs: Infinity,
      remainingPercentage: 100,
      burnPressure: 0,
      isFullySleeping: false,
    };
  }

  const { weeklyBucket, sessionBucket } = getAntigravityTargetBuckets(quotas, targetModel);
  const weeklyTs = toEpochMs(weeklyBucket?.resetAt);
  const weeklyHasReset =
    Boolean(weeklyBucket) && weeklyBucket?.recurring !== false && weeklyTs !== null && weeklyTs <= now;
  const weeklyRem = getBucketRemaining(weeklyBucket, weeklyHasReset);
  const weeklyHasPositivePct =
    Boolean(weeklyBucket) &&
    weeklyRem.hasRemaining &&
    (weeklyHasReset || (weeklyBucket?.remainingPercentage ?? 100) > 0);

  const taggedBuckets: Array<{ bucket: NormalizedQuotaItem; cycleHours?: number }> = [];
  if (weeklyBucket && weeklyHasPositivePct) {
    // Weekly-first: prevent 5h session bucket from inflating burnPressure or blocking sleeping Weekly 100% wake-ups
    taggedBuckets.push({ bucket: weeklyBucket, cycleHours: 168 });
  } else if (sessionBucket) {
    // Fallback to 5h bucket only when Weekly is exhausted (0%) or absent
    taggedBuckets.push({ bucket: sessionBucket, cycleHours: 5 });
  } else if (weeklyBucket) {
    taggedBuckets.push({ bucket: weeklyBucket, cycleHours: 168 });
  } else {
    for (const q of quotas) taggedBuckets.push({ bucket: q });
  }

  const evalRes = evaluateBuckets(taggedBuckets, account.id, now, {
    capSessionByMacro: false,
    onStaleResetDetected,
  });

  const isWeeklyFull =
    Boolean(weeklyBucket) && weeklyHasPositivePct && weeklyRem.remainingPct >= 99.9;

  const isFullySleeping =
    !agMetrics.isExhausted &&
    !isLocallyWoken &&
    ((evalRes.activeBucketsCount === 0 && evalRes.sleepingBucketsCount > 0) || isWeeklyFull);

  const burnPressure = agMetrics.isExhausted
    ? 0
    : isLocallyWoken && evalRes.activeBucketsCount === 0 && evalRes.sleepingBucketsCount > 0
    ? 0.98
    : evalRes.burnPressure;

  const effectiveResetRemainingMs = Number.isFinite(agMetrics.effectiveResetRemainingMs)
    ? agMetrics.effectiveResetRemainingMs
    : evalRes.minResetRemainingMs;

  return {
    hasQuotaData: true,
    isExhausted: agMetrics.isExhausted,
    effectiveResetRemainingMs,
    secondaryResetRemainingMs: agMetrics.weeklyResetRemainingMs,
    tertiaryResetRemainingMs: agMetrics.sessionResetRemainingMs,
    remainingPercentage: agMetrics.remainingPercentage,
    burnPressure,
    isFullySleeping,
  };
}
