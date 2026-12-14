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

export async function resolveSecTokenAndNbid(
  cookie: string,
  fetchFn: typeof fetch
): Promise<{ secToken?: string; nbid?: string; authExpired?: boolean }> {
  let secToken = extractCookiePair(cookie, "sec_token");

  try {
    const res = await fetchFn(QWENCLOUD_USER_INFO_URL, {
      method: "GET",
      headers: buildBrowserHeaders(cookie),
      signal: AbortSignal.timeout(6000),
    });

    if (res.status === 401 || res.status === 403) {
      return { authExpired: true };
    }

    if (res.ok) {
      const json: any = await res.json().catch(() => null);
      if (isCookieAuthFailure(res.status, json)) {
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

  if (!secToken) {
    return { authExpired: true };
  }

  let nbid: string | undefined;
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
        signal: AbortSignal.timeout(5000),
      }
    );
    if (humanRes.ok) {
      const humanJson: any = await humanRes.json().catch(() => null);
      const humanData = unwrapGatewayData(humanJson);
      const rawNbid =
        humanData?.Nbid ??
        humanData?.nbid ??
        humanData?.userInfo?.Nbid ??
        humanData?.userInfo?.nbid;
      if (rawNbid !== undefined && rawNbid !== null && String(rawNbid).trim()) {
        nbid = String(rawNbid).trim();
      }
    }
  } catch {
    // Nbid is optional
  }

  return { secToken, nbid };
}

export async function fetchTeamTokenPlan(
  cookie: string,
  secToken: string,
  nbid: string | undefined,
  fetchFn: typeof fetch
): Promise<ParsedQwenPlanResult> {
  try {
    const params: Record<string, any> = {
      productCode: "sfm_tokenplanteams_dp_intl",
    };
    if (nbid) {
      params.Nbid = nbid;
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
      signal: AbortSignal.timeout(6000),
    });

    if (res.status === 401 || res.status === 403) {
      return { quotas: {}, authExpired: true };
    }
    if (!res.ok) {
      return { quotas: {} };
    }

    const json: any = await res.json().catch(() => null);
    return parseTeamTokenPlanResponse(json);
  } catch {
    return { quotas: {} };
  }
}

async function postCsTokenPlanEndpoint(
  endpoint: "usage" | "subscription" | "quota-config",
  cookie: string,
  secToken: string,
  fetchFn: typeof fetch
): Promise<{ status: number; json: any }> {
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
    signal: AbortSignal.timeout(6000),
  });

  const json = res.ok ? await res.json().catch(() => null) : null;
  return { status: res.status, json };
}

export async function fetchIndividualTokenPlan(
  cookie: string,
  secToken: string,
  fetchFn: typeof fetch
): Promise<ParsedQwenPlanResult> {
  try {
    const [usageRes, subRes, cfgRes] = await Promise.all([
      postCsTokenPlanEndpoint("usage", cookie, secToken, fetchFn).catch(() => ({ status: 0, json: null })),
      postCsTokenPlanEndpoint("subscription", cookie, secToken, fetchFn).catch(() => ({ status: 0, json: null })),
      postCsTokenPlanEndpoint("quota-config", cookie, secToken, fetchFn).catch(() => ({ status: 0, json: null })),
    ]);

    if (
      usageRes.status === 401 ||
      usageRes.status === 403 ||
      subRes.status === 401 ||
      subRes.status === 403
    ) {
      return { quotas: {}, authExpired: true };
    }

    return parseIndividualTokenPlanResponse(usageRes.json, subRes.json, cfgRes.json);
  } catch {
    return { quotas: {} };
  }
}
