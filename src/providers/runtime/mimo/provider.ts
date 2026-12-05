import { OpenAiCompatibleProvider } from "../../core/base/openAiProvider.js";
import type { ProviderRequestContext } from "../../core/types.js";
import type { ProviderUsageContext, RawProviderQuotaResult } from "../../../core/usage/types.js";
import { getMimoUsage } from "./quota.js";
import {
  rescueInlineToolsInChunk,
  rescueInlineToolsInBody,
} from "../../core/base/inlineToolRescue.js";

export class MimoProvider extends OpenAiCompatibleProvider {
  public override readonly id = "mimo";
  public override readonly name = "Xiaomi MiMo";
  public override readonly defaultFormat = "openai";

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

  public transformResponseChunk(chunk: any, context: ProviderRequestContext): any {
    return rescueInlineToolsInChunk(chunk, context);
  }

  public transformResponseBody(body: any, context: ProviderRequestContext): any {
    return rescueInlineToolsInBody(body, context);
  }
}

export default MimoProvider;
