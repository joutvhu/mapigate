import { OpenAiCompatibleProvider } from "../../core/base/openAiProvider.js";
import type { ModelCallResult, ProviderRequestContext } from "../../core/types.js";
import { executeOllamaNativeChat } from "../../runtime/ollama/nativeChat.js";
import { metadata } from "./metadata.js";

export class OllamaLocalProvider extends OpenAiCompatibleProvider {
  public override readonly id = metadata.id;
  public override readonly name = metadata.name;
  public override readonly defaultFormat = metadata.format || "ollama";
  public override readonly requiresApiKey = false;
  public override readonly isLocal = true;
  public override readonly defaultBaseUrl = metadata.defaultBaseUrl;

  public override resolveTargetFormat(_targetModel: string, _clientFormat: string): string {
    return "openai";
  }

  public shouldExecute(context: ProviderRequestContext): boolean {
    return this.buildUrl(context).endsWith("/api/chat");
  }

  public async execute(context: ProviderRequestContext): Promise<ModelCallResult> {
    return await executeOllamaNativeChat(context, this);
  }

  public override buildUrl(context: ProviderRequestContext): string {
    const psd = context.account?.providerSpecificData || {};
    const host = (
      psd.baseUrl ||
      context.provider?.baseUrl ||
      this.defaultBaseUrl ||
      "http://localhost:11434/api/chat"
    )
      .trim()
      .replace(/\/+$/, "");

    if (host.endsWith("/api/chat") || host.includes("/chat/completions")) {
      return host;
    }
    if (host.endsWith("/v1")) {
      return `${host}/chat/completions`;
    }
    return `${host}/v1/chat/completions`;
  }
}

export default OllamaLocalProvider;
