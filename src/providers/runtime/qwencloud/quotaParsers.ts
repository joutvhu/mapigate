import type { RawQuotaBucket } from "../../../core/usage/types.js";
import { parseResetTime, toFiniteNumber } from "../../../core/usage/utils.js";

export const QWENCLOUD_FREE_TOKENS_PER_MODEL = 1_000_000;

export function extractQwenCookie(providerSpecificData?: Record<string, any>): string {
  if (!providerSpecificData || typeof providerSpecificData !== "object") return "";
  const candidates = [
    providerSpecificData.qwenCookie,
    providerSpecificData.cookie,
    providerSpecificData.refreshToken,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    let cleaned = raw
      .replace(/^cookie:\s*/i, "")
      .replace(/[\r\n]+/g, " ")
      .trim();
    if (!cleaned || cleaned === "••••••••") continue;

    // If user pasted only the raw login_qwencloud_ticket value from DevTools Application -> Cookies,
    // wrap it as a cookie pair (avoid treating trailing base64 '=' / '==' padding as a cookie name).
    if (!cleaned.includes(";")) {
      const eqIdx = cleaned.indexOf("=");
      const isTrailingEqualsPadding = eqIdx !== -1 && /^=+$/.test(cleaned.slice(eqIdx));
      const hasNamedPair = eqIdx > 0 && !isTrailingEqualsPadding && /^[A-Za-z0-9_.-]{2,40}$/.test(cleaned.slice(0, eqIdx).trim());
      if (!hasNamedPair) {
        cleaned = `login_qwencloud_ticket=${cleaned}`;
      }
    }

    return cleaned;
  }
  return "";
}

export function extractCookiePair(cookieHeader: string, name: string): string | undefined {
  if (!cookieHeader || !name) return undefined;
  const target = name.trim().toLowerCase();
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim().toLowerCase();
    if (key === target) {
      const val = part.slice(eqIdx + 1).trim();
      return val || undefined;
    }
  }
  return undefined;
}

export function unwrapGatewayData(json: any): any {
  if (!json || typeof json !== "object") return null;
  let cur = json;
  for (let i = 0; i < 4; i++) {
    if (!cur || typeof cur !== "object") break;
    if (cur.Data && typeof cur.Data === "object") {
      cur = cur.Data;
      continue;
    }
    if (cur.data && typeof cur.data === "object") {
      cur = cur.data;
      continue;
    }
    break;
  }
  return cur;
}

export function isCookieAuthFailure(status: number, json?: any): boolean {
  if (status === 401 || status === 403) return true;
  if (!json || typeof json !== "object") return false;

  if (json.needLogin === true || json.NeedLogin === true) return true;
  const code = String(json.code ?? json.Code ?? "").toLowerCase();
  if (
    code === "401" ||
    code === "403" ||
    code.includes("notlogin") ||
    code.includes("not_login") ||
    code.includes("unauth") ||
    code.includes("invalidsectoken") ||
    code.includes("sessionexpired") ||
    code.includes("loginrequired")
  ) {
    return true;
  }

  const msg = String(json.message ?? json.Message ?? json.msg ?? "").toLowerCase();
  if (
    (json.success === false || json.Success === false) &&
    /(not login|not logged|unauth|expired|invalid.*token|login required|cookie)/i.test(msg)
  ) {
    return true;
  }
  return false;
}

export interface ParsedQwenPlanResult {
  plan?: string;
  quotas: Record<string, RawQuotaBucket>;
  authExpired?: boolean;
}

export function parseTeamTokenPlanResponse(json: any): ParsedQwenPlanResult {
  if (isCookieAuthFailure(200, json)) {
    return { quotas: {}, authExpired: true };
  }

  const data = unwrapGatewayData(json);
  const groups = Array.isArray(data?.SubscriptionGroupList)
    ? data.SubscriptionGroupList
    : Array.isArray(json?.SubscriptionGroupList)
    ? json.SubscriptionGroupList
    : [];

  const quotas: Record<string, RawQuotaBucket> = {};
  const specTypes: string[] = [];

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (!group || typeof group !== "object") continue;

    const specType = typeof group.SpecType === "string" ? group.SpecType.trim() : "";
    if (specType) specTypes.push(specType);

    const resetAt = parseResetTime(
      group.NextCycleFlushTime ?? group.nextCycleFlushTime ?? group.FlushTime
    );
    const equityList = Array.isArray(group.EquityList) ? group.EquityList : [];
    const creditEquity = equityList.find(
      (eq: any) =>
        eq &&
        typeof eq === "object" &&
        String(eq.EquityCode ?? eq.equityCode ?? "").toLowerCase() === "credit_value"
    );

    if (!creditEquity) continue;

    const total = toFiniteNumber(creditEquity.TotalValue ?? creditEquity.totalValue, 0);
    const surplus = toFiniteNumber(creditEquity.SurplusValue ?? creditEquity.surplusValue, 0);
    if (total <= 0) continue;

    const remaining = Math.max(0, Math.min(total, surplus));
    const used = Math.max(0, Number((total - remaining).toFixed(2)));
    const remainingPercentage = Math.max(0, Math.min(100, Math.round((remaining / total) * 100)));

    const key = groups.length === 1 ? "team_credits" : `team_credits_${i + 1}`;
    const displayName =
      groups.length === 1 || !specType ? "Team Credits" : `Team Credits (${specType})`;

    quotas[key] = {
      displayName,
      used,
      total,
      remaining,
      remainingPercentage,
      resetAt,
      unlimited: false,
      recurring: true,
    };
  }

  const plan =
    specTypes.length > 0
      ? `Team Token Plan (${specTypes[0]})`
      : Object.keys(quotas).length > 0
      ? "Team Token Plan"
      : undefined;

  return { plan, quotas };
}
