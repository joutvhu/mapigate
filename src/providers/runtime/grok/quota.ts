import type { RawProviderQuotaResult, RawQuotaBucket } from "../../../core/usage/types.js";
import { parseResetTime, toFiniteNumber } from "../../../core/usage/utils.js";
import { decodeGrokCreditsFrame, GRPC_WEB_EMPTY_REQUEST_FRAME } from "./grpcFrame.js";

export { decodeGrokCreditsFrame };

export const GROK_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
export const GROK_USER_URL = "https://cli-chat-proxy.grok.com/v1/user?include=subscription";
export const GRPC_CREDITS_URL = "https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig";
const GROK_CLIENT_UA = "grok-pager/1.0.44 grok-shell/1.0.44 (linux; x86_64)";
const GROK_CLIENT_VERSION = "1.0.44";

export function unwrapVal(value: any, fallback = 0): number {
  if (value == null) return fallback;
  if (typeof value === "object" && !Array.isArray(value) && "val" in value) {
    return toFiniteNumber(value.val, fallback);
  }
  return toFiniteNumber(value, fallback);
}

export function detectGrokTier(user: any, config: any, token: string): string {
  const rawTier =
    user?.subscriptionTier ??
    user?.subscription_tier ??
    user?.subscription?.tier ??
    config?.subscriptionTier ??
    config?.subscription_tier;

  if (typeof rawTier === "string" && rawTier.trim()) {
    return rawTier
      .replace(/[_-]+/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  try {
    const parts = token.split(".");
    if (parts.length >= 2) {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      const tierMap: Record<number, string> = {
        0: "Free",
        1: "SuperGrok",
        2: "X Basic",
        3: "X Premium",
        4: "X Premium Plus",
        5: "SuperGrok Heavy",
        6: "SuperGrok Lite",
      };
      if (payload.tier !== undefined && tierMap[payload.tier]) {
        return tierMap[payload.tier];
      }
    }
  } catch {}

  if (user?.hasGrokCodeAccess === true) return "Grok Code";
  if (config?.isUnifiedBillingUser === true) return "Grok Build";
  return "Grok Build";
}

function normalizeRawToken(accessToken: string): string {
  const trimmed = (accessToken || "").trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      const inner = parsed.accessToken || parsed.access_token || parsed.token || parsed.apiKey || "";
      if (typeof inner === "string" && inner.trim()) {
        return inner.trim();
      }
    } catch {}
  }
  return trimmed;
}

async function fetchCookieQuota(token: string, fetchFn: typeof fetch): Promise<RawProviderQuotaResult> {
  try {
    const grpcRes = await fetchFn(GRPC_CREDITS_URL, {
      method: "POST",
      headers: {
        Cookie: token,
        "Content-Type": "application/grpc-web+proto",
        "x-grpc-web": "1",
        Origin: "https://grok.com",
        Referer: "https://grok.com/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
      body: GRPC_WEB_EMPTY_REQUEST_FRAME,
      signal: AbortSignal.timeout(6000),
    });

    if (grpcRes.status === 401 || grpcRes.status === 403) {
      return {
        plan: "SuperGrok",
        message: "Grok web cookie expired or unauthorized. Please update your cookie.",
      };
    }

    if (grpcRes.ok) {
      const buf = Buffer.from(await grpcRes.arrayBuffer());
      const decoded = decodeGrokCreditsFrame(buf);
      if (decoded) {
        return {
          plan: "SuperGrok",
          quotas: {
            weekly_supergrok: {
              displayName: "Weekly SuperGrok",
              used: decoded.percentUsed,
              total: 100,
              remaining: 100 - decoded.percentUsed,
              remainingPercentage: 100 - decoded.percentUsed,
              resetAt: parseResetTime(decoded.resetAt),
              unlimited: false,
              recurring: true,
            },
          },
        };
      }
    }
    return { plan: "SuperGrok", message: "No active quota metrics returned for Grok web cookie." };
  } catch (err: any) {
    return { plan: "SuperGrok", message: `Failed to fetch Grok usage: ${err.message}` };
  }
}

export async function getGrokUsage(
  accessToken: string,
  providerSpecificData?: Record<string, any>,
  options?: { fetchFn?: typeof fetch }
): Promise<RawProviderQuotaResult> {
  const fetchFn = options?.fetchFn || globalThis.fetch;
  const token = normalizeRawToken(accessToken);

  if (!token) {
    return { plan: "Grok", message: "Grok access token not available." };
  }

  const authMethod = String(providerSpecificData?.authMethod || "").toLowerCase();
  const isCookie =
    providerSpecificData?.authType === "cookie" ||
    token.includes("sso=") ||
    token.includes("connect.sid");

  if (!isCookie && token.startsWith("xai-") && authMethod !== "device_code" && authMethod !== "oauth_token") {
    return {
      plan: "API Key",
      message: "Quota tracking is only available for Grok Build / SuperGrok OAuth accounts.",
    };
  }

  if (isCookie) {
    return await fetchCookieQuota(token, fetchFn);
  }

  const email = providerSpecificData?.email;
  const userId = providerSpecificData?.userId || providerSpecificData?.principalId;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "User-Agent": GROK_CLIENT_UA,
    "x-xai-token-auth": "xai-grok-cli",
    "x-grok-client-identifier": "grok-cli",
    "x-grok-client-version": GROK_CLIENT_VERSION,
  };
  if (email) headers["x-email"] = email;
  if (userId) headers["x-userid"] = userId;

  try {
    let userData: any = null;
    let userStatus = 0;
    try {
      const userRes = await fetchFn(GROK_USER_URL, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(5000),
      });
      userStatus = userRes.status;
      if (userRes.ok) {
        userData = await userRes.json();
      }
    } catch {}

    let billingStatus = 0;
    let config: any = null;
    try {
      const res = await fetchFn(GROK_BILLING_URL, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(8000),
      });
      billingStatus = res.status;
      if (res.ok) {
        const data: any = await res.json();
        config = data?.config && typeof data.config === "object" ? data.config : data;
      }
    } catch {}

    const periodEnd =
      parseResetTime(config?.billingPeriodEnd) ||
      parseResetTime(config?.billing_period_end) ||
      parseResetTime(config?.currentPeriod?.end) ||
      parseResetTime(config?.weeklyResetAt || config?.weekly_reset_at) ||
      parseResetTime(config?.resetAt || config?.resetsAt);

    const quotas: Record<string, RawQuotaBucket> = {};
    const plan = detectGrokTier(userData, config, token);

    if (config) {
      const monthlyLimit = unwrapVal(config?.monthlyLimit ?? config?.monthly_limit, NaN);
      const includedUsed = unwrapVal(config?.includedUsed ?? config?.included_used, NaN);
      const totalUsed = unwrapVal(config?.totalUsed ?? config?.total_used, 0);

      if (Number.isFinite(monthlyLimit) && monthlyLimit > 0) {
        const used = Number.isFinite(includedUsed) ? includedUsed : totalUsed;
        const remaining = Math.max(0, monthlyLimit - used);
        quotas["monthly_included"] = {
          displayName: "Monthly Included",
          used,
          total: monthlyLimit,
          remaining,
          remainingPercentage: Math.max(0, Math.min(100, Math.round((remaining / monthlyLimit) * 100))),
          resetAt: periodEnd,
          unlimited: false,
          recurring: true,
        };
      }

      const onDemandCap = unwrapVal(config?.onDemandCap ?? config?.on_demand_cap, NaN);
      const onDemandUsed = unwrapVal(config?.onDemandUsed ?? config?.on_demand_used, NaN);

      if (Number.isFinite(onDemandCap) && onDemandCap > 0) {
        const used = Number.isFinite(onDemandUsed) ? Math.max(0, onDemandUsed) : 0;
        const remaining = Math.max(0, onDemandCap - used);
        quotas["on_demand"] = {
          displayName: "On-Demand Credits",
          used,
          total: onDemandCap,
          remaining,
          remainingPercentage: Math.max(0, Math.min(100, Math.round((remaining / onDemandCap) * 100))),
          resetAt: periodEnd,
          unlimited: false,
          recurring: true,
        };
      } else if (Number.isFinite(onDemandUsed) && onDemandUsed > 0) {
        quotas["on_demand"] = {
          displayName: "On-Demand Credits",
          used: onDemandUsed,
          total: onDemandUsed,
          remaining: 0,
          remainingPercentage: 0,
          resetAt: periodEnd,
          unlimited: false,
          recurring: true,
        };
      }

      const prepaid = unwrapVal(config?.prepaidBalance ?? config?.prepaid_balance, NaN);
      if (Number.isFinite(prepaid) && prepaid > 0) {
        quotas["prepaid"] = {
          displayName: "Prepaid Balance",
          used: 0,
          total: prepaid,
          remaining: prepaid,
          remainingPercentage: 100,
          resetAt: null,
          unlimited: false,
          recurring: false,
        };
      }

      const usedPct = unwrapVal(
        config?.creditUsagePercent ??
          config?.credit_usage_percent ??
          config?.weeklyUsagePercent ??
          config?.weekly_usage_percent ??
          config?.includedUsagePercent ??
          config?.included_usage_percent,
        NaN
      );
      if (Number.isFinite(usedPct) && usedPct >= 0) {
        const clampedUsed = Math.max(0, Math.min(100, Math.round(usedPct)));
        const remaining = Math.max(0, 100 - clampedUsed);
        quotas["weekly_supergrok"] = {
          displayName: "Weekly SuperGrok",
          used: clampedUsed,
          total: 100,
          remaining,
          remainingPercentage: remaining,
          resetAt: periodEnd,
          unlimited: false,
          recurring: true,
        };
      }
    }

    let grpcStatus = 0;
    if (!quotas["weekly_supergrok"]) {
      try {
        const grpcRes = await fetchFn(GRPC_CREDITS_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/grpc-web+proto",
            "x-grpc-web": "1",
            "User-Agent": GROK_CLIENT_UA,
            "x-xai-token-auth": "xai-grok-cli",
            "x-grok-client-version": GROK_CLIENT_VERSION,
          },
          body: GRPC_WEB_EMPTY_REQUEST_FRAME,
          signal: AbortSignal.timeout(4000),
        });
        grpcStatus = grpcRes.status;
        if (grpcRes.ok) {
          const buf = Buffer.from(await grpcRes.arrayBuffer());
          const decoded = decodeGrokCreditsFrame(buf);
          if (decoded) {
            quotas["weekly_supergrok"] = {
              displayName: "Weekly SuperGrok",
              used: decoded.percentUsed,
              total: 100,
              remaining: 100 - decoded.percentUsed,
              remainingPercentage: 100 - decoded.percentUsed,
              resetAt: parseResetTime(decoded.resetAt) || periodEnd,
              unlimited: false,
              recurring: true,
            };
          }
        }
      } catch {}
    }

    if (Object.keys(quotas).length === 0) {
      const authRejected =
        billingStatus === 401 ||
        billingStatus === 403 ||
        grpcStatus === 401 ||
        grpcStatus === 403 ||
        userStatus === 401 ||
        userStatus === 403;
      if (authRejected) {
        return {
          plan,
          message: "Grok token expired or unauthorized. Please re-authenticate.",
        };
      }
      if (billingStatus >= 400) {
        return { plan, message: `Grok billing API error (${billingStatus}).` };
      }
      return {
        plan,
        message: "Grok connected. No active quota metrics returned.",
      };
    }

    return {
      plan,
      quotas,
    };
  } catch (err: any) {
    return { plan: "Grok", message: `Failed to fetch Grok usage: ${err.message}` };
  }
}
