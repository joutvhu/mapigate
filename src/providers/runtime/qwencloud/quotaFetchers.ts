import {
  extractCookiePair,
  isCookieAuthFailure,
  parseTeamTokenPlanResponse,
  unwrapGatewayData,
  type ParsedQwenPlanResult,
} from "./quotaParsers.js";
import { parseIndividualTokenPlanResponse } from "./individualQuotaParser.js";

export const QWENCLOUD_USER_INFO_URL = "https://home.qwencloud.com/tool/user/info.json";
export const QWENCLOUD_HOME_API_URL = "https://home.qwencloud.com/data/api.json";
export const QWENCLOUD_CS_API_URL = "https://cs-data.qwencloud.com/data/api.json";

export const QWENCLOUD_SYNC_BUDGET_MS = 6500;
const USER_INFO_TIMEOUT_MS = 2500;
const HUMAN_INFO_TIMEOUT_MS = 1800;
const PLAN_ENDPOINT_TIMEOUT_MS = 2500;

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";

function buildBrowserHeaders(cookie: string, contentType?: string): Record<string, string> {
  return {
    Cookie: cookie,
    Accept: "application/json",
    Origin: "https://home.qwencloud.com",
    Referer: "https://home.qwencloud.com/",
    "User-Agent": BROWSER_UA,
    ...(contentType ? { "Content-Type": contentType } : {}),
  };
}

function getTimeoutSignal(deadline: number, maxMs: number): AbortSignal | null {
  const remaining = deadline - Date.now();
  if (remaining < 200) return null;
  return AbortSignal.timeout(Math.min(maxMs, remaining));
}

export async function resolveSecToken(
  cookie: string,
  fetchFn: typeof fetch,
  deadline: number = Date.now() + QWENCLOUD_SYNC_BUDGET_MS
): Promise<{ secToken?: string; authExpired?: boolean }> {
  let secToken = extractCookiePair(cookie, "sec_token");
  const signal = getTimeoutSignal(deadline, USER_INFO_TIMEOUT_MS);

  if (signal) {
    try {
      const res = await fetchFn(QWENCLOUD_USER_INFO_URL, {
        method: "GET",
        headers: buildBrowserHeaders(cookie),
        signal,
      });

      if (res.status === 401 || res.status === 403) {
        return { authExpired: true };
      }

      if (res.ok) {
        const json: any = await res.json().catch(() => null);
        if (json === null || isCookieAuthFailure(res.status, json)) {
          return { authExpired: true };
        }
        const data = unwrapGatewayData(json);
        const resolvedToken = data?.secToken ?? data?.sec_token ?? json?.data?.secToken;
        if (typeof resolvedToken === "string" && resolvedToken.trim()) {
          secToken = resolvedToken.trim();
        }
      }
    } catch {
      // Fall back to sec_token from cookie if available
    }
  }

  if (!secToken) {
    return { authExpired: true };
  }

  return { secToken };
}

async function resolveNbid(
  cookie: string,
  secToken: string,
  fetchFn: typeof fetch,
  deadline: number
): Promise<{ nbid?: string; authExpired?: boolean }> {
  const remaining = deadline - Date.now();
  if (remaining <= 1500) {
    return {};
  }

  const signal = getTimeoutSignal(deadline, Math.min(HUMAN_INFO_TIMEOUT_MS, Math.floor(remaining / 2)));
  if (!signal) {
    return {};
  }

  try {
    const form = new URLSearchParams({
      product: "ea-service",
      action: "LoadHumanInfo",
      sec_token: secToken,
      region: "cn-hangzhou",
      language: "zh-CN",
      params: "{}",
    });
    const humanRes = await fetchFn(
      `${QWENCLOUD_HOME_API_URL}?product=ea-service&action=LoadHumanInfo`,
      {
        method: "POST",
        headers: buildBrowserHeaders(cookie, "application/x-www-form-urlencoded"),
        body: form.toString(),
        signal,
      }
    );

    if (humanRes.status === 401 || humanRes.status === 403) {
      return { authExpired: true };
    }

    if (humanRes.ok) {
      const humanJson: any = await humanRes.json().catch(() => null);
      if (humanJson === null || isCookieAuthFailure(humanRes.status, humanJson)) {
        return { authExpired: true };
      }
      const humanData = unwrapGatewayData(humanJson);
      const rawNbid =
        humanData?.Nbid ??
        humanData?.nbid ??
        humanData?.userInfo?.Nbid ??
        humanData?.userInfo?.nbid;
      if (rawNbid !== undefined && rawNbid !== null && String(rawNbid).trim()) {
        return { nbid: String(rawNbid).trim() };
      }
    }
  } catch {
    // Nbid is optional
  }

  return {};
}

export async function fetchTeamTokenPlan(
  cookie: string,
  secToken: string,
  fetchFn: typeof fetch,
  deadline: number = Date.now() + QWENCLOUD_SYNC_BUDGET_MS
): Promise<ParsedQwenPlanResult> {
  try {
    const humanInfo = await resolveNbid(cookie, secToken, fetchFn, deadline);
    if (humanInfo.authExpired) {
      return { quotas: {}, authExpired: true };
    }

    const signal = getTimeoutSignal(deadline, PLAN_ENDPOINT_TIMEOUT_MS);
    if (!signal) {
      return { quotas: {} };
    }

    const params: Record<string, any> = {
      productCode: "sfm_tokenplanteams_dp_intl",
    };
    if (humanInfo.nbid) {
      params.Nbid = humanInfo.nbid;
    }

    const form = new URLSearchParams({
      product: "BssOpenAPI-V3",
      action: "GetSeatSubscriptionSummary",
      sec_token: secToken,
      region: "cn-hangzhou",
      language: "zh-CN",
      params: JSON.stringify(params),
    });

    const url = `${QWENCLOUD_HOME_API_URL}?product=BssOpenAPI-V3&action=GetSeatSubscriptionSummary`;
    const res = await fetchFn(url, {
      method: "POST",
      headers: buildBrowserHeaders(cookie, "application/x-www-form-urlencoded"),
      body: form.toString(),
      signal,
    });

    if (res.status === 401 || res.status === 403) {
      return { quotas: {}, authExpired: true };
    }
    if (!res.ok) {
      return { quotas: {} };
    }

    const json: any = await res.json().catch(() => null);
    if (json === null) {
      return { quotas: {}, authExpired: true };
    }
    return parseTeamTokenPlanResponse(json);
  } catch {
    return { quotas: {} };
  }
}

async function postCsTokenPlanEndpoint(
  endpoint: "usage" | "subscription" | "quota-config",
  cookie: string,
  secToken: string,
  fetchFn: typeof fetch,
  signal: AbortSignal
): Promise<{ status: number; ok: boolean; json: any }> {
  const api = `zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/${endpoint}`;
  const url = `${QWENCLOUD_CS_API_URL}?product=sfm_bailian&action=IntlBroadScopeAspnGateway&api=${encodeURIComponent(api)}`;
  const form = new URLSearchParams({
    product: "sfm_bailian",
    action: "IntlBroadScopeAspnGateway",
    api,
    sec_token: secToken,
    region: "ap-southeast-1",
    params: "{}",
  });

  const res = await fetchFn(url, {
    method: "POST",
    headers: buildBrowserHeaders(cookie, "application/x-www-form-urlencoded"),
    body: form.toString(),
    signal,
  });

  const json = res.ok ? await res.json().catch(() => null) : null;
  return { status: res.status, ok: res.ok, json };
}

export async function fetchIndividualTokenPlan(
  cookie: string,
  secToken: string,
  fetchFn: typeof fetch,
  deadline: number = Date.now() + QWENCLOUD_SYNC_BUDGET_MS
): Promise<ParsedQwenPlanResult> {
  try {
    const signal = getTimeoutSignal(deadline, PLAN_ENDPOINT_TIMEOUT_MS);
    if (!signal) {
      return { quotas: {} };
    }

    const fallback = { status: 0, ok: false, json: null };
    const [usageRes, subRes, cfgRes] = await Promise.all([
      postCsTokenPlanEndpoint("usage", cookie, secToken, fetchFn, signal).catch(() => fallback),
      postCsTokenPlanEndpoint("subscription", cookie, secToken, fetchFn, signal).catch(() => fallback),
      postCsTokenPlanEndpoint("quota-config", cookie, secToken, fetchFn, signal).catch(() => fallback),
    ]);

    const responses = [usageRes, subRes, cfgRes];
    if (
      responses.some(
        (r) => r.status === 401 || r.status === 403 || (r.ok && r.json === null)
      )
    ) {
      return { quotas: {}, authExpired: true };
    }

    return parseIndividualTokenPlanResponse(usageRes.json, subRes.json, cfgRes.json);
  } catch {
    return { quotas: {} };
  }
}
