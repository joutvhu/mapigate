import { OpenAiCompatibleProvider } from "../../core/base/openAiProvider.js";
import { AnthropicCompatibleProvider } from "../../core/base/anthropicProvider.js";
import type {
  ProviderProbeContext,
  ProviderProbeResult,
  ProviderRequestContext,
} from "../../core/types.js";
import type { ProviderUsageContext, RawProviderQuotaResult } from "../../../core/usage/types.js";
import { extractModelsFromPayload } from "../../../core/scanner/payloadExtractor.js";
import { metadata } from "./metadata.js";
import { getQwenCloudUsage } from "./quota.js";
import { normalizeQwenCloudEndpoint, resolveQwenCloudBaseUrl } from "./endpoints.js";

export { normalizeQwenCloudEndpoint, resolveQwenCloudBaseUrl };

export class QwenCloudProvider extends OpenAiCompatibleProvider {
  public override readonly id = metadata.id;
  public override readonly name = metadata.name;
  public override readonly defaultFormat = metadata.format || "openai";

  private readonly anthropicDelegate = new AnthropicCompatibleProvider({
    id: metadata.id,
    name: metadata.name,
    format: "claude",
  });

  private isAnthropicTarget(context: ProviderRequestContext): boolean {
    const fmt = (context.targetFormat || context.provider?.format || this.defaultFormat || "").toLowerCase();
    return fmt === "claude" || fmt === "anthropic";
  }

  public override supportsQuota(): boolean {
    return true;
  }

  public async fetchQuota(context: ProviderUsageContext): Promise<RawProviderQuotaResult> {
    return await getQwenCloudUsage(
      context.account.rawApiKey,
      context.account.providerSpecificData,
      context.account.id
    );
  }

  public override isRateLimitOrQuotaError(status: number, errorText?: string): boolean {
    if (super.isRateLimitOrQuotaError(status, errorText)) {
      return true;
    }
    const lower = (errorText || "").toLowerCase();
    if (!lower) return false;
    return (
      lower.includes("allocationquota") ||
      lower.includes("freetieronly") ||
      lower.includes("free_tier_only") ||
      lower.includes("throttling.ratequota") ||
      lower.includes("throttling.allocationquota") ||
      lower.includes("arrearage") ||
      lower.includes("quota_exceeded") ||
      lower.includes("free tier")
    );
  }

  public override buildUrl(context: ProviderRequestContext): string {
    const psd = (context.account?.providerSpecificData || {}) as Record<string, any>;
    const token = context.account?.rawApiKey || "";
    const isAnthropic = this.isAnthropicTarget(context);
    const providerCustomBase =
      context.provider?.baseUrl && context.provider.baseUrl !== metadata.baseUrl
        ? context.provider.baseUrl
        : undefined;
    const base = resolveQwenCloudBaseUrl(
      psd.region,
      token,
      psd.baseUrl || (!psd.region && !psd.workspaceId ? providerCustomBase : undefined),
      psd.workspaceId,
      isAnthropic
    );
    const cleanBase = base.replace(/\/+$/, "");
    return isAnthropic ? `${cleanBase}/messages` : `${cleanBase}/chat/completions`;
  }

  public override async buildHeaders(context: ProviderRequestContext): Promise<Record<string, string>> {
    if (this.isAnthropicTarget(context)) {
      return await this.anthropicDelegate.buildHeaders(context);
    }
    return await super.buildHeaders(context);
  }

  public override transformRequestBody(context: ProviderRequestContext): any {
    if (this.isAnthropicTarget(context)) {
      return this.anthropicDelegate.transformRequestBody(context);
    }
    const body = super.transformRequestBody(context);
    if (body && typeof body === "object" && "thinking" in body) {
      const next = { ...body };
      delete next.thinking;
      return next;
    }
    return body;
  }

  public override async probeModels(context: ProviderProbeContext): Promise<ProviderProbeResult | null> {
    const token = (context.apiKey || context.account?.rawApiKey || "").trim();
    if (!token) {
      return {
        success: false,
        error: "QwenCloud API key is required (e.g. sk-..., sk-ws-..., sk-sp-..., or tp-...)",
      };
    }

    const psd = (context.account?.providerSpecificData || context.providerSpecificData || {}) as Record<string, any>;
    const isAnthropic = context.format === "claude" || context.format === "anthropic";
    const rawCustomBase =
      psd.baseUrl || (context.baseUrl && context.baseUrl !== metadata.baseUrl ? context.baseUrl : undefined);
    const resolvedBase = resolveQwenCloudBaseUrl(
      psd.region || context.region,
      token,
      rawCustomBase,
      psd.workspaceId,
      isAnthropic
    );
    const timeoutMs = context.timeoutMs || 8000;

    if (isAnthropic) {
      const messagesUrl = `${resolvedBase.replace(/\/+$/, "")}/messages`;
      try {
        const res = await fetch(messagesUrl, {
          method: "POST",
          headers: {
            Authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}`,
            "x-api-key": token,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
            ...(context.customHeaders || {}),
          },
          body: JSON.stringify({
            model: "qwen3.8-max",
            max_tokens: 1,
            messages: [{ role: "user", content: "ping" }],
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.ok || res.status === 200) {
          return {
            success: true,
            endpointUrl: messagesUrl,
            models: metadata.models.map((m) => ({
              id: m.id,
              name: m.name,
              contextLength: m.contextLength,
            })),
            count: metadata.models.length,
          };
        }

        if (res.status === 401 || res.status === 403) {
          return {
            success: false,
            error: `Authentication failed (HTTP ${res.status}): Invalid API key for ${messagesUrl}`,
            authError: "Invalid API key",
          };
        }

        const errText = await res.text().catch(() => "");
        return {
          success: false,
          error: `Endpoint ${messagesUrl} returned HTTP ${res.status}: ${errText.slice(0, 120)}`,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          success: false,
          error: `Failed to connect to ${messagesUrl}: ${msg}`,
        };
      }
    }

    const candidateUrls = [
      `${resolvedBase}/models`,
      resolvedBase.endsWith("/v1") ? `${resolvedBase.slice(0, -3)}/models` : `${resolvedBase}/v1/models`,
    ];

    const reqHeaders: Record<string, string> = {
      Authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}`,
      Accept: "application/json",
      ...(context.customHeaders || {}),
    };

    let authError: string | null = null;
    let lastError: string | null = null;

    for (const url of candidateUrls) {
      try {
        const res = await fetch(url, {
          method: "GET",
          headers: reqHeaders,
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.ok || res.status === 200) {
          const payload: any = await res.json();
          const scanned = extractModelsFromPayload(payload, this.id);
          if (scanned.length > 0) {
            return {
              success: true,
              endpointUrl: url,
              models: scanned,
              count: scanned.length,
            };
          }
        }

        if (res.status === 401 || res.status === 403) {
          authError = `Authentication failed (HTTP ${res.status}): Invalid API key for cluster ${resolvedBase}`;
        } else {
          lastError = `Endpoint ${url} returned HTTP ${res.status}: ${res.statusText}`;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        lastError = `Failed to connect to ${url}: ${msg}`;
      }
    }

    return {
      success: false,
      error: authError || lastError || "Failed to probe QwenCloud models",
      authError: authError || undefined,
    };
  }
}

export default QwenCloudProvider;
