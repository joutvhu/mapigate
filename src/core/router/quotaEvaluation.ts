import type { ProviderAccount } from "../../shared/types/index.js";
import type { AccountQuotaResult, NormalizedQuotaItem } from "../usage/types.js";
import type { ProviderQuotaEvaluation, QuotaEvaluationContext } from "../../providers/core/types.js";

const MIN_EFFECTIVE_HOURS = 0.25;
const MACRO_CONSERVE_THRESHOLD_PCT = 25;

export function getBucketRemaining(
  bucket: NormalizedQuotaItem | undefined,
  hasReset: boolean = false
): { remainingPct: number; hasRemaining: boolean } {
  if (!bucket || hasReset) {
    return { remainingPct: 100, hasRemaining: true };
  }
  const pct = bucket.remainingPercentage ?? 100;
  if (pct > 0) {
    if (
      typeof bucket.total === "number" &&
      bucket.total > 0 &&
      typeof bucket.used === "number" &&
      !(bucket.used === 0 && pct < 100)
    ) {
      const exactPct = Math.max(
        0,
        Math.min(100, ((bucket.total - bucket.used) / bucket.total) * 100)
      );
      if (Math.abs(exactPct - pct) <= 1) {
        return { remainingPct: exactPct, hasRemaining: exactPct > 0 };
      }
    }
    return { remainingPct: pct, hasRemaining: true };
  }
  if (
    typeof bucket.total === "number" &&
    bucket.total > 0 &&
    typeof bucket.used === "number" &&
    bucket.used < bucket.total
  ) {
    const exactPct = Math.max(
      0,
      Math.min(100, ((bucket.total - bucket.used) / bucket.total) * 100)
    );
    return { remainingPct: exactPct, hasRemaining: exactPct > 0 };
  }
  return { remainingPct: 0, hasRemaining: false };
}

export function toEpochMs(val: unknown): number | null {
  if (typeof val === "number" && !Number.isNaN(val)) return val;
  if (typeof val === "string") {
    const parsed = Date.parse(val);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

export function inferCycleHours(
  label: string,
  resetRemainingMs: number,
  fallbackHours?: number,
  defaultCycleHours?: (label: string, resetRemainingMs: number) => number | undefined
): number {
  if (fallbackHours && fallbackHours > 0) return fallbackHours;
  if (/5h|session/i.test(label)) return 5;
  if (/daily|24h|1d/i.test(label)) return 24;
  if (/weekly|7d|7_day/i.test(label)) return 168;
  if (/month/i.test(label)) return 720;

  const providerFallback = defaultCycleHours?.(label, resetRemainingMs);
  if (providerFallback && providerFallback > 0) return providerFallback;

  if (Number.isFinite(resetRemainingMs)) {
    if (resetRemainingMs > 7 * 86400 * 1000) return 720;
    if (resetRemainingMs > 86400 * 1000) return 168;
    if (resetRemainingMs > 5 * 3600 * 1000) return 24;
    return 5;
  }
  return 24;
}

export function isAuxiliaryGrantBucket(label: string): boolean {
  return /^(instant reset credits|prepaid balance|wallet balance)$/i.test(label.trim());
}

export function isAdditiveTrialOrBonusBucket(q: NormalizedQuotaItem): boolean {
  return /\(free trial\)|^bonus pack\b/i.test(q.label);
}

export function isBucketAvailableNow(q: NormalizedQuotaItem, now: number): boolean {
  const ts = toEpochMs(q.resetAt);
  if (q.recurring === false && ts !== null && ts <= now) {
    return false;
  }
  const hasReset = q.recurring !== false && ts !== null && ts <= now;
  return getBucketRemaining(q, hasReset).hasRemaining;
}

export function filterBaseQuotaBuckets(
  quotas: NormalizedQuotaItem[],
  now: number = Date.now(),
  targetModel?: string
): NormalizedQuotaItem[] {
  let constrained = quotas.filter((q) => !q.unlimited && !isAuxiliaryGrantBucket(q.label));
  if (constrained.length === 0) return [];

  const activeBonusOrTrial = constrained.filter(
    (q) => isAdditiveTrialOrBonusBucket(q) && isBucketAvailableNow(q, now)
  );
  if (activeBonusOrTrial.length > 0) {
    const nonExhausted = constrained.filter((q) => isBucketAvailableNow(q, now));
    if (nonExhausted.length > 0) {
      constrained = nonExhausted;
    }
  } else {
    const recurringOnly = constrained.filter((q) => q.recurring !== false);
    if (recurringOnly.length > 0) {
      constrained = recurringOnly;
    }
  }

  const modelLower = (targetModel || "").toLowerCase();
  const hasPrimaryWeekly = constrained.some((q) => /^weekly\s*\(7d\)$/i.test(q.label));
  const hasPrimarySessionOrWeekly = constrained.some((q) =>
    /^(session\s*\(5h\)|weekly\s*\(7d\))$/i.test(q.label)
  );

  const filtered = constrained.filter((q) => {
    const labelLower = q.label.toLowerCase();
    if (
      hasPrimarySessionOrWeekly &&
      (/review/i.test(labelLower) || (/spark/i.test(labelLower) && !modelLower.includes("spark")))
    ) {
      return false;
    }
    const scopedMatch = labelLower.match(/^weekly\s+([a-z0-9._-]+)\s*\(7d\)$/i);
    if (scopedMatch && hasPrimaryWeekly && modelLower) {
      return modelLower.includes(scopedMatch[1]);
    }
    return true;
  });

  return filtered.length > 0 ? filtered : constrained;
}

export function parseCachedQuotasFromAccount(account: ProviderAccount): AccountQuotaResult | null {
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

export function evaluateBuckets(
  buckets: Array<{ bucket: NormalizedQuotaItem; cycleHours?: number }>,
  accountId: string,
  now: number,
  options?: {
    capSessionByMacro?: boolean;
    defaultCycleHours?: (label: string, resetRemainingMs: number) => number | undefined;
    onStaleResetDetected?: (accountId: string) => void;
  }
): {
  burnPressure: number;
  activeBucketsCount: number;
  sleepingBucketsCount: number;
  minResetRemainingMs: number;
  anyBucketExhausted: boolean;
  minRemainingPct: number;
} {
  const capSessionByMacro = Boolean(options?.capSessionByMacro);
  let maxBurnPressure = 0;
  let activeBucketsCount = 0;
  let sleepingBucketsCount = 0;
  let minResetRemainingMs = Infinity;
  let anyBucketExhausted = false;
  let minRemainingPct = 100;
  let macroCapPct = 100;
  let macroExhausted = false;

  for (const { bucket } of buckets) {
    if (/weekly|7d|7_day|month/i.test(bucket.label)) {
      const isRecurring = bucket.recurring !== false;
      const ts = toEpochMs(bucket.resetAt);
      const hasReset = isRecurring && ts !== null && ts <= now;
      const { remainingPct, hasRemaining } = getBucketRemaining(bucket, hasReset);
      if (!hasRemaining || (!isRecurring && ts !== null && ts <= now)) {
        macroExhausted = true;
      }
      if (capSessionByMacro && remainingPct < macroCapPct) {
        macroCapPct = remainingPct;
      }
    }
  }

  for (const { bucket, cycleHours: explicitCycleHours } of buckets) {
    const isRecurring = bucket.recurring !== false;
    const ts = toEpochMs(bucket.resetAt);
    const cycleHint =
      explicitCycleHours ??
      inferCycleHours(bucket.label, Infinity, undefined, options?.defaultCycleHours);
    const allowElapsedRefill = !(macroExhausted && cycleHint < 168);
    const hasReset = isRecurring && ts !== null && ts <= now && allowElapsedRefill;
    const isExpiredOneTime = !isRecurring && ts !== null && ts <= now;
    const { remainingPct, hasRemaining } = getBucketRemaining(bucket, hasReset);

    if (remainingPct < minRemainingPct) {
      minRemainingPct = remainingPct;
    }
    if (!hasRemaining || isExpiredOneTime) {
      anyBucketExhausted = true;
    }

    if (ts === null) {
      if (isRecurring && remainingPct >= 99.9) {
        sleepingBucketsCount++;
      }
      continue;
    }

    activeBucketsCount++;
    let resetRemainingMs: number;
    let cycleHours: number;

    if (ts > now) {
      resetRemainingMs = ts - now;
      cycleHours = inferCycleHours(
        bucket.label,
        resetRemainingMs,
        explicitCycleHours,
        options?.defaultCycleHours
      );
    } else if (!isRecurring) {
      resetRemainingMs = 0;
      cycleHours = inferCycleHours(
        bucket.label,
        Infinity,
        explicitCycleHours,
        options?.defaultCycleHours
      );
    } else {
      options?.onStaleResetDetected?.(accountId);
      cycleHours = inferCycleHours(
        bucket.label,
        Infinity,
        explicitCycleHours,
        options?.defaultCycleHours
      );
      const cycleMs = cycleHours * 3600 * 1000;
      const elapsed = now - ts;
      resetRemainingMs = cycleMs - (elapsed % cycleMs);
    }

    if (resetRemainingMs < minResetRemainingMs) {
      minResetRemainingMs = resetRemainingMs;
    }

    const effectivePct =
      capSessionByMacro && cycleHours < 168 && macroCapPct < MACRO_CONSERVE_THRESHOLD_PCT
        ? Math.min(remainingPct, macroCapPct)
        : remainingPct;

    if (effectivePct > 0 && Number.isFinite(resetRemainingMs)) {
      const hoursRemaining = Math.max(resetRemainingMs / 3600000, MIN_EFFECTIVE_HOURS);
      const pressure = (effectivePct / 100) * (cycleHours / hoursRemaining);
      if (pressure > maxBurnPressure) {
        maxBurnPressure = pressure;
      }
    }
  }

  return {
    burnPressure: maxBurnPressure,
    activeBucketsCount,
    sleepingBucketsCount,
    minResetRemainingMs,
    anyBucketExhausted,
    minRemainingPct,
  };
}

export function evaluateGenericAccountQuota(
  ctx: QuotaEvaluationContext,
  hooks?: {
    filterRelevantBuckets?: (
      quotas: NormalizedQuotaItem[],
      targetModel?: string,
      now?: number
    ) => NormalizedQuotaItem[];
    getDefaultCycleHours?: (label: string, resetRemainingMs: number) => number | undefined;
  }
): ProviderQuotaEvaluation {
  const { account, quotas, targetModel, now, isLocallyWoken, onStaleResetDetected } = ctx;
  if (!Array.isArray(quotas) || quotas.length === 0) {
    return {
      hasQuotaData: false,
      isExhausted: false,
      effectiveResetRemainingMs: Infinity,
      remainingPercentage: 100,
      burnPressure: 0,
      isFullySleeping: false,
    };
  }

  const relevant = hooks?.filterRelevantBuckets
    ? hooks.filterRelevantBuckets(quotas, targetModel, now)
    : filterBaseQuotaBuckets(quotas, now, targetModel);

  if (relevant.length === 0) {
    return {
      hasQuotaData: false,
      isExhausted: false,
      effectiveResetRemainingMs: Infinity,
      remainingPercentage: 100,
      burnPressure: 0,
      isFullySleeping: false,
    };
  }

  const evalRes = evaluateBuckets(
    relevant.map((bucket) => ({ bucket })),
    account.id,
    now,
    {
      capSessionByMacro: true,
      defaultCycleHours: hooks?.getDefaultCycleHours,
      onStaleResetDetected,
    }
  );

  // Earliest-reset primary window prefers macro-period (weekly/monthly) if present
  const macroBucket = relevant.find(
    (q) => /weekly|7d|7_day|month/i.test(q.label) && toEpochMs(q.resetAt) !== null
  );
  const primaryBucket = macroBucket || relevant.find((q) => toEpochMs(q.resetAt) !== null);
  let effectiveResetRemainingMs = evalRes.minResetRemainingMs;
  const primaryTs = toEpochMs(primaryBucket?.resetAt);
  if (primaryBucket && primaryTs !== null) {
    if (primaryTs > now) {
      effectiveResetRemainingMs = primaryTs - now;
    } else if (primaryBucket.recurring === false) {
      effectiveResetRemainingMs = 0;
    } else {
      const cycleHours = inferCycleHours(
        primaryBucket.label,
        Infinity,
        undefined,
        hooks?.getDefaultCycleHours
      );
      const cycleMs = cycleHours * 3600 * 1000;
      effectiveResetRemainingMs = cycleMs - ((now - primaryTs) % cycleMs);
    }
  }

  const isExhausted = evalRes.anyBucketExhausted;
  const isFullySleeping =
    !isExhausted &&
    evalRes.activeBucketsCount === 0 &&
    evalRes.sleepingBucketsCount > 0 &&
    !isLocallyWoken;

  const burnPressure = isExhausted
    ? 0
    : isLocallyWoken && evalRes.activeBucketsCount === 0 && evalRes.sleepingBucketsCount > 0
    ? 0.98
    : evalRes.burnPressure;

  return {
    hasQuotaData: true,
    isExhausted,
    effectiveResetRemainingMs,
    remainingPercentage: evalRes.minRemainingPct,
    burnPressure,
    isFullySleeping,
  };
}
