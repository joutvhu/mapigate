import { OpenAiCompatibleProvider } from "../../core/base/openAiProvider.js";
import { extractTokenFromAccount } from "../../core/base/baseProvider.js";
import type { ProviderRequestContext, ProviderProbeContext, ProviderProbeResult, ModelCallResult } from "../../core/types.js";
import type { ProviderUsageContext, RawProviderQuotaResult } from "../../../core/usage/types.js";
import { getKiroUsage, resolveDefaultProfileArn } from "./quota.js";
import { getPublicDnsAgent } from "../../../shared/utils/dnsResolver.js";
import { fetch as undiciFetch } from "undici";
import { extractModelsFromPayload } from "../../../core/scanner/payloadExtractor.js";
import { executeKiro } from "./executor.js";
import { refreshKiroToken } from "./auth.js";

import { buildKiroServiceEndpoint, normalizeKiroUpstreamModelId } from "./models.js";
import { KIRO_DEFAULT_REGION, KIRO_USER_AGENT, resolveKiroTokenType } from "./constants.js";
export { normalizeKiroUpstreamModelId };

export class KiroProvider extends OpenAiCompatibleProvider {
  public override readonly id = "kiro";
  public override readonly name = "Kiro API";
  public override readonly defaultFormat = "openai";

  public override supportsQuota(): boolean {
    return true;
  }

  public async execute(
    context: ProviderRequestContext,
    _dispatchSingleModel?: any
  ): Promise<ModelCallResult> {
    return await executeKiro(context, this);
  }

  public async handleAuthRefresh(
    context: ProviderRequestContext,
    status: number
  ): Promise<boolean> {
    if ((status !== 401 && status !== 403) || !context.account) return false;
    const refreshed = await refreshKiroToken(context.account);
    return Boolean(refreshed);
  }

  public async fetchQuota(context: ProviderUsageContext): Promise<RawProviderQuotaResult> {
    return await getKiroUsage(context.account.rawApiKey, context.account.providerSpecificData);
  }

  public override transformRequestBody(context: ProviderRequestContext): any {
    const targetModel = normalizeKiroUpstreamModelId(context.targetModel);
    const converted = super.transformRequestBody({ ...context, targetModel });
    converted.model = targetModel;
    return converted;
  }

  public override buildUrl(context: ProviderRequestContext): string {
    const accountBase = (context.account?.providerSpecificData?.baseUrl || "").trim();
    if (accountBase) return accountBase;

    const psd = (context.account?.providerSpecificData || {}) as Record<string, any>;
    const authMethod = psd.authMethod;
    const region = String(psd.region || "").trim() || KIRO_DEFAULT_REGION;

    if (authMethod === "external_idp") {
      return `${buildKiroServiceEndpoint("codewhisperer", region)}/generateAssistantResponse`;
    }
    if (authMethod === "api-key" || authMethod === "api_key") {
      return `${buildKiroServiceEndpoint("q", region)}/generateAssistantResponse`;
    }

    const provBase = (context.provider?.baseUrl || "").trim();
    if (provBase) return provBase;

    return `${buildKiroServiceEndpoint("runtime", region)}/v1/responses`;
  }

  public override async buildHeaders(context: ProviderRequestContext): Promise<Record<string, string>> {
    const headers = await super.buildHeaders(context);
    const psd = (context.account?.providerSpecificData || {}) as Record<string, any>;
    const authMethod = psd.authMethod;

    const tokenType = resolveKiroTokenType(authMethod);
    if (tokenType) {
      headers["TokenType"] = authMethod === "api-key" || authMethod === "api_key" ? tokenType : tokenType;
    }

    const bearerToken = extractTokenFromAccount(context.account);
    if (bearerToken) {
      headers["x-amz-sso-bearer"] = bearerToken;
    }
    headers["x-amzn-kiro-agent-mode"] = "spec";
    headers["x-amzn-codewhisperer-machine-id"] = "kiro-desktop";

    const profileArn = psd.profileArn;
    if (profileArn) {
      headers["x-amzn-codewhisperer-profile-arn"] = profileArn;
    }

    return headers;
  }

  public override async probeModels(context: ProviderProbeContext): Promise<ProviderProbeResult | null> {
    const timeoutMs = context.timeoutMs || 8000;
    const region = String(context.region || context.account?.providerSpecificData?.region || "").trim() || KIRO_DEFAULT_REGION;

    const token = (context.apiKey || context.account?.providerSpecificData?.accessToken || context.account?.rawApiKey || "").trim();
    const profileArn = context.account?.providerSpecificData?.profileArn || resolveDefaultProfileArn(context.account?.providerSpecificData?.authMethod);

    const authMethod = context.account?.providerSpecificData?.authMethod;
    const tokenType = resolveKiroTokenType(authMethod);

    // Enforce Coral JSON RPC headers (customHeaders must not override Content-Type or Accept)
    const baseHeaders: Record<string, string> = {
      ...(context.customHeaders || {}),
      "x-amz-user-agent": KIRO_USER_AGENT,
      "user-agent": KIRO_USER_AGENT,
      "Content-Type": "application/x-amz-json-1.0",
      "Accept": "application/json",
    };

    if (token) {
      baseHeaders["Authorization"] = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
    }
    if (tokenType) {
      baseHeaders[authMethod === "api-key" || authMethod === "api_key" ? "tokentype" : "TokenType"] = tokenType;
    }

    const mgmtUrl = buildKiroServiceEndpoint("management", region);
    const cwUrl = buildKiroServiceEndpoint("codewhisperer", region);
    const qUrl = buildKiroServiceEndpoint("q", region);

    const candidates = [
      { url: mgmtUrl, target: "KiroControlPlaneBearerService.ListAvailableModels" },
      { url: mgmtUrl, target: "AmazonCodeWhispererService.ListAvailableModels" },
      { url: cwUrl, target: "AmazonCodeWhispererService.ListAvailableModels" },
      { url: qUrl, target: "AmazonCodeWhispererService.ListAvailableModels" },
    ];

    const MAX_PAGES = 10;
    let lastError: string | undefined;

    for (const { url, target } of candidates) {
      const mergedModels: any[] = [];
      let defaultModel: any = undefined;
      let nextToken: string | undefined = undefined;
      let pageFailed = false;

      for (let page = 0; page < MAX_PAGES; page++) {
        try {
          const res = ((await undiciFetch(url, {
            method: "POST",
            headers: {
              ...baseHeaders,
              "x-amz-target": target,
            },
            body: JSON.stringify({
              origin: "AI_EDITOR",
              ...(profileArn ? { profileArn } : {}),
              ...(nextToken ? { nextToken } : {}),
            }),
            signal: AbortSignal.timeout(timeoutMs),
            dispatcher: getPublicDnsAgent(),
          })) as unknown as globalThis.Response);

          if (res.ok || res.status === 200) {
            const payload: any = await res.json();
            // Check for Coral exception payloads returned with HTTP 200
            if (payload?.__type?.includes("Exception") || payload?.Output?.__type?.includes("Exception")) {
              lastError = payload?.message || payload?.Output?.message || "Unknown Coral service exception";
              pageFailed = true;
              break;
            }

            if (!defaultModel && payload?.defaultModel) {
              defaultModel = payload.defaultModel;
            }
            if (Array.isArray(payload?.models) && payload.models.length > 0) {
              mergedModels.push(...payload.models);
            } else if (page === 0) {
              const directExtracted = extractModelsFromPayload(payload, this.id);
              if (directExtracted.length > 0) {
                return {
                  success: true,
                  endpointUrl: url,
                  models: directExtracted,
                  count: directExtracted.length,
                };
              }
            }

            nextToken = typeof payload?.nextToken === "string" && payload.nextToken ? payload.nextToken : undefined;
            if (!nextToken) break;
          } else {
            lastError = `Endpoint ${url} returned HTTP ${res.status}: ${res.statusText}`;
            pageFailed = true;
            break;
          }
        } catch (err: unknown) {
          lastError = err instanceof Error ? err.message : String(err);
          pageFailed = true;
          break;
        }
      }

      if (!pageFailed || mergedModels.length > 0) {
        const models = extractModelsFromPayload(
          { ...(defaultModel ? { defaultModel } : {}), models: mergedModels },
          this.id
        );
        if (models.length > 0) {
          return {
            success: true,
            endpointUrl: url,
            models,
            count: models.length,
          };
        }
      }
    }

    return {
      success: false,
      error: lastError || "Failed to discover models from Kiro API endpoints",
    };
  }
}

export default KiroProvider;
