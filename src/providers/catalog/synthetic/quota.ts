import type { RawProviderQuotaResult, RawQuotaBucket } from "../../../core/usage/types.js";
import { parseResetTime, toFiniteNumber } from "../../../core/usage/utils.js";
import { executeUpstreamFetch } from "../../../server/proxy/proxyDispatcher.js";

export const SYNTHETIC_QUOTAS_URL = "https://api.synthetic.new/v2/quotas";

function pick(obj: any, path: string): any {
  return path.split(".").reduce((acc, key) => (acc == null ? acc : acc[key]), obj);
}

function countQuota(bucket: any): RawQuotaBucket | null {
  if (!bucket || typeof bucket !== "object") return null;
  const total = toFiniteNumber(bucket.limit, 0);
  if (total <= 0) return null;
  const used = Math.max(0, Math.min(total, toFiniteNumber(bucket.requests, 0)));
  return {
    used,
    total,
    remainingPercentage: Math.round(((total - used) / total) * 100),
    resetAt: parseResetTime(bucket.renewsAt),
    unlimited: false,
  };
}

function weeklyQuota(weekly: any): RawQuotaBucket | null {
  if (!weekly || typeof weekly !== "object") return null;
  const raw = weekly.percentRemaining;
  if (raw === undefined || raw === null || raw === "") return null;
  const parsed = toFiniteNumber(raw, Number.NaN);
  if (!Number.isFinite(parsed)) return null;
  const remainingPercentage = Math.max(0, Math.min(100, parsed));
  return {
    used: Math.round((100 - remainingPercentage) * 100) / 100,
    total: 100,
    remainingPercentage,
    resetAt: parseResetTime(weekly.nextRegenAt),
    unlimited: false,
  };
}

export async function getSyntheticUsage(
  apiKey?: string | null,
  options?: { proxyUrl?: string; fetchFn?: typeof fetch }
): Promise<RawProviderQuotaResult> {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return { plan: "Synthetic", message: "Synthetic API key not available. Add a key to view usage." };
  }

  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey.trim()}`,
      Accept: "application/json",
    };

    const response = options?.fetchFn
      ? await options.fetchFn(SYNTHETIC_QUOTAS_URL, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(8000),
        })
      : await executeUpstreamFetch(
          SYNTHETIC_QUOTAS_URL,
          { method: "GET", headers, signal: AbortSignal.timeout(8000) },
          options?.proxyUrl
        );

    if (response.status === 401 || response.status === 403) {
      return { plan: "Synthetic", message: "Synthetic authentication failed. Check the API key." };
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      return {
        plan: "Synthetic",
        message: `Synthetic quotas API error (${response.status})${errText ? `: ${errText.slice(0, 120)}` : ""}`,
      };
    }

    const data: any = await response.json().catch(() => null);
    if (!data || typeof data !== "object") {
      return { plan: "Synthetic", message: "Synthetic quotas response was not JSON." };
    }

    const quotas: Record<string, RawQuotaBucket> = {};
    const sub = countQuota(pick(data, "subscription"));
    if (sub) quotas["Subscription"] = sub;
    const search = countQuota(pick(data, "search.hourly"));
    if (search) quotas["Search (hourly)"] = search;
    const weekly = weeklyQuota(data.planWeeklyLimit);
    if (weekly) quotas["Weekly"] = weekly;

    if (Object.keys(quotas).length === 0) {
      return {
        plan: "Synthetic",
        message: "Synthetic connected. No quota data reported for this key.",
        quotas: {},
      };
    }

    return { plan: "Synthetic", quotas };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { plan: "Synthetic", message: `Synthetic error: ${msg}` };
  }
}
