import { BaseProvider } from "./baseProvider.js";
import type { ProviderRequestContext } from "../types.js";
import { AnthropicAdapter } from "../../../core/adapters/anthropicAdapter.js";
import {
  normalizeToolsToOpenAi,
  translateToolSchemaPatterns,
} from "../../../core/adapters/helpers/toolSchemaNormalize.js";
import { shouldPreserveCacheControl } from "../../../core/caching/cacheControlPolicy.js";
import { resolveTargetEffortFromContext } from "../../../core/thinking/effortResolver.js";

export class OpenAiCompatibleProvider extends BaseProvider {
  public readonly id: string;
  public readonly name: string;
  public readonly defaultFormat: string = "openai";

  constructor(options?: {
    id?: string;
    name?: string;
    format?: string;
    requiresApiKey?: boolean;
    isLocal?: boolean;
    defaultBaseUrl?: string;
  }) {
    super();
    this.id = options?.id || "openai";
    this.name = options?.name || "OpenAI";
    if (options?.format) {
      this.defaultFormat = options.format;
    }
    if (options?.requiresApiKey !== undefined) {
      this.requiresApiKey = options.requiresApiKey;
    }
    if (options?.isLocal !== undefined) {
      this.isLocal = options.isLocal;
    }
    if (options?.defaultBaseUrl !== undefined) {
      this.defaultBaseUrl = options.defaultBaseUrl;
    }
  }

  public override transformRequestBody(context: ProviderRequestContext): any {
    let body = context.body;
    if (context.clientFormat === "anthropic") {
      const preserveCacheControl = shouldPreserveCacheControl(
        context.provider?.id || this.id,
        context.targetModel,
        context.targetFormat || this.defaultFormat
      );
      body = AnthropicAdapter.anthropicToOpenAi(body, { preserveCacheControl });
    }
    const modelToUse = this.resolveUpstreamModelId(context);
    const effortRes = resolveTargetEffortFromContext({
      providerId: context.provider?.id || this.id,
      targetModel: modelToUse || context.targetModel,
      targetEffort: context.targetEffort,
      clientEffort: context.clientEffort,
      body,
      providerThinkingMode: context.provider?.thinkingMode,
    });
    const converted: any = { ...body, model: modelToUse };
    if (typeof effortRes.effort === "string") {
      converted.reasoning_effort = effortRes.effort;
      if ((context.targetFormat || this.defaultFormat) === "openai") {
        delete converted.reasoning;
      }
    } else if (effortRes.effort === null) {
      delete converted.reasoning_effort;
      delete converted.reasoning;
    }
    if (Array.isArray(converted.tools)) {
      converted.tools = normalizeToolsToOpenAi(converted.tools);
      if (Array.isArray(converted.tools)) {
        converted.tools = converted.tools.map((t: any) =>
          t?.function?.parameters
            ? {
                ...t,
                function: {
                  ...t.function,
                  parameters: translateToolSchemaPatterns(t.function.parameters),
                },
              }
            : t
        );
      }
      if (!converted.tools || converted.tools.length === 0) {
        delete converted.tools;
        delete converted.tool_choice;
      }
    }
    return converted;
  }
}
