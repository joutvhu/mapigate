import { AnthropicCompatibleProvider } from "../../core/base/anthropicProvider.js";
import {
  extractTokenFromAccount,
  mergeHeadersCaseInsensitive,
  probeFetch,
  unpackRawToken,
} from "../../core/base/baseProvider.js";
import type { ProviderProbeContext, ProviderProbeResult } from "../../core/types.js";
import type {
  NormalizedQuotaItem,
  ProviderUsageContext,
  RawProviderQuotaResult,
} from "../../../core/usage/types.js";
import { filterBaseQuotaBuckets } from "../../../core/router/quotaEvaluation.js";
import { extractModelsFromPayload } from "../../../core/scanner/payloadExtractor.js";
import { getClaudeUsage, CLAUDE_API_VERSION, CLAUDE_USER_AGENT } from "./quota.js";

function resolveClaudeModelsProbeUrl(rawBaseUrl?: string): string {
  const base = (rawBaseUrl || "").trim();
  if (!base) return "https://api.anthropic.com/v1/models?limit=1000";
  try {
    const parsed = new URL(base);
    return `${parsed.origin}/v1/models?limit=1000`;
  } catch {
    return "https://api.anthropic.com/v1/models?limit=1000";
  }
}

export class ClaudeProvider extends AnthropicCompatibleProvider {
  public override readonly id = "claude";
  public override readonly name = "Anthropic Claude";
  public override readonly defaultFormat = "claude";

  public override supportsQuota(): boolean {
    return true;
  }

  public override getQuotaCacheTtlMs(): number {
    return 600_000;
  }

  public override filterRelevantQuotaBuckets(
    quotas: NormalizedQuotaItem[],
    targetModel?: string,
    now: number = Date.now()
  ): NormalizedQuotaItem[] {
    const constrained = filterBaseQuotaBuckets(quotas, now);
    if (constrained.length === 0) return [];

    const modelLower = (targetModel || "").toLowerCase();
    const hasPrimaryWeekly = constrained.some((q) => /^weekly\s*\(7d\)$/i.test(q.label));
    if (!hasPrimaryWeekly || !modelLower) return constrained;

    const filtered = constrained.filter((q) => {
      const scopedMatch = q.label.toLowerCase().match(/^weekly\s+([a-z0-9._-]+)\s*\(7d\)$/i);
      if (scopedMatch) {
        return modelLower.includes(scopedMatch[1]);
      }
      return true;
    });
    return filtered.length > 0 ? filtered : constrained;
  }

  public async fetchQuota(context: ProviderUsageContext): Promise<RawProviderQuotaResult> {
    return await getClaudeUsage(context.account.rawApiKey, { force: context.force });
  }

  public override async probeModels(context: ProviderProbeContext): Promise<ProviderProbeResult | null> {
    const rawToken = context.apiKey
      ? unpackRawToken(context.apiKey)
      : extractTokenFromAccount(context.account);
    const strippedBearer = rawToken.replace(/^Bearer\s+/i, "").trim();

    if (!strippedBearer) {
      return await super.probeModels(context);
    }

    // Claude Code OAuth tokens (sk-ant-oat*) require Bearer + oauth-2025-04-20 beta header;
    // API keys (sk-ant-api*) use standard x-api-key via BaseProvider.probeModels().
    if (strippedBearer.startsWith("sk-ant-api")) {
      return await super.probeModels({ ...context, apiKey: strippedBearer });
    }

    const rawBase = context.baseUrl || (context.account?.providerSpecificData?.baseUrl as string | undefined);
    const url = resolveClaudeModelsProbeUrl(rawBase);
    const timeoutMs = context.timeoutMs || 8000;
    const headers = mergeHeadersCaseInsensitive(
      {
        Authorization: `Bearer ${strippedBearer}`,
        "Anthropic-Version": CLAUDE_API_VERSION,
        "Anthropic-Beta": "oauth-2025-04-20",
        "User-Agent": CLAUDE_USER_AGENT,
        Accept: "application/json",
      },
      context.customHeaders
    );

    try {
      const res = await probeFetch(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) {
        const payload: any = await res.json().catch(() => null);
        if (!payload || typeof payload !== "object") {
          return {
            success: false,
            error: `Endpoint ${url} returned invalid JSON response`,
          };
        }
        const models = extractModelsFromPayload(payload, this.id);
        return {
          success: true,
          endpointUrl: url,
          models,
          count: models.length,
        };
      }

      if (res.status === 401 || res.status === 403) {
        return {
          success: false,
          error: `Authentication failed (HTTP ${res.status}): Invalid or expired Claude OAuth token`,
          authError: "Invalid or expired Claude OAuth token",
        };
      }

      const errText = await res.text().catch(() => "");
      return {
        success: false,
        error: `Endpoint ${url} returned HTTP ${res.status}: ${errText.slice(0, 120)}`,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: `Failed to connect to Claude API: ${msg}`,
      };
    }
  }
}

export default ClaudeProvider;
