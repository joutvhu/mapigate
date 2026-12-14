import type { ProviderAccount } from "../../shared/types/index.js";
import { ProviderRegistry } from "../../providers/core/registry.js";
import { cooldownManager } from "../resilience/index.js";
import { pickAffinityAccount } from "../caching/promptCacheAffinity.js";
import { QuotaService } from "../usage/quotaService.js";
import { evaluateAccountQuotaForProvider } from "./earliestResetComparator.js";

export const URGENT_BURN_PRESSURE_THRESHOLD = 1.5;
export const LOCAL_WOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const WAKE_UP_COOLDOWN_MS = 120 * 1000; // 2 minutes anti-burst guard
export const WAKE_UP_QUOTA_REFRESH_DELAY_MS = 45 * 1000; // 45s delayed sync so upstream resetAt starts ticking

export interface AccountQuotaProfile {
  hasQuotaData: boolean;
  isExhausted: boolean;
  burnPressure: number;
  isFullySleeping: boolean;
  minResetRemainingMs: number;
}

function resolveCanonicalProviderId(providerId: string): string {
  try {
    return ProviderRegistry.resolveCanonicalId(providerId);
  } catch {
    return (providerId || "").toLowerCase();
  }
}

function getWakeUpProviderKey(providerId: string, targetTag?: string): string {
  const base = resolveCanonicalProviderId(providerId);
  const cleanTag = targetTag?.trim().toLowerCase();
  return cleanTag ? `${base}[${cleanTag}]` : base;
}

function getWakeUpAccountKey(
  accountId: string,
  providerId?: string,
  targetModel?: string
): string {
  if (!providerId) return accountId;
  try {
    const provider = ProviderRegistry.get(providerId);
    const scope = provider?.getWakeUpScopeKey?.(targetModel);
    if (scope && scope !== "default") {
      return `${accountId}:${scope}`;
    }
    if (provider?.getWakeUpScopeKey) {
      return `${accountId}:default`;
    }
  } catch {}
  return accountId;
}

/**
 * SmartQuotaSelector balances Prompt Cache preservation, waste-risk urgency,
 * and anti-burst natural clock wake-up for sleeping 100% accounts.
 * Quota calculation semantics are delegated to each provider via ProviderRegistry.
 */
export class SmartQuotaSelector {
  private static localWokenAt: Map<string, number> = new Map();
  private static lastProviderWakeUpAt: Map<string, number> = new Map();
  private static pendingRefreshTimers: Map<string, NodeJS.Timeout> = new Map();

  public static clear(providerId?: string, targetTag?: string): void {
    if (providerId) {
      if (targetTag) {
        this.lastProviderWakeUpAt.delete(getWakeUpProviderKey(providerId, targetTag));
      } else {
        const base = resolveCanonicalProviderId(providerId);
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
      for (const timer of this.pendingRefreshTimers.values()) {
        clearTimeout(timer);
      }
      this.pendingRefreshTimers.clear();
    }
  }

  public static getPendingRefreshCount(): number {
    return this.pendingRefreshTimers.size;
  }

  public static scheduleWakeUpQuotaRefresh(
    accountId: string,
    providerId: string,
    delayMs: number = WAKE_UP_QUOTA_REFRESH_DELAY_MS
  ): boolean {
    if (!accountId || this.pendingRefreshTimers.has(accountId)) {
      return false;
    }

    let supportsQuota = false;
    try {
      supportsQuota = Boolean(ProviderRegistry.get(providerId)?.supportsQuota?.());
    } catch {}
    if (!supportsQuota) {
      return false;
    }

    const timer = setTimeout(() => {
      this.pendingRefreshTimers.delete(accountId);
      try {
        QuotaService.getInstance().fetchQuotaForAccount(accountId, true).catch(() => {});
      } catch {}
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.pendingRefreshTimers.set(accountId, timer);
    return true;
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
    this.scheduleWakeUpQuotaRefresh(accountId, providerId);
  }

  public static inspectAccountQuota(
    account: ProviderAccount,
    providerId: string,
    targetModel?: string,
    now: number = Date.now()
  ): AccountQuotaProfile {
    const locallyWoken = this.isLocallyWoken(account.id, now, providerId, targetModel);
    const evaluation = evaluateAccountQuotaForProvider(
      account,
      providerId,
      targetModel,
      now,
      locallyWoken
    );

    return {
      hasQuotaData: evaluation.hasQuotaData,
      isExhausted: evaluation.isExhausted,
      burnPressure: evaluation.burnPressure,
      isFullySleeping: evaluation.isFullySleeping,
      minResetRemainingMs: evaluation.effectiveResetRemainingMs,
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
