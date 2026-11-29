import { OpenAiCompatibleProvider } from "../../core/base/openAiProvider.js";
import {
  extractTokenFromAccount,
  mergeHeadersCaseInsensitive,
  probeFetch,
  unpackRawToken,
} from "../../core/base/baseProvider.js";
import type { ProviderProbeContext, ProviderProbeResult } from "../../core/types.js";
import type { ProviderUsageContext, RawProviderQuotaResult } from "../../../core/usage/types.js";
import { extractModelsFromPayload } from "../../../core/scanner/payloadExtractor.js";
import { metadata } from "./metadata.js";
import { getSyntheticUsage, SYNTHETIC_QUOTAS_URL } from "./quota.js";

export class SyntheticProvider extends OpenAiCompatibleProvider {
  public override readonly id = metadata.id;
  public override readonly name = metadata.name;
  public override readonly defaultFormat = metadata.format || "openai";

  public override supportsQuota(): boolean {
    return true;
  }

  public async fetchQuota(context: ProviderUsageContext): Promise<RawProviderQuotaResult> {
    return await getSyntheticUsage(context.account.rawApiKey, { proxyUrl: context.proxyUrl });
  }

  public override async probeModels(context: ProviderProbeContext): Promise<ProviderProbeResult | null> {
    const rawToken = context.apiKey
      ? unpackRawToken(context.apiKey)
      : extractTokenFromAccount(context.account);
    const token = rawToken.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      return { success: false, error: "Synthetic API key is required." };
    }

    const timeoutMs = context.timeoutMs || 8000;
    const reqHeaders = mergeHeadersCaseInsensitive(
      {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      context.customHeaders
    );

    try {
      // Validate key via /v2/quotas because /openai/v1/models is public and accepts invalid keys.
      const authRes = await probeFetch(SYNTHETIC_QUOTAS_URL, {
        method: "GET",
        headers: reqHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (authRes.status === 401 || authRes.status === 403) {
        return {
          success: false,
          error: `Authentication failed (HTTP ${authRes.status}): Invalid Synthetic API key`,
          authError: "Invalid API key",
        };
      }

      if (!authRes.ok) {
        const errText = await authRes.text().catch(() => "");
        return {
          success: false,
          error: `Endpoint ${SYNTHETIC_QUOTAS_URL} returned HTTP ${authRes.status}: ${errText.slice(0, 120)}`,
        };
      }

      // Key is valid; fetch live catalog if available, falling back to static models.
      try {
        const modelsRes = await probeFetch("https://api.synthetic.new/openai/v1/models", {
          method: "GET",
          headers: reqHeaders,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (modelsRes.ok) {
          const payload: any = await modelsRes.json().catch(() => null);
          if (payload && typeof payload === "object") {
            const models = extractModelsFromPayload(payload, this.id);
            if (models.length > 0) {
              return {
                success: true,
                endpointUrl: SYNTHETIC_QUOTAS_URL,
                models,
                count: models.length,
              };
            }
          }
        }
      } catch {}

      return {
        success: true,
        endpointUrl: SYNTHETIC_QUOTAS_URL,
        models: metadata.models.map((m) => ({ id: m.id, name: m.name, contextLength: m.contextLength })),
        count: metadata.models.length,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Failed to connect to Synthetic API: ${msg}` };
    }
  }
}

export default SyntheticProvider;
