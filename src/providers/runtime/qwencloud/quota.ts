import type { RawProviderQuotaResult, RawQuotaBucket } from "../../../core/usage/types.js";
import { LogRepository } from "../../../storage/repositories/logRepo.js";
import {
  QWENCLOUD_FREE_TOKENS_PER_MODEL,
  extractCookiePair,
  extractQwenCookie,
  parseTeamTokenPlanResponse,
} from "./quotaParsers.js";
import { parseIndividualTokenPlanResponse } from "./individualQuotaParser.js";
import {
  QWENCLOUD_SYNC_BUDGET_MS,
  fetchIndividualTokenPlan,
  fetchTeamTokenPlan,
  resolveSecToken,
} from "./quotaFetchers.js";

export {
  QWENCLOUD_FREE_TOKENS_PER_MODEL,
  extractCookiePair,
  extractQwenCookie,
  parseIndividualTokenPlanResponse,
  parseTeamTokenPlanResponse,
};

export function getLocalFreeQuotaUsage(
  accountId?: string,
  providerId: string = "qwencloud"
): RawProviderQuotaResult {
  const perModelRows = accountId
    ? LogRepository.getPerModelTokensForAccount(accountId, providerId)
    : [];

  if (perModelRows.length === 0) {
    return {
      plan: "Free Quota (1M / model)",
      message:
        "No local token usage recorded yet (1M free tokens/model tracked locally). Add login_qwencloud_ticket (or Cookie header) from home.qwencloud.com in Edit Account to sync live Token Plan quotas.",
      quotas: {
        free_allowance: {
          displayName: "Free Allowance (1M tokens/model)",
          used: 0,
          total: QWENCLOUD_FREE_TOKENS_PER_MODEL,
          remaining: QWENCLOUD_FREE_TOKENS_PER_MODEL,
          remainingPercentage: 100,
          resetAt: null,
          unlimited: false,
          recurring: false,
        },
      },
    };
  }

  const quotas: Record<string, RawQuotaBucket> = {};
  for (const row of perModelRows) {
    const used = Math.max(0, row.totalTokens);
    const total = QWENCLOUD_FREE_TOKENS_PER_MODEL;
    const remaining = Math.max(0, total - used);
    const remainingPercentage = Math.max(0, Math.min(100, Math.round((remaining / total) * 100)));
    quotas[`model:${row.model}`] = {
      displayName: `${row.model} (Free Tokens)`,
      used,
      total,
      remaining,
      remainingPercentage,
      resetAt: null,
      unlimited: false,
      recurring: false,
    };
  }

  return {
    plan: "Free Quota (1M / model)",
    message:
      "Tracked locally from Mapigate usage logs. Add an optional home.qwencloud.com Cookie in Edit Account for live Token Plan sync.",
    quotas,
  };
}

export async function getQwenCloudUsage(
  apiKey: string,
  providerSpecificData?: Record<string, any>,
  accountId?: string,
  options?: { fetchFn?: typeof fetch; timeoutBudgetMs?: number }
): Promise<RawProviderQuotaResult> {
  const fetchFn = options?.fetchFn || globalThis.fetch;
  const cookie = extractQwenCookie(providerSpecificData);

  if (cookie) {
    const deadline = Date.now() + (options?.timeoutBudgetMs ?? QWENCLOUD_SYNC_BUDGET_MS);
    const auth = await resolveSecToken(cookie, fetchFn, deadline);
    if (auth.authExpired || !auth.secToken) {
      return {
        plan: "Token Plan (Cookie Expired)",
        message:
          "QwenCloud web cookie expired or unauthorized. Please update your home.qwencloud.com Cookie in Edit Account.",
        quotas: {},
      };
    }

    const [teamResult, individualResult] = await Promise.all([
      fetchTeamTokenPlan(cookie, auth.secToken, fetchFn, deadline),
      fetchIndividualTokenPlan(cookie, auth.secToken, fetchFn, deadline),
    ]);

    const combinedQuotas: Record<string, RawQuotaBucket> = {
      ...teamResult.quotas,
      ...individualResult.quotas,
    };

    if (Object.keys(combinedQuotas).length > 0) {
      const planParts = [teamResult.plan, individualResult.plan].filter(Boolean);
      return {
        plan: planParts.length > 0 ? planParts.join(" + ") : "Token Plan",
        quotas: combinedQuotas,
      };
    }

    if (teamResult.authExpired || individualResult.authExpired) {
      return {
        plan: "Token Plan (Cookie Expired)",
        message:
          "QwenCloud web cookie expired or unauthorized. Please update your home.qwencloud.com Cookie in Edit Account.",
        quotas: {},
      };
    }
  }

  if (!apiKey && !cookie) {
    return {
      plan: "QwenCloud",
      message: "QwenCloud API key not configured.",
      quotas: {},
    };
  }

  return getLocalFreeQuotaUsage(accountId, "qwencloud");
}
