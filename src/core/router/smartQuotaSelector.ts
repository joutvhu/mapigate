import type { ProviderAccount } from "../../shared/types/index.js";
import type { NormalizedQuotaItem } from "../usage/types.js";
import { QuotaService } from "../usage/quotaService.js";
import { cooldownManager } from "../resilience/index.js";
import { pickAffinityAccount } from "../caching/promptCacheAffinity.js";
import { getRegistryProvider } from "../../shared/constants/providerRegistry.js";
import {
  getAccountCachedQuotaResult,
  getAntigravityMetrics,
  getAntigravityTargetBuckets,
  getBucketRemaining,
  toEpochMs,
} from "./earliestResetComparator.js";

function normalizeProviderId(providerId: string): string {
  const reg = getRegistryProvider(providerId);
  const resolved = (reg?.id || providerId).toLowerCase();
  return resolved === "agy" ? "antigravity" : resolved;
}

function getWakeUpProviderKey(providerId: string, targetTag?: string): string {
  const base = normalizeProviderId(providerId);
  const cleanTag = targetTag?.trim().toLowerCase();
  return cleanTag ? `${base}[${cleanTag}]` : base;
}

export const URGENT_BURN_PRESSURE_THRESHOLD = 1.5;
export const LOCAL_WOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const WAKE_UP_COOLDOWN_MS = 120 * 1000; // 2 minutes anti-burst guard
const MIN_EFFECTIVE_HOURS = 0.25; // 15 minutes floor to prevent division spikes
const MACRO_CONSERVE_THRESHOLD_PCT = 25; // Only cap 5h pressure when macro (weekly/monthly) drops below ~1 session's share

export interface AccountQuotaProfile {
  hasQuotaData: boolean;
  isExhausted: boolean;
  burnPressure: number;
  isFullySleeping: boolean;
  minResetRemainingMs: number;
}

function inferCycleHours(
  providerId: string,
  label: string,
  resetRemainingMs: number,
  fallbackHours?: number
): number {
  if (fallbackHours && fallbackHours > 0) return fallbackHours;
  if (/5h|session/i.test(label)) return 5;
  if (/daily|24h|1d/i.test(label)) return 24;
  if (/weekly|7d|7_day/i.test(label)) return 168;
  if (/month/i.test(label)) return 720;

  const pId = normalizeProviderId(providerId);
  if (pId === "github" || pId === "copilot") {
    return 720;
  }

  if (Number.isFinite(resetRemainingMs)) {
    if (resetRemainingMs > 7 * 86400 * 1000) return 720;
    if (resetRemainingMs > 86400 * 1000) return 168;
    if (resetRemainingMs > 5 * 3600 * 1000) return 24;
    return 5;
  }
  return 24;
}

function isAuxiliaryGrantBucket(label: string): boolean {
  return /^(instant reset credits|prepaid balance|wallet balance)$/i.test(label.trim());
}

function isAdditiveTrialOrBonusBucket(q: NormalizedQuotaItem): boolean {
  return /\(free trial\)|^bonus pack\b/i.test(q.label);
}

function isBucketAvailableNow(q: NormalizedQuotaItem, now: number): boolean {
  const ts = toEpochMs(q.resetAt);
  if (q.recurring === false && ts !== null && ts <= now) {
    return false;
  }
  const hasReset = q.recurring !== false && ts !== null && ts <= now;
  return getBucketRemaining(q, hasReset).hasRemaining;
}

function filterRelevantGenericBuckets(
  quotas: NormalizedQuotaItem[],
  targetModel?: string,
  now: number = Date.now()
): NormalizedQuotaItem[] {
  let constrained = quotas.filter((q) => !q.unlimited && !isAuxiliaryGrantBucket(q.label));
  if (constrained.length === 0) return [];

  // If an additive Free Trial or Bonus Pack bucket still has remaining quota,
  // don't let an exhausted base bucket (e.g. Kiro Credits 0/50) mark the account exhausted.
  const activeBonusOrTrial = constrained.filter(
    (q) => isAdditiveTrialOrBonusBucket(q) && isBucketAvailableNow(q, now)
  );
  if (activeBonusOrTrial.length > 0) {
    const nonExhausted = constrained.filter((q) => isBucketAvailableNow(q, now));
    if (nonExhausted.length > 0) {
      constrained = nonExhausted;
    }
  } else {
    // If all non-recurring trial/bonus buckets are expired/empty and recurring buckets exist, prefer recurring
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
    // Skip Codex review/spark auxiliary buckets unless specifically requesting spark
    if (hasPrimarySessionOrWeekly && (/review/i.test(labelLower) || (/spark/i.test(labelLower) && !modelLower.includes("spark")))) {
      return false;
    }
    // Skip model-scoped weekly buckets (e.g. "Weekly SONNET (7d)") when they don't match targetModel
    const scopedMatch = labelLower.match(/^weekly\s+([a-z0-9._-]+)\s*\(7d\)$/i);
    if (scopedMatch && hasPrimaryWeekly && modelLower) {
      const scopeModel = scopedMatch[1];
      if (!modelLower.includes(scopeModel)) {
        return false;
      }
    }
    return true;
  });

  return filtered.length > 0 ? filtered : constrained;
}

function getWakeUpAccountKey(accountId: string, providerId?: string, targetModel?: string): string {
  const pId = providerId ? normalizeProviderId(providerId) : "";
  if (pId === "antigravity" || pId === "agy") {
    if (targetModel && /argon/i.test(targetModel)) return `${accountId}:argon`;
    if (targetModel && /claude|gpt/i.test(targetModel)) return `${accountId}:claude_gpt`;
    if (targetModel && /gemini/i.test(targetModel)) return `${accountId}:gemini`;
    return `${accountId}:default`;
  }
  return accountId;
}

function evaluateBuckets(
  buckets: Array<{ bucket: NormalizedQuotaItem; cycleHours?: number }>,
  accountId: string,
  providerId: string,
  now: number,
  capSessionByMacro: boolean = false
): {
  burnPressure: number;
  activeBucketsCount: number;
  sleepingBucketsCount: number;
  minResetRemainingMs: number;
  anyBucketExhausted: boolean;
} {
  let maxBurnPressure = 0;
  let activeBucketsCount = 0;
  let sleepingBucketsCount = 0;
  let minResetRemainingMs = Infinity;
  let anyBucketExhausted = false;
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
    const cycleHint = explicitCycleHours ?? inferCycleHours(providerId, bucket.label, Infinity);
    const allowElapsedRefill = !(macroExhausted && cycleHint < 168);
    const hasReset = isRecurring && ts !== null && ts <= now && allowElapsedRefill;
    const isExpiredOneTime = !isRecurring && ts !== null && ts <= now;
    const { remainingPct, hasRemaining } = getBucketRemaining(bucket, hasReset);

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
      cycleHours = inferCycleHours(providerId, bucket.label, resetRemainingMs, explicitCycleHours);
    } else if (!isRecurring) {
      resetRemainingMs = 0;
      cycleHours = inferCycleHours(providerId, bucket.label, Infinity, explicitCycleHours);
    } else {
      try {
        QuotaService.getInstance().fetchQuotaForAccount(accountId, true).catch(() => {});
      } catch {}
      cycleHours = inferCycleHours(providerId, bucket.label, Infinity, explicitCycleHours);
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
  };
}

/**
 * SmartQuotaSelector balances Prompt Cache preservation, waste-risk urgency,
 * and anti-burst natural clock wake-up for sleeping 100% accounts.
 */
export class SmartQuotaSelector {
  private static localWokenAt: Map<string, number> = new Map();
  private static lastProviderWakeUpAt: Map<string, number> = new Map();

  public static clear(providerId?: string, targetTag?: string): void {
    if (providerId) {
      if (targetTag) {
        this.lastProviderWakeUpAt.delete(getWakeUpProviderKey(providerId, targetTag));
      } else {
        const base = normalizeProviderId(providerId);
        this.lastProviderWakeUpAt.delete(base);
        for (const key of this.lastProviderWakeUpAt.keys()) {
          if (key.startsWith(`${base}[`)) {
            this.lastProviderWakeUpAt.delete(key);
          }
        }
      }
    } else {
      this.localWokenAt.clear();
      this.lastProviderWakeUpAt.clear();
    }
  }

  public static isLocallyWoken(
    accountId: string,
    now: number = Date.now(),
    providerId?: string,
    targetModel?: string
  ): boolean {
    const key = getWakeUpAccountKey(accountId, providerId, targetModel);
    const ts = this.localWokenAt.get(key);
    if (ts === undefined) return false;
    if (now - ts >= LOCAL_WOKEN_TTL_MS) {
      this.localWokenAt.delete(key);
      return false;
    }
    return true;
  }

  public static markLocallyWoken(
    accountId: string,
    providerId: string,
    now: number = Date.now(),
    recordProviderCooldown: boolean = true,
    targetModel?: string,
    targetTag?: string
  ): void {
    const key = getWakeUpAccountKey(accountId, providerId, targetModel);
    this.localWokenAt.set(key, now);
    if (recordProviderCooldown) {
      this.lastProviderWakeUpAt.set(getWakeUpProviderKey(providerId, targetTag), now);
    }
  }

  public static inspectAccountQuota(
    account: ProviderAccount,
    providerId: string,
    targetModel?: string,
    now: number = Date.now()
  ): AccountQuotaProfile {
    const quotaResult = getAccountCachedQuotaResult(account);
    if (!quotaResult || !Array.isArray(quotaResult.quotas) || quotaResult.quotas.length === 0) {
      return {
        hasQuotaData: false,
        isExhausted: false,
        burnPressure: 0,
        isFullySleeping: false,
        minResetRemainingMs: Infinity,
      };
    }

    const pId = normalizeProviderId(providerId);
    const isAntigravity = pId === "antigravity" || pId === "agy";
    const locallyWoken = this.isLocallyWoken(account.id, now, providerId, targetModel);

    if (isAntigravity) {
      const agMetrics = getAntigravityMetrics(account, targetModel, now);
      const { weeklyBucket, sessionBucket } = getAntigravityTargetBuckets(
        quotaResult.quotas,
        targetModel
      );

      const taggedBuckets: Array<{ bucket: NormalizedQuotaItem; cycleHours?: number }> = [];
      if (weeklyBucket) taggedBuckets.push({ bucket: weeklyBucket, cycleHours: 168 });
      if (sessionBucket) taggedBuckets.push({ bucket: sessionBucket, cycleHours: 5 });
      if (taggedBuckets.length === 0) {
        for (const q of quotaResult.quotas) taggedBuckets.push({ bucket: q });
      }

      const evalRes = evaluateBuckets(taggedBuckets, account.id, providerId, now, false);
      const isFullySleeping =
        !agMetrics.isExhausted &&
        evalRes.activeBucketsCount === 0 &&
        evalRes.sleepingBucketsCount > 0 &&
        !locallyWoken;

      const burnPressure = agMetrics.isExhausted
        ? 0
        : locallyWoken && evalRes.activeBucketsCount === 0 && evalRes.sleepingBucketsCount > 0
        ? 0.98
        : evalRes.burnPressure;

      const minResetRemainingMs = Number.isFinite(agMetrics.effectiveResetRemainingMs)
        ? agMetrics.effectiveResetRemainingMs
        : evalRes.minResetRemainingMs;

      return {
        hasQuotaData: true,
        isExhausted: agMetrics.isExhausted,
        burnPressure,
        isFullySleeping,
        minResetRemainingMs,
      };
    }

    const relevant = filterRelevantGenericBuckets(quotaResult.quotas, targetModel, now);
    if (relevant.length === 0) {
      return {
        hasQuotaData: false,
        isExhausted: false,
        burnPressure: 0,
        isFullySleeping: false,
        minResetRemainingMs: Infinity,
      };
    }

    const evalRes = evaluateBuckets(
      relevant.map((bucket) => ({ bucket })),
      account.id,
      providerId,
      now,
      true
    );

    const isExhausted = evalRes.anyBucketExhausted;
    const isFullySleeping =
      !isExhausted &&
      evalRes.activeBucketsCount === 0 &&
      evalRes.sleepingBucketsCount > 0 &&
      !locallyWoken;

    const burnPressure =
      locallyWoken && evalRes.activeBucketsCount === 0 && evalRes.sleepingBucketsCount > 0
        ? 0.98
        : evalRes.burnPressure;

    return {
      hasQuotaData: true,
      isExhausted,
      burnPressure,
      isFullySleeping,
      minResetRemainingMs: evalRes.minResetRemainingMs,
    };
  }

  public static pickSmartQuotaAccount(
    providerId: string,
    pool: (ProviderAccount & { rawApiKey: string })[],
    targetModel?: string,
    prefixHash?: string,
    now: number = Date.now(),
    targetTag?: string
  ): (ProviderAccount & { rawApiKey: string }) | undefined {
    if (pool.length === 0) return undefined;
    if (pool.length === 1) {
      const single = pool[0];
      const profile = this.inspectAccountQuota(single, providerId, targetModel, now);
      if (profile.isFullySleeping) {
        this.markLocallyWoken(single.id, providerId, now, true, targetModel, targetTag);
      }
      return single;
    }

    const candidates = pool.map((account) => ({
      account,
      cooldownMs: cooldownManager.getCooldownRemainingMs(account.id),
      profile: this.inspectAccountQuota(account, providerId, targetModel, now),
    }));

    const minCooldown = Math.min(...candidates.map((c) => c.cooldownMs));
    const lowestCooldownPool = candidates.filter((c) => c.cooldownMs === minCooldown);

    const healthy = lowestCooldownPool.filter((c) => !c.profile.isExhausted);
    if (healthy.length === 0) {
      lowestCooldownPool.sort((a, b) => {
        if (a.profile.minResetRemainingMs !== b.profile.minResetRemainingMs) {
          return a.profile.minResetRemainingMs - b.profile.minResetRemainingMs;
        }
        return compareDeterministicTie(a.account, b.account);
      });
      return lowestCooldownPool[0].account;
    }

    // Tier 1: Urgent / High waste risk (burnPressure >= 1.5x normal pace)
    const tier1 = healthy.filter((c) => c.profile.burnPressure >= URGENT_BURN_PRESSURE_THRESHOLD);
    if (tier1.length > 0) {
      tier1.sort((a, b) => {
        if (Math.abs(b.profile.burnPressure - a.profile.burnPressure) > 1e-6) {
          return b.profile.burnPressure - a.profile.burnPressure;
        }
        if (a.profile.minResetRemainingMs !== b.profile.minResetRemainingMs) {
          return a.profile.minResetRemainingMs - b.profile.minResetRemainingMs;
        }
        return compareDeterministicTie(a.account, b.account);
      });
      return tier1[0].account;
    }

    // Partition remaining healthy accounts into Tier 2 (sleeping 100%) and Tier 3 (active/balanced)
    const tier2 = healthy.filter((c) => c.profile.isFullySleeping);
    const tier3 = healthy.filter((c) => !c.profile.isFullySleeping);

    const lastWake =
      this.lastProviderWakeUpAt.get(getWakeUpProviderKey(providerId, targetTag)) ?? 0;
    const wakeCooldownReady = now - lastWake >= WAKE_UP_COOLDOWN_MS;

    // Tier 2: Wake a sleeping rolling-clock account when cooldown allows (or no active Tier 3 account exists)
    if (tier2.length > 0 && (wakeCooldownReady || tier3.length === 0)) {
      tier2.sort((a, b) => compareDeterministicTie(a.account, b.account));
      const chosen = tier2[0].account;
      this.markLocallyWoken(chosen.id, providerId, now, true, targetModel, targetTag);
      return chosen;
    }

    // Tier 3: Active & balanced accounts
    if (tier3.length > 0) {
      const anyQuotaData = tier3.some((c) => c.profile.hasQuotaData);
      if (!anyQuotaData && prefixHash && tier3.length > 1) {
        return pickAffinityAccount(
          tier3.map((c) => c.account),
          prefixHash
        );
      }

      tier3.sort((a, b) => {
        if (a.profile.hasQuotaData !== b.profile.hasQuotaData) {
          return a.profile.hasQuotaData ? -1 : 1;
        }
        if (Math.abs(b.profile.burnPressure - a.profile.burnPressure) > 1e-6) {
          return b.profile.burnPressure - a.profile.burnPressure;
        }
        if (a.profile.minResetRemainingMs !== b.profile.minResetRemainingMs) {
          return a.profile.minResetRemainingMs - b.profile.minResetRemainingMs;
        }
        return compareDeterministicTie(a.account, b.account);
      });
      return tier3[0].account;
    }

    // Fallback (should not reach here)
    tier2.sort((a, b) => compareDeterministicTie(a.account, b.account));
    const chosen = tier2[0].account;
    this.markLocallyWoken(chosen.id, providerId, now, true, targetModel, targetTag);
    return chosen;
  }
}

function compareDeterministicTie(a: ProviderAccount, b: ProviderAccount): number {
  if (a.rateLimitHits !== b.rateLimitHits) {
    return a.rateLimitHits - b.rateLimitHits;
  }
  const sortDiff = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
  if (sortDiff !== 0) {
    return sortDiff;
  }
  return a.id.localeCompare(b.id);
}
