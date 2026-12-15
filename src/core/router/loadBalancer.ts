import { ProviderRepository } from "../../storage/repositories/providerRepo.js";
import { getRegistryProvider } from "../../shared/constants/providerRegistry.js";
import type { ProviderAccount } from "../../shared/types/index.js";
import {
  cooldownManager,
  modelLockoutManager,
  getProviderCircuitBreaker,
  isRateLimitOrQuotaError,
  registerRateLimitHook,
} from "../resilience/index.js";
import { pickAffinityAccount } from "../caching/promptCacheAffinity.js";
import { compareAccountsEarliestReset, getEffectiveResetAtMs } from "./earliestResetComparator.js";
import { SequentialSelector } from "./sequentialSelector.js";
import { SmartQuotaSelector } from "./smartQuotaSelector.js";
import { AccountModelRepository } from "../../storage/repositories/accountModelRepo.js";

export { isRateLimitOrQuotaError };

export interface CooldownEntry {
  until: number;
}

export interface PickAccountOptions {
  excludeAccountIds?: Set<string> | string[];
  healthyOnly?: boolean;
  prefixHash?: string;
  targetModel?: string;
  targetTag?: string;
  sessionId?: string;
  now?: number;
  preview?: boolean;
}

const SESSION_STICKINESS_TTL_MS = 60 * 60 * 1000; // 1 hour
export const CACHE_WINDOW_STICKINESS_TTL_MS = 5 * 60 * 1000; // 5 minutes (prompt cache TTL)
const MAX_SESSION_ENTRIES = 5000;

interface SessionStickinessEntry {
  accountId: string;
  lastUsedAt: number;
  resetAtSnapshot?: number | null;
}

export class LoadBalancer {
  private static stickyCounts: Map<string, { accountId: string; count: number }> = new Map();
  private static sessionAccountMap: Map<string, SessionStickinessEntry> = new Map();

  /**
   * Pick an active account with strategy, sticky limit, and rate-limit cooldown filtering.
   * Supports excluding already-tried accounts for intra-provider failover.
   * Checks provider circuit breaker, account cooldowns, and model lockouts.
   */
  public static pickAccount(
    providerId: string,
    excludeOrOptions?: Set<string> | string[] | PickAccountOptions
  ): (ProviderAccount & { rawApiKey: string }) | undefined {
    // 1. Layer 1 Check: Provider Circuit Breaker
    const cb = getProviderCircuitBreaker(providerId);
    if (cb.getState() === "OPEN") {
      return undefined;
    }

    const targetTag =
      excludeOrOptions && !(excludeOrOptions instanceof Set) && !Array.isArray(excludeOrOptions)
        ? excludeOrOptions.targetTag
        : undefined;

    const allAccounts = ProviderRepository.getAccountsByProvider(providerId);
    if (allAccounts.length === 0) {
      if (targetTag) {
        return undefined;
      }
      const reg = getRegistryProvider(providerId);
      const isNoKey =
        Boolean(reg?.noAuth) ||
        reg?.requiresApiKey === false ||
        reg?.authType === "none" ||
        providerId === "opencode" ||
        providerId === "oc";

      if (isNoKey) {
        const isOC = providerId === "opencode" || providerId === "oc";
        return {
          id: isOC ? "acc_opencode_free" : `acc_${reg?.id || providerId}_default`,
          providerId: reg?.id || providerId,
          name: isOC ? "OpenCode Free (Public)" : `${reg?.name || providerId} (Default)`,
          apiKeyEncrypted: "",
          rawApiKey: isOC ? "public" : "",
          isActive: true,
          rateLimitHits: 0,
          lastUsedAt: 0,
        };
      }
      return undefined;
    }

    let excludeSet: Set<string> | undefined;
    let healthyOnly = false;
    let targetModel: string | undefined;
    let prefixHash: string | undefined;
    let sessionId: string | undefined;
    let optionsNow: number | undefined;
    let preview = false;

    if (excludeOrOptions) {
      if (excludeOrOptions instanceof Set || Array.isArray(excludeOrOptions)) {
        excludeSet = excludeOrOptions instanceof Set ? excludeOrOptions : new Set(excludeOrOptions);
        healthyOnly = true;
      } else {
        if (excludeOrOptions.excludeAccountIds) {
          excludeSet =
            excludeOrOptions.excludeAccountIds instanceof Set
              ? excludeOrOptions.excludeAccountIds
              : new Set(excludeOrOptions.excludeAccountIds);
        }
        healthyOnly = Boolean(excludeOrOptions.healthyOnly ?? (excludeSet && excludeSet.size > 0));
        targetModel = excludeOrOptions.targetModel;
        prefixHash = excludeOrOptions.prefixHash;
        sessionId = excludeOrOptions.sessionId;
        optionsNow = excludeOrOptions.now;
        preview = Boolean(excludeOrOptions.preview);
      }
    }
    const now = optionsNow ?? Date.now();

    // Strict tag filtering: if targetTag is specified, ONLY accounts matching the tag are eligible.
    // If no accounts match the specified tag, do NOT fall back to untagged or other accounts.
    let taggedAccounts = allAccounts;
    if (targetTag) {
      const cleanTag = targetTag.trim().toLowerCase();
      taggedAccounts = allAccounts.filter(
        (acc) => (acc.tag || acc.providerSpecificData?.tag)?.trim().toLowerCase() === cleanTag
      );
    }

    const eligibleAccounts = excludeSet
      ? taggedAccounts.filter((acc) => !excludeSet.has(acc.id))
      : taggedAccounts;

    if (eligibleAccounts.length === 0) return undefined;

    const providerConfig = ProviderRepository.getProviderById(providerId);
    const strategy = providerConfig?.strategy || "round-robin";
    const stickyLimit = providerConfig?.stickyLimit || 1;
    const scopedProviderKey = targetTag
      ? `${providerId}[${targetTag.trim().toLowerCase()}]`
      : providerId;
    const isQuotaAwareStrategy =
      strategy === "smart-quota" || strategy === "earliest-reset" || strategy === "sequential";

    const isAccountQuotaExhausted = (acc: ProviderAccount): boolean => {
      if (strategy === "smart-quota") {
        return SmartQuotaSelector.inspectAccountQuota(acc, providerId, targetModel, now).isExhausted;
      }
      if (strategy === "earliest-reset" || strategy === "sequential") {
        return SequentialSelector.isAccountExhausted(acc, providerId, targetModel, now);
      }
      return false;
    };

    // Filter out accounts currently under cooldown or with target model locked
    const available = eligibleAccounts.filter((acc) => {
      if (cooldownManager.isAccountInCooldown(acc.id)) {
        return false;
      }
      if (targetModel && modelLockoutManager.isModelLocked(providerId, acc.id, targetModel)) {
        return false;
      }
      return true;
    });

    if (healthyOnly && available.length === 0) {
      return undefined;
    }

    const nonTerminalEligible = eligibleAccounts.filter((acc) =>
      !cooldownManager.isTerminal(acc.id) &&
      (!targetModel || !modelLockoutManager.isModelLocked(providerId, acc.id, targetModel))
    );
    let pool = available.length > 0 ? available : nonTerminalEligible;
    if (pool.length === 0) return undefined;

    // Exclude quota-exhausted accounts before capability filtering so exhausted accounts
    // with auto-learned/stale model entries never eclipse healthy accounts in the same tag.
    if (isQuotaAwareStrategy) {
      const nonExhausted = pool.filter((acc) => !isAccountQuotaExhausted(acc));
      if (nonExhausted.length === 0) {
        return undefined;
      }
      pool = nonExhausted;
    }

    // Account-level model capability prioritization:
    // If targetModel is present, partition pool into:
    // Preferred: Accounts that explicitly support this model + unscanned accounts (fail-open)
    // Backup: Accounts confirmed via scan to lack this model
    if (targetModel && pool.length > 1) {
      const classification = AccountModelRepository.classifyAccounts(
        pool.map((a) => a.id),
        targetModel
      );
      const preferred = pool.filter(
        (a) => classification.supported.has(a.id) || classification.unscanned.has(a.id)
      );
      if (preferred.length > 0) {
        pool = preferred;
      }
    }

    if (preview) return pool[0];

    // Session / Prompt-Cache Stickiness:
    // - Standard strategies (round-robin, sequential, fill-first) hold sessionId affinity for 1h.
    // - Quota-dynamic strategies (earliest-reset, smart-quota) preserve prompt cache within a 5-min TTL
    //   for active sessions/prefixes, and re-evaluate when idle > 5m, exhausted, or (earliest-reset) rolled over.
    const isQuotaDynamicStrategy = strategy === "earliest-reset" || strategy === "smart-quota";
    const cacheAffinityKey = isQuotaDynamicStrategy
      ? sessionId || (prefixHash ? `prefix:${prefixHash}` : undefined)
      : undefined;

    if (isQuotaDynamicStrategy && cacheAffinityKey) {
      const entry = this.getStickyEntry(scopedProviderKey, cacheAffinityKey, CACHE_WINDOW_STICKINESS_TTL_MS, now);
      if (entry) {
        const found = pool.find((a) => a.id === entry.accountId);
        if (found) {
          const smartProfile =
            strategy === "smart-quota"
              ? SmartQuotaSelector.inspectAccountQuota(found, providerId, targetModel, now)
              : undefined;
          const exhausted = smartProfile
            ? smartProfile.isExhausted
            : SequentialSelector.isAccountExhausted(found, providerId, targetModel, now);

          let rolledOver = false;
          let nextSnapshot = entry.resetAtSnapshot;
          if (!exhausted && strategy === "earliest-reset") {
            const currentResetAt = getEffectiveResetAtMs(found, providerId, targetModel, now);
            if (entry.resetAtSnapshot != null) {
              if (currentResetAt != null && currentResetAt - entry.resetAtSnapshot > 60_000) {
                rolledOver = true;
              }
            } else if (currentResetAt != null) {
              nextSnapshot = currentResetAt;
            }
          }
          if (!exhausted && !rolledOver) {
            this.setStickyAccount(scopedProviderKey, cacheAffinityKey, found.id, nextSnapshot, now);
            if (smartProfile?.isFullySleeping) {
              SmartQuotaSelector.markLocallyWoken(found.id, providerId, now, false, targetModel, targetTag);
            }
            ProviderRepository.recordAccountUsed(found.id);
            return found;
          }
        }
        this.clearSessionStickiness(cacheAffinityKey, scopedProviderKey);
      }
    } else if (sessionId && !isQuotaDynamicStrategy) {
      const stickyAccId = this.getStickyAccountId(scopedProviderKey, sessionId, now);
      if (stickyAccId) {
        const found = pool.find((a) => a.id === stickyAccId);
        if (found) {
          this.setStickyAccount(scopedProviderKey, sessionId, found.id, undefined, now);
          ProviderRepository.recordAccountUsed(found.id);
          return found;
        }
      }
    }

    let chosen: (ProviderAccount & { rawApiKey: string }) | undefined;

    if (strategy === "fill-first") {
      // Pick first active account in priority order
      chosen = pool[0];
    } else if (strategy === "sequential") {
      // Drain current account until cooldown/exhausted, then advance sequentially to next
      chosen = SequentialSelector.pickSequentialAccount(
        providerId,
        pool,
        eligibleAccounts,
        targetModel,
        scopedProviderKey
      );
    } else if (strategy === "earliest-reset") {
      // Prioritize account whose weekly reset (or quota/cooldown) expires soonest
      const sorted = [...pool].sort((a, b) =>
        compareAccountsEarliestReset(a, b, providerId, targetModel, now)
      );
      chosen = sorted[0];
    } else if (strategy === "smart-quota") {
      // Balance prompt cache, waste-risk burn pressure, and anti-burst sleeping-clock wake-up
      chosen = SmartQuotaSelector.pickSmartQuotaAccount(
        providerId,
        pool,
        targetModel,
        prefixHash,
        now,
        targetTag
      );
    } else if (prefixHash && pool.length > 1) {
      // Prompt Cache Affinity: only invoke when strategy is round-robin (or default)
      chosen = pickAffinityAccount(pool, prefixHash);
    }

    if (!chosen) {
      // Round-robin with sticky limit support
      const sticky = this.stickyCounts.get(scopedProviderKey);
      const currentStickyAcc = sticky ? pool.find((a) => a.id === sticky.accountId) : undefined;

      if (currentStickyAcc && sticky && sticky.count < stickyLimit) {
        sticky.count += 1;
        chosen = currentStickyAcc;
      } else {
        // Pick least recently used
        const sorted = [...pool].sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
        chosen = sorted[0];
        if (chosen) {
          this.stickyCounts.set(scopedProviderKey, { accountId: chosen.id, count: 1 });
        }
      }
    }

    if (chosen) {
      if (isQuotaDynamicStrategy && cacheAffinityKey) {
        const snapshot =
          strategy === "earliest-reset"
            ? getEffectiveResetAtMs(chosen, providerId, targetModel, now)
            : undefined;
        this.setStickyAccount(scopedProviderKey, cacheAffinityKey, chosen.id, snapshot, now);
      } else if (sessionId && !isQuotaDynamicStrategy) {
        this.setStickyAccount(scopedProviderKey, sessionId, chosen.id, undefined, now);
      }
      ProviderRepository.recordAccountUsed(chosen.id);
    }

    return chosen;
  }

  public static getSessionKey(providerId: string, sessionId: string): string {
    return `${providerId}:${sessionId}`;
  }

  private static getStickyEntry(
    providerId: string,
    sessionId: string,
    ttlMs: number = SESSION_STICKINESS_TTL_MS,
    now: number = Date.now()
  ): SessionStickinessEntry | undefined {
    if (!sessionId) return undefined;
    const key = this.getSessionKey(providerId, sessionId);
    const entry = this.sessionAccountMap.get(key);
    if (!entry) return undefined;
    if (now - entry.lastUsedAt > ttlMs) {
      this.sessionAccountMap.delete(key);
      return undefined;
    }
    return entry;
  }

  public static getStickyAccountId(
    providerId: string,
    sessionId: string,
    now: number = Date.now()
  ): string | undefined {
    return this.getStickyEntry(providerId, sessionId, SESSION_STICKINESS_TTL_MS, now)?.accountId;
  }

  public static sweepExpiredSessions(now: number = Date.now()): number {
    let swept = 0;
    for (const [key, entry] of this.sessionAccountMap.entries()) {
      if (now - entry.lastUsedAt > SESSION_STICKINESS_TTL_MS) {
        this.sessionAccountMap.delete(key);
        swept++;
      }
    }
    return swept;
  }

  public static getSessionStickinessCount(): number {
    return this.sessionAccountMap.size;
  }

  public static setStickyAccount(
    providerId: string,
    sessionId: string,
    accountId: string,
    resetAtSnapshot?: number | null,
    now: number = Date.now()
  ): void {
    if (!sessionId || !accountId) return;

    // Capacity bounding: if map reaches max size, sweep expired sessions first
    if (this.sessionAccountMap.size >= MAX_SESSION_ENTRIES) {
      this.sweepExpiredSessions(now);
      // If still at capacity, evict oldest 20% entries (LRU by lastUsedAt)
      if (this.sessionAccountMap.size >= MAX_SESSION_ENTRIES) {
        const sorted = Array.from(this.sessionAccountMap.entries())
          .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
        const countToEvict = Math.max(1, Math.floor(MAX_SESSION_ENTRIES * 0.2));
        for (let i = 0; i < countToEvict && i < sorted.length; i++) {
          this.sessionAccountMap.delete(sorted[i][0]);
        }
      }
    }

    const key = this.getSessionKey(providerId, sessionId);
    this.sessionAccountMap.set(key, { accountId, lastUsedAt: now, resetAtSnapshot });
  }

  public static clearSessionStickiness(sessionId?: string, providerId?: string): void {
    const matchesScopedProvider = (key: string, pId: string) =>
      key.startsWith(`${pId}:`) || (!pId.includes("[") && key.startsWith(`${pId}[`));

    if (sessionId && providerId) {
      this.sessionAccountMap.delete(this.getSessionKey(providerId, sessionId));
      if (!providerId.includes("[")) {
        for (const key of this.sessionAccountMap.keys()) {
          if (key.startsWith(`${providerId}[`) && key.endsWith(`]:${sessionId}`)) {
            this.sessionAccountMap.delete(key);
          }
        }
      }
    } else if (sessionId) {
      for (const key of this.sessionAccountMap.keys()) {
        if (key.endsWith(`:${sessionId}`)) {
          this.sessionAccountMap.delete(key);
        }
      }
    } else if (providerId) {
      for (const key of this.sessionAccountMap.keys()) {
        if (matchesScopedProvider(key, providerId)) {
          this.sessionAccountMap.delete(key);
        }
      }
    } else {
      this.sessionAccountMap.clear();
    }
  }

  /**
   * Mark an account as rate limited with a cooldown period.
   * Legacy facade method delegating to cooldownManager.
   */
  public static markRateLimited(
    accountId: string,
    cooldownMs?: number,
    providerId?: string
  ): number {
    const duration = cooldownManager.markRateLimited(accountId, cooldownMs, providerId);
    try {
      ProviderRepository.recordRateLimitHit(accountId);
    } catch {}

    // If this account was sticky, clear sticky count so next selection moves on
    for (const [pId, entry] of this.stickyCounts.entries()) {
      if (entry.accountId === accountId || pId === providerId) {
        this.stickyCounts.delete(pId);
      }
    }

    // Clear session stickiness for this account so active sessions failover to healthy accounts
    for (const [sKey, entry] of this.sessionAccountMap.entries()) {
      if (entry.accountId === accountId) {
        this.sessionAccountMap.delete(sKey);
      }
    }
    return duration;
  }

  public static isAccountInCooldown(accountId: string): boolean {
    return cooldownManager.isAccountInCooldown(accountId);
  }

  public static getCooldownRemainingMs(accountId: string): number {
    return cooldownManager.getCooldownRemainingMs(accountId);
  }

  public static clearCooldowns(): void {
    cooldownManager.clearCooldowns();
  }

  public static clearStickyCounts(): void {
    this.stickyCounts.clear();
  }

  public static reset(): void {
    cooldownManager.reset();
    SequentialSelector.clear();
    SmartQuotaSelector.clear();
    this.stickyCounts.clear();
    this.sessionAccountMap.clear();
  }

  public static evictStickyAccount(accountId: string, providerId?: string): void {
    for (const [pId, entry] of this.stickyCounts.entries()) {
      if (entry.accountId === accountId || pId === providerId) {
        this.stickyCounts.delete(pId);
      }
    }
    for (const [sKey, entry] of this.sessionAccountMap.entries()) {
      if (entry.accountId === accountId) {
        this.sessionAccountMap.delete(sKey);
      }
    }
  }
}

registerRateLimitHook((accountId, providerId) => {
  try {
    ProviderRepository.recordRateLimitHit(accountId);
  } catch {}
  LoadBalancer.evictStickyAccount(accountId, providerId);
});
