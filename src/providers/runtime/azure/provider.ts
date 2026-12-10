import { BaseProvider } from "../../core/base/baseProvider.js";
import type { ProviderRequestContext } from "../../core/types.js";
import { AnthropicAdapter } from "../../../core/adapters/anthropicAdapter.js";
import { resolveTargetEffortFromContext } from "../../../core/thinking/effortResolver.js";

export class AzureProvider extends BaseProvider {
  public readonly id = "azure";
  public readonly name = "Azure OpenAI";
  public readonly defaultFormat = "openai";

  public override buildUrl(context: ProviderRequestContext): string {
    const psd = context.account?.providerSpecificData || {};
    const baseUrl = (psd.azureEndpoint || context.provider?.baseUrl || "").replace(/\/+$/, "");
    const deployment = psd.deployment || context.targetModel || "gpt-4";
    const apiVersion = psd.apiVersion || "2024-10-01-preview";
    return `${baseUrl}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;
  }

  public override async buildHeaders(context: ProviderRequestContext): Promise<Record<string, string>> {
    const headers = await super.buildHeaders(context);
    const bearerToken = context.account?.rawApiKey || "";
    headers["api-key"] = bearerToken;
    delete headers["Authorization"];

    const psd = context.account?.providerSpecificData || {};
    if (psd.organization) {
      headers["OpenAI-Organization"] = psd.organization;
    }
    return headers;
  }

  public override transformRequestBody(context: ProviderRequestContext): any {
    const baseBody =
      context.clientFormat === "anthropic"
        ? AnthropicAdapter.anthropicToOpenAi(context.body)
        : { ...context.body };
    const effortRes = resolveTargetEffortFromContext({
      providerId: context.provider?.id || this.id,
      targetModel: context.targetModel,
      targetEffort: context.targetEffort,
      clientEffort: context.clientEffort,
      body: baseBody,
      providerThinkingMode: context.provider?.thinkingMode,
    });
    const converted: any = { ...baseBody, model: effortRes.cleanModel || context.targetModel };
    if (typeof effortRes.effort === "string") {
      converted.reasoning_effort = effortRes.effort;
      delete converted.reasoning;
    } else if (effortRes.effort === null) {
      delete converted.reasoning_effort;
      delete converted.reasoning;
    }
    return converted;
  }
}

export default AzureProvider;
