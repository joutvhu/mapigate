import { OpenAiCompatibleProvider } from "../../core/base/openAiProvider.js";
import { metadata } from "./metadata.js";
import type { ProviderRequestContext } from "../../core/types.js";
import type { ProviderUsageContext, RawProviderQuotaResult } from "../../../core/usage/types.js";
import { getMimoUsage } from "../../runtime/mimo/quota.js";
import { AnthropicAdapter } from "../../../core/adapters/anthropicAdapter.js";
import {
  rescueInlineToolsInChunk,
  rescueInlineToolsInBody,
} from "../../core/base/inlineToolRescue.js";

export class XiaomiTokenplanProvider extends OpenAiCompatibleProvider {
  public override readonly id = metadata.id;
  public override readonly name = metadata.name;
  public override readonly defaultFormat = metadata.format || "claude";

  public override supportsQuota(): boolean {
    return true;
  }

  public async fetchQuota(context: ProviderUsageContext): Promise<RawProviderQuotaResult> {
    return await getMimoUsage(
      context.account.rawApiKey,
      context.providerId,
      context.account.providerSpecificData,
      context.account.id
    );
  }

  public override transformRequestBody(context: ProviderRequestContext): any {
    if (context.targetFormat === "claude") {
      if (context.clientFormat === "anthropic") {
        return { ...context.body, model: context.targetModel };
      }
      return {
        ...AnthropicAdapter.openAiToAnthropic(
          context.body,
          context.targetModel,
          context.provider?.id || this.id
        ),
        model: context.targetModel,
      };
    }
    return super.transformRequestBody(context);
  }

  public override buildUrl(context: ProviderRequestContext): string {
    const psd = context.account?.providerSpecificData || {};
    const region = psd.region || "sgp";
    const customBase = context.provider?.baseUrl;

    if (customBase && !customBase.includes("xiaomimimo.com")) {
      const cleanBase = customBase.replace(/\/+$/, "");
      if (context.targetFormat === "claude") {
        return cleanBase.endsWith("/messages") ? cleanBase : `${cleanBase}/v1/messages`;
      }
      return cleanBase.endsWith("/chat/completions") ? cleanBase : `${cleanBase}/v1/chat/completions`;
    }

    if (context.targetFormat === "claude") {
      return `https://token-plan-${region}.xiaomimimo.com/anthropic/v1/messages`;
    }
    return `https://token-plan-${region}.xiaomimimo.com/v1/chat/completions`;
  }

  public override async buildHeaders(context: ProviderRequestContext): Promise<Record<string, string>> {
    const headers = await super.buildHeaders(context);
    const apiKey = (context.account?.rawApiKey || "").trim();
    if (context.targetFormat === "claude") {
      delete headers["Authorization"];
      if (apiKey) {
        headers["x-api-key"] = apiKey;
      }
      if (!headers["anthropic-version"]) {
        headers["anthropic-version"] = "2023-06-01";
      }
      if (!headers["anthropic-beta"]) {
        headers["anthropic-beta"] = "claude-code-20250219,interleaved-thinking-2025-05-14";
      }
      if (!headers["user-agent"]) {
        headers["user-agent"] = "claude-code/0.2.29 (external; x86_64)";
      }
    }
    return headers;
  }

  public transformResponseChunk(chunk: any, context: ProviderRequestContext): any {
    return rescueInlineToolsInChunk(chunk, context);
  }

  public transformResponseBody(body: any, context: ProviderRequestContext): any {
    return rescueInlineToolsInBody(body, context);
  }
}

export default XiaomiTokenplanProvider;
