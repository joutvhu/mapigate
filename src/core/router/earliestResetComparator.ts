import type { ProviderAccount } from "../../shared/types/index.js";
import type { AccountQuotaResult } from "../usage/types.js";
import type { ProviderQuotaEvaluation } from "../../providers/core/types.js";
import { ProviderRegistry } from "../../providers/core/registry.js";
import { QuotaService } from "../usage/quotaService.js";
import { cooldownManager } from "../resilience/index.js";
import {
  evaluateGenericAccountQuota,
  getBucketRemaining,
  parseCachedQuotasFromAccount,
  toEpochMs,
} from "./quotaEvaluation.js";

export { getBucketRemaining, toEpochMs };

/**
 * Retrieve cached quota result for an account (memory cache first, then DB).
 */
export function getAccountCachedQuotaResult(account: ProviderAccount): AccountQuotaResult | null {
  try {
    const memory = QuotaService.getInstance().getCachedQuota(account.id);
    if (memory) return memory;
  } catch {}

  return parseCachedQuotasFromAccount(account);
}

/**
 * Evaluate account quota metrics using the provider's self-contained strategy hook
 * (`IProvider.evaluateAccountQuota`), falling back to generic evaluation.
 */
export function evaluateAccountQuotaForProvider(
  account: ProviderAccount,
  providerId: string,
  targetModel?: string,
  now: number = Date.now(),
  isLocallyWoken: boolean = false
): ProviderQuotaEvaluation {
  const quotaResult = getAccountCachedQuotaResult(account);
  const quotas = quotaResult?.quotas || [];

  const onStaleResetDetected = (accountId: string) => {
    try {
      QuotaService.getInstance().fetchQuotaForAccount(accountId, true).catch(() => {});
    } catch {}
  };

  try {
    const provider = ProviderRegistry.get(providerId);
    if (provider?.evaluateAccountQuota) {
      return provider.evaluateAccountQuota({
        account,
        quotas,
        targetModel,
        now,
        isLocallyWoken,
        onStaleResetDetected,
      });
    }
  } catch {}

  return evaluateGenericAccountQuota({
    account,
    quotas,
    targetModel,
    now,
    isLocallyWoken,
    onStaleResetDetected,
  });
}

/**
 * Compare two accounts under the 'earliest-reset' strategy.
 * Delegates quota semantics to each provider's `evaluateAccountQuota`.
 */
export function compareAccountsEarliestReset(
  a: ProviderAccount,
  b: ProviderAccount,
  providerId: string,
  targetModel?: string,
  now: number = Date.now()
): number {
  const cdA = cooldownManager.getCooldownRemainingMs(a.id);
  const cdB = cooldownManager.getCooldownRemainingMs(b.id);
  if (cdA !== cdB) {
    return cdA - cdB;
  }

  const mA = evaluateAccountQuotaForProvider(a, providerId, targetModel, now);
  const mB = evaluateAccountQuotaForProvider(b, providerId, targetModel, now);

  if (mA.hasQuotaData && mB.hasQuotaData) {
    if (!mA.isExhausted && mB.isExhausted) return -1;
    if (mA.isExhausted && !mB.isExhausted) return 1;

    if (!mA.isExhausted && !mB.isExhausted) {
      if (mA.effectiveResetRemainingMs !== mB.effectiveResetRemainingMs) {
        return mA.effectiveResetRemainingMs - mB.effectiveResetRemainingMs;
      }

      if (
        mA.secondaryResetRemainingMs !== undefined &&
        mB.secondaryResetRemainingMs !== undefined &&
        mA.secondaryResetRemainingMs !== mB.secondaryResetRemainingMs
      ) {
        return mA.secondaryResetRemainingMs - mB.secondaryResetRemainingMs;
      }

      if (
        mA.tertiaryResetRemainingMs !== undefined &&
        mB.tertiaryResetRemainingMs !== undefined &&
        mA.tertiaryResetRemainingMs !== mB.tertiaryResetRemainingMs
      ) {
        return mA.tertiaryResetRemainingMs - mB.tertiaryResetRemainingMs;
      }

      if (mA.remainingPercentage !== mB.remainingPercentage) {
        return mB.remainingPercentage - mA.remainingPercentage;
      }
    } else {
      const recoveryA = Math.min(
        mA.effectiveResetRemainingMs,
        mA.secondaryResetRemainingMs ?? Infinity,
        mA.tertiaryResetRemainingMs ?? Infinity
      );
      const recoveryB = Math.min(
        mB.effectiveResetRemainingMs,
        mB.secondaryResetRemainingMs ?? Infinity,
        mB.tertiaryResetRemainingMs ?? Infinity
      );
      if (recoveryA !== recoveryB) {
        return recoveryA - recoveryB;
      }
    }
  } else if (mA.hasQuotaData && !mB.hasQuotaData) {
    return mA.isExhausted ? 1 : -1;
  } else if (!mA.hasQuotaData && mB.hasQuotaData) {
    return mB.isExhausted ? -1 : 1;
  }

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
  const m = evaluateAccountQuotaForProvider(account, providerId, targetModel, now);
  if (m.hasQuotaData && Number.isFinite(m.effectiveResetRemainingMs)) {
    return now + m.effectiveResetRemainingMs;
  }
  return null;
}
