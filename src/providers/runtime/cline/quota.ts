import type { RawProviderQuotaResult, RawQuotaBucket } from "../../../core/usage/types.js";
import { parseResetTime, toFiniteNumber } from "../../../core/usage/utils.js";
import { executeUpstreamFetch } from "../../../server/proxy/proxyDispatcher.js";
import { unpackRawToken } from "../../core/base/tokenExtractor.js";

export const CLINE_USAGE_LIMITS_URL = "https://api.cline.bot/api/v1/users/me/plan/usage-limits";

const WINDOW_LABELS: Record<string, string> = {
  five_hour: "Session (5h)",
  weekly: "Weekly (7d)",
  monthly: "Monthly",
};

const WINDOW_ORDER = ["five_hour", "weekly", "monthly"];

export function getClineAccessToken(token: string): string {
  if (typeof token !== "string") return "";
  const trimmed = token.trim().replace(/^Bearer\s+/i, "").trim();
  if (!trimmed) return "";
  if (trimmed.toLowerCase().startsWith("workos:")) return trimmed;
  const isWorkOsJwt = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(trimmed);
  return isWorkOsJwt ? `workos:${trimmed}` : trimmed;
}

function percentQuota(percentUsed: unknown, resetsAt: unknown): RawQuotaBucket | null {
  const numeric = toFiniteNumber(percentUsed, Number.NaN);
  if (!Number.isFinite(numeric)) return null;
  const used = Math.max(0, Math.min(100, numeric));
  return {
    used,
    total: 100,
    remainingPercentage: Math.max(0, 100 - used),
    resetAt: parseResetTime(resetsAt),
  };
}

export async function getClineUsage(
  rawToken?: string | null,
  options?: { proxyUrl?: string; fetchFn?: typeof fetch }
): Promise<RawProviderQuotaResult> {
  const token = unpackRawToken(rawToken);

  if (!token) {
    return { plan: "ClinePass", message: "Cline access token or ClinePass API key not available." };
  }

  const accessToken = getClineAccessToken(token);
  if (!accessToken) {
    return { plan: "ClinePass", message: "Cline access token or ClinePass API key not available." };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    "HTTP-Referer": "https://cline.bot",
    "X-Title": "Cline",
    Accept: "application/json",
  };

  try {
    const response = options?.fetchFn
      ? await options.fetchFn(CLINE_USAGE_LIMITS_URL, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(8000),
        })
      : await executeUpstreamFetch(
          CLINE_USAGE_LIMITS_URL,
          { method: "GET", headers, signal: AbortSignal.timeout(8000) },
          options?.proxyUrl
        );

    if (response.status === 401 || response.status === 403) {
      return {
        plan: "ClinePass",
        message: "ClinePass authentication expired. Please re-authorize.",
      };
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      return {
        plan: "ClinePass",
        message: `ClinePass usage API error (${response.status})${errText ? `: ${errText.slice(0, 120)}` : ""}`,
      };
    }

    const body: any = await response.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return { plan: "ClinePass", message: "ClinePass usage response was not JSON." };
    }

    const limits = Array.isArray(body?.data?.limits) ? body.data.limits : [];
    const byType = new Map<string, any>();
    for (const item of limits) {
      if (!item || typeof item !== "object") continue;
      const type = typeof item.type === "string" ? item.type : "";
      if (WINDOW_LABELS[type]) byType.set(type, item);
    }

    const quotas: Record<string, RawQuotaBucket> = {};
    for (const type of WINDOW_ORDER) {
      const item = byType.get(type);
      if (!item) continue;
      const bucket = percentQuota(item.percentUsed, item.resetsAt);
      if (bucket) quotas[WINDOW_LABELS[type]] = bucket;
    }

    if (Object.keys(quotas).length === 0) {
      return {
        plan: "ClinePass",
        message: "ClinePass connected. No usage windows reported for this account.",
        quotas: {},
      };
    }

    return { plan: "ClinePass", quotas };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { plan: "ClinePass", message: `ClinePass usage error: ${msg}` };
  }
}
