import crypto from "node:crypto";
import type { RawProviderQuotaResult } from "../../../core/usage/types.js";
import { parseMimoPlatformTokenPlanResponse } from "./tokenPlanParser.js";

export const MIMO_PLATFORM_SIGN_KEY_URL = "https://mimo.mi.com/platform/api/v1/user/sign-key";
export const MIMO_PLATFORM_USAGE_URL = "https://mimo.mi.com/platform/api/v1/tokenPlan/usage";
export const MIMO_PLATFORM_DETAIL_URL = "https://mimo.mi.com/platform/api/v1/tokenPlan/detail";
export const MIMO_PLATFORM_REFERER = "https://mimo.mi.com/platform/console/plan-manage";

const MIMO_PLATFORM_SYNC_BUDGET_MS = 7000;
const REQUEST_TIMEOUT_MS = 4500;
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";

const SIGN_RETRY_CODES = new Set([
  "SIGN_KEY_MISSING",
  "SIGN_MISSING",
  "SIGN_INVALID",
  "TIMESTAMP_INVALID",
]);

interface CachedSignState {
  signKey: string;
  epoch: number;
  expiresAtMs: number;
  clockOffsetMs: number;
}

const signKeyCache = new Map<string, CachedSignState>();

export function clearMimoPlatformSignCache(): void {
  signKeyCache.clear();
}

export function extractMimoPlatformCookie(providerSpecificData?: Record<string, any>): string {
  if (!providerSpecificData || typeof providerSpecificData !== "object") return "";
  const candidates = [providerSpecificData.mimoCookie, providerSpecificData.cookie];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    let cleaned = raw
      .replace(/^cookie:\s*/i, "")
      .replace(/[\r\n]+/g, " ")
      .trim();
    if (
      (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
      (cleaned.startsWith('"') && cleaned.endsWith('"'))
    ) {
      cleaned = cleaned.slice(1, -1).trim();
    }
    if (!cleaned || cleaned === "••••••••") continue;
    return cleaned;
  }
  return "";
}

function getTimeoutSignal(deadline: number, maxMs = REQUEST_TIMEOUT_MS): AbortSignal | null {
  const remaining = deadline - Date.now();
  if (remaining < 200) return null;
  return AbortSignal.timeout(Math.min(maxMs, remaining));
}

function parseServerTimeOffset(res: Response, fallbackOffsetMs = 0): number {
  const raw = res.headers?.get?.("x-server-time");
  if (!raw) return fallbackOffsetMs;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return fallbackOffsetMs;
  const serverMs = num > 1e12 ? num : num * 1000;
  return serverMs - Date.now();
}

function buildPlatformBaseHeaders(cookie: string): Record<string, string> {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return {
    Cookie: cookie,
    Accept: "application/json",
    "Accept-Language": "en",
    Referer: MIMO_PLATFORM_REFERER,
    "User-Agent": BROWSER_UA,
    "X-TimeZone": timeZone,
  };
}

export function buildMimoPlatformSignHeaders(
  method: string,
  urlStr: string,
  body: string,
  signState: { signKey: string; epoch: number; clockOffsetMs?: number },
  nowMs: number = Date.now()
): Record<string, string> {
  const u = new URL(urlStr);
  const pathForSign = u.pathname.startsWith("/platform/")
    ? u.pathname.slice("/platform".length)
    : u.pathname === "/platform"
    ? "/"
    : u.pathname;
  const rawSearch = u.search.startsWith("?") ? u.search.slice(1) : u.search;
  const sortedQuery = rawSearch.split("&").filter(Boolean).sort().join("&");
  const bodyHash = body ? crypto.createHash("sha256").update(body, "utf8").digest("hex") : "";
  const timestamp = String(Math.floor((nowMs + (signState.clockOffsetMs || 0)) / 1000));
  const canonical = [method.toUpperCase(), pathForSign, sortedQuery, bodyHash, timestamp].join("\n");
  const xSign = crypto.createHmac("sha256", signState.signKey).update(canonical, "utf8").digest("hex");

  return {
    "X-Sign": xSign,
    "X-Timestamp": timestamp,
    "X-Key-Epoch": String(signState.epoch),
  };
}

function cookieCacheKey(cookie: string): string {
  return crypto.createHash("sha256").update(cookie, "utf8").digest("hex");
}

async function resolvePlatformSignKey(
  cookie: string,
  fetchFn: typeof fetch,
  deadline: number,
  forceRefresh = false
): Promise<{ state?: CachedSignState; authExpired?: boolean }> {
  const key = cookieCacheKey(cookie);
  const existing = signKeyCache.get(key);
  if (!forceRefresh && existing && existing.expiresAtMs - Date.now() > 60_000) {
    return { state: existing };
  }

  const signal = getTimeoutSignal(deadline);
  if (!signal) return {};

  try {
    const res = await fetchFn(MIMO_PLATFORM_SIGN_KEY_URL, {
      method: "GET",
      headers: buildPlatformBaseHeaders(cookie),
      signal,
    });

    const clockOffsetMs = parseServerTimeOffset(res, existing?.clockOffsetMs || 0);
    if (res.status === 401 || res.status === 403) {
      signKeyCache.delete(key);
      return { authExpired: true };
    }

    const json: any = await res.json().catch(() => null);
    if (!res.ok || !json) {
      if (json?.code === 401 || json?.code === "UNAUTHORIZED") {
        signKeyCache.delete(key);
        return { authExpired: true };
      }
      return {};
    }

    const data = json?.data ?? json;
    const signKey = typeof data?.signKey === "string" ? data.signKey : "";
    const epoch = Number(data?.epoch);
    const expiresAtSec = Number(data?.expiresAt);
    if (!signKey || !Number.isFinite(epoch)) return {};

    const expiresAtMs = (Number.isFinite(expiresAtSec) ? expiresAtSec : epoch + 86400) * 1000;
    const nextState: CachedSignState = { signKey, epoch, expiresAtMs, clockOffsetMs };
    if (signKeyCache.size > 100) signKeyCache.clear();
    signKeyCache.set(key, nextState);
    return { state: nextState };
  } catch {
    return {};
  }
}

async function fetchSignedPlatformJson(
  urlStr: string,
  cookie: string,
  initialSignState: CachedSignState,
  fetchFn: typeof fetch,
  deadline: number
): Promise<{ data?: any; authExpired?: boolean }> {
  const key = cookieCacheKey(cookie);
  let signState = initialSignState;

  for (let attempt = 0; attempt < 2; attempt++) {
    const signal = getTimeoutSignal(deadline);
    if (!signal) return {};

    try {
      const res = await fetchFn(urlStr, {
        method: "GET",
        headers: {
          ...buildPlatformBaseHeaders(cookie),
          ...buildMimoPlatformSignHeaders("GET", urlStr, "", signState),
        },
        signal,
      });

      signState.clockOffsetMs = parseServerTimeOffset(res, signState.clockOffsetMs);
      if (res.status === 401 || res.status === 403) {
        signKeyCache.delete(key);
        return { authExpired: true };
      }

      const json: any = await res.json().catch(() => null);
      const errCode = typeof json?.code === "string" ? json.code : "";
      if (attempt === 0 && SIGN_RETRY_CODES.has(errCode)) {
        const needNewKey = errCode !== "TIMESTAMP_INVALID";
        if (needNewKey) signKeyCache.delete(key);
        const refreshed = await resolvePlatformSignKey(cookie, fetchFn, deadline, needNewKey);
        if (refreshed.authExpired) return { authExpired: true };
        if (refreshed.state) {
          signState = refreshed.state;
          continue;
        }
        return {};
      }

      if (!res.ok || !json) return {};
      if (json.code !== undefined && json.code !== 0 && json.code !== 200) return {};
      return { data: "data" in json ? json.data : json };
    } catch {
      return {};
    }
  }

  return {};
}

export async function fetchMimoPlatformTokenPlanUsage(
  cookie: string,
  fetchFn: typeof fetch = globalThis.fetch,
  options?: { fallbackPlanName?: string; timeoutBudgetMs?: number }
): Promise<RawProviderQuotaResult> {
  const deadline = Date.now() + (options?.timeoutBudgetMs ?? MIMO_PLATFORM_SYNC_BUDGET_MS);
  const fallbackPlanName = options?.fallbackPlanName || "Xiaomi MiMo Token Plan";

  const signKeyResult = await resolvePlatformSignKey(cookie, fetchFn, deadline);
  if (signKeyResult.authExpired) {
    return {
      plan: `${fallbackPlanName} (Cookie Expired)`,
      error: "MiMo platform cookie expired or unauthorized. Please update your mimo.mi.com Cookie in Edit Account.",
      quotas: {},
    };
  }
  if (!signKeyResult.state) {
    return {
      plan: fallbackPlanName,
      error: "Failed to obtain mimo.mi.com signing key. Check your cookie or network connection.",
      quotas: {},
    };
  }

  const [usageRes, detailRes] = await Promise.all([
    fetchSignedPlatformJson(MIMO_PLATFORM_USAGE_URL, cookie, signKeyResult.state, fetchFn, deadline),
    fetchSignedPlatformJson(MIMO_PLATFORM_DETAIL_URL, cookie, signKeyResult.state, fetchFn, deadline),
  ]);

  if (usageRes.authExpired || detailRes.authExpired) {
    return {
      plan: `${fallbackPlanName} (Cookie Expired)`,
      error: "MiMo platform cookie expired or unauthorized. Please update your mimo.mi.com Cookie in Edit Account.",
      quotas: {},
    };
  }

  if (!usageRes.data) {
    return {
      plan: fallbackPlanName,
      error: "Failed to fetch Token Plan usage from mimo.mi.com.",
      quotas: {},
    };
  }

  return parseMimoPlatformTokenPlanResponse(usageRes.data, detailRes.data, fallbackPlanName);
}
