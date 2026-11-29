import { OpenAiCompatibleProvider } from "../../core/base/openAiProvider.js";
import type { ProviderRequestContext } from "../../core/types.js";
import { metadata } from "./metadata.js";

const NVIDIA_STRIP_FIELDS = [
  "client_metadata",
  "prompt_cache_key",
  "service_tier",
  "anthropic_beta",
  "thinking_budget",
  "user_id",
  "custom_field",
];

export class NvidiaProvider extends OpenAiCompatibleProvider {
  public override readonly id = metadata.id;
  public override readonly name = metadata.name;
  public override readonly defaultFormat = metadata.format || "openai";

  public override transformRequestBody(context: ProviderRequestContext): any {
    const body = super.transformRequestBody(context);
    if (body && typeof body === "object") {
      for (const field of NVIDIA_STRIP_FIELDS) {
        delete body[field];
      }
      if (Array.isArray(body.messages)) {
        for (const msg of body.messages) {
          if (!msg || msg.role !== "assistant") continue;
          if (msg.reasoning !== undefined) {
            const existing = msg.reasoning_content;
            if (existing === undefined || existing === null || (typeof existing === "string" && !existing.trim())) {
              msg.reasoning_content = msg.reasoning;
            }
            delete msg.reasoning;
          }
        }
      }
    }
    return body;
  }
}

export default NvidiaProvider;
