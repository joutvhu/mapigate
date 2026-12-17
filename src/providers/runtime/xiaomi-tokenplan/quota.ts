import type { RawProviderQuotaResult, RawQuotaBucket } from "../../../core/usage/types.js";
import { parseResetTime } from "../../../core/usage/utils.js";
import {
  extractMimoPlatformCookie,
  fetchMimoPlatformTokenPlanUsage,
} from "./tokenPlanPlatform.js";

export const TOKEN_PLAN_API_REGIONS = ["cn", "sgp", "ams"] as const;

const PLAN_CODE_LABELS: Record<string, string> = {
  lite: "Lite Monthly Plan",
  standard: "Standard Monthly Plan",
  pro: "Pro Monthly Plan",
  max: "Max Monthly Plan",
  "lite:year": "Lite Annual Plan",
  "standard:year": "Standard Annual Plan",
  "pro:year": "Pro Annual Plan",
  "max:year": "Max Annual Plan",
};

export function tokenPlanApiUrl(region: string): string | null {
  if (!TOKEN_PLAN_API_REGIONS.includes(region as (typeof TOKEN_PLAN_API_REGIONS)[number])) return null;
  return `https://token-plan-${region}.xiaomimimo.com/v1/platform/token_plan`;
}

function integerCredit(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

export function parseTokenPlanApiResponse(payload: any): RawProviderQuotaResult | null {
  const quota = payload?.quota;
  const total = integerCredit(quota?.total_credits);
  const used = integerCredit(quota?.used_credits);
  const remaining = integerCredit(quota?.remaining_credits);
  if (total === null || used === null || remaining === null) return null;
  if (total === 0) { if (used !== 0 || remaining !== 0) return null; }
  else if (used + remaining !== total) {
    if (remaining !== 0 || used <= total) return null;
  }

  const planCode = typeof payload?.plan_code === "string" ? payload.plan_code.trim().toLowerCase() : "";
  const endAt = typeof payload?.period?.end_at === "string" ? payload.period.end_at.trim() : "";
  const bucket: RawQuotaBucket = {
    displayName: "Plan Credits",
    used,
    total,
    remaining,
    remainingPercentage: total > 0 ? Math.round((remaining / total) * 100) : 0,
    resetAt: endAt ? parseResetTime(`${endAt.replace(" ", "T")}Z`) : null,
    unlimited: false,
    recurring: true,
  };
  return { plan: PLAN_CODE_LABELS[planCode] || "Xiaomi MiMo Token Plan", quotas: { plan_credits: bucket } };
}

async function fetchTokenPlanApiUsage(
  apiKey: string,
  region: string,
  fetchFn: typeof fetch
): Promise<RawProviderQuotaResult> {
  const url = tokenPlanApiUrl(region);
  if (!url) return { plan: "Xiaomi MiMo Token Plan", error: "Unsupported Token Plan region.", quotas: {} };

  try {
    const response = await fetchFn(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(6000),
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    });
    if (!response.ok) return { plan: "Xiaomi MiMo Token Plan", error: `Token Plan API returned HTTP ${response.status}.`, quotas: {} };
    const parsed = parseTokenPlanApiResponse(await response.json().catch(() => null));
    return parsed || { plan: "Xiaomi MiMo Token Plan", error: "Token Plan API returned malformed quota.", quotas: {} };
  } catch {
    return { plan: "Xiaomi MiMo Token Plan", error: "Token Plan API request failed.", quotas: {} };
  }
}

export async function getXiaomiTokenPlanUsage(
  apiKey: string,
  providerSpecificData?: Record<string, any>,
  options?: { fetchFn?: typeof fetch }
): Promise<RawProviderQuotaResult> {
  const fetchFn = options?.fetchFn || globalThis.fetch;
  const region = String(providerSpecificData?.region || "sgp").toLowerCase();
  const apiResult = await fetchTokenPlanApiUsage(apiKey.trim(), region, fetchFn);
  const cookie = extractMimoPlatformCookie(providerSpecificData);
  if (apiResult.error || !cookie) return apiResult;

  const cookieResult = await fetchMimoPlatformTokenPlanUsage(cookie, fetchFn, {
    fallbackPlanName: "Xiaomi MiMo Token Plan",
  });
  if (cookieResult.error || !cookieResult.quotas) return apiResult;
  return {
    plan: apiResult.plan || cookieResult.plan,
    quotas: { ...cookieResult.quotas, ...apiResult.quotas },
  };
}
