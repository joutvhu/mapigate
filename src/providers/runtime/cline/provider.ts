import { OpenAiCompatibleProvider } from "../../core/base/openAiProvider.js";
import {
  extractTokenFromAccount,
  mergeHeadersCaseInsensitive,
  probeFetch,
  unpackRawToken,
} from "../../core/base/baseProvider.js";
import type { ProviderRequestContext, ProviderProbeContext, ProviderProbeResult } from "../../core/types.js";
import type { ProviderUsageContext, RawProviderQuotaResult } from "../../../core/usage/types.js";
import { metadata } from "./metadata.js";
import { getClineUsage, getClineAccessToken } from "./quota.js";

export { getClineAccessToken };

export class ClineProvider extends OpenAiCompatibleProvider {
  public override readonly id = metadata.id;
  public override readonly name = metadata.name;
  public override readonly defaultFormat = metadata.format || "openai";

  public override supportsQuota(): boolean {
    return true;
  }

  public async fetchQuota(context: ProviderUsageContext): Promise<RawProviderQuotaResult> {
    return await getClineUsage(context.account.rawApiKey, { proxyUrl: context.proxyUrl });
  }

  public override async buildHeaders(context: ProviderRequestContext): Promise<Record<string, string>> {
    const headers = await super.buildHeaders(context);
    const rawApiKey = extractTokenFromAccount(context.account) || context.account?.rawApiKey || "";
    if (rawApiKey) {
      const accessToken = getClineAccessToken(rawApiKey);
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }
    }
    headers["X-Title"] = "Cline";
    headers["HTTP-Referer"] = "https://cline.bot";
    return headers;
  }

  public override async probeModels(context: ProviderProbeContext): Promise<ProviderProbeResult | null> {
    const token = context.apiKey
      ? unpackRawToken(context.apiKey)
      : extractTokenFromAccount(context.account);

    if (!token) {
      return {
        success: false,
        error: "Cline access token or ClinePass API key is required (starts with clp_... or sign in via OAuth).",
      };
    }

    const accessToken = getClineAccessToken(token);
    const timeoutMs = context.timeoutMs || 8000;
    const url = "https://api.cline.bot/api/v1/users/me";

    const reqHeaders = mergeHeadersCaseInsensitive(
      {
        Authorization: `Bearer ${accessToken}`,
        "HTTP-Referer": "https://cline.bot",
        "X-Title": "Cline",
        Accept: "application/json",
      },
      context.customHeaders
    );

    try {
      const res = await probeFetch(url, {
        method: "GET",
        headers: reqHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok || res.status === 200) {
        return {
          success: true,
          endpointUrl: url,
          models: metadata.models.map((m) => ({ id: m.id, name: m.name, contextLength: m.contextLength })),
          count: metadata.models.length,
        };
      }

      if (res.status === 401 || res.status === 403) {
        return {
          success: false,
          error: `Authentication failed (HTTP ${res.status}): Invalid Cline credentials`,
          authError: "Invalid credentials",
        };
      }

      const errText = await res.text().catch(() => "");
      return {
        success: false,
        error: `Endpoint ${url} returned HTTP ${res.status}: ${errText.slice(0, 100)}`,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: `Failed to connect to Cline API: ${msg}`,
      };
    }
  }
}

export default ClineProvider;
