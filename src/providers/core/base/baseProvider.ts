import type {
  IProvider,
  ProviderRequestContext,
  ProviderProbeContext,
  ProviderProbeResult,
  QuotaEvaluationContext,
  ProviderQuotaEvaluation,
} from "../types.js";
import type { NormalizedQuotaItem, RawQuotaBucket } from "../../../core/usage/types.js";
import {
  evaluateGenericAccountQuota,
  filterBaseQuotaBuckets,
} from "../../../core/router/quotaEvaluation.js";
import { isRateLimitOrQuotaError } from "../../../core/resilience/index.js";
import { extractModelsFromPayload } from "../../../core/scanner/payloadExtractor.js";
import { resolveCandidateUrls } from "../../../core/scanner/urlResolver.js";
import { getRegistryProvider } from "../metadataRegistry.js";
import { fetchWithDnsBypass } from "../../../shared/utils/dnsResolver.js";
import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

function isLocalOrIpHost(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return true;
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
    return false;
  } catch {
    return false;
  }
}

export async function checkBinaryInstalled(binary?: string): Promise<boolean> {
  if (!binary || typeof binary !== "string") return false;
  const cleanBin = binary.trim();
  if (!/^[a-zA-Z0-9_.-]+$/.test(cleanBin)) return false;

  try {
    const isWindows = process.platform === "win32";
    const command = isWindows ? `where ${cleanBin}` : `which ${cleanBin}`;
    const env = isWindows
      ? { ...process.env, PATH: `${process.env.APPDATA}\\npm;${process.env.PATH}` }
      : process.env;
    await execAsync(command, { windowsHide: true, env });
    return true;
  } catch {
    return false;
  }
}

import { extractTokenFromAccount, extractHeader, unpackRawToken } from "./tokenExtractor.js";
export { extractTokenFromAccount, extractHeader, unpackRawToken };

export function mergeHeadersCaseInsensitive(
  base: Record<string, string>,
  overrides?: Record<string, string>
): Record<string, string> {
  const result: Record<string, string> = { ...base };
  if (!overrides) return result;
  for (const [k, v] of Object.entries(overrides)) {
    const lower = k.toLowerCase();
    for (const existing of Object.keys(result)) {
      if (existing.toLowerCase() === lower) {
        delete result[existing];
      }
    }
    if (v !== undefined && v !== null && v !== "") {
      result[k] = String(v);
    }
  }
  return result;
}

export async function probeFetch(url: string, init: RequestInit): Promise<Response> {
  const doFetch = isLocalOrIpHost(url) ? fetch : fetchWithDnsBypass;
  return await doFetch(url, init);
}

export function mergeAnthropicBeta(...values: (string | undefined | null)[]): string {
  const flags = values
    .flatMap((v) => (typeof v === "string" ? v.split(",") : []))
    .map((f) => f.trim())
    .filter(Boolean);
  return [...new Set(flags)].join(",");
}

export abstract class BaseProvider implements IProvider {
  public abstract readonly id: string;
  public abstract readonly name: string;
  public abstract readonly defaultFormat: string;

  public readonly requiresAccount: boolean = true;
  public requiresApiKey?: boolean;
  public isLocal?: boolean;
  public defaultBaseUrl?: string;
  public readonly streamType: "sse" | "eventstream" | "custom" = "sse";

  public resolveTargetFormat(_targetModel: string, _clientFormat: string): string | undefined {
    return undefined;
  }

  public resolveUpstreamModelId(context: ProviderRequestContext): string {
    const targetModel = context.targetModel || "";
    if (!targetModel) return targetModel;

    const suffixMatch = targetModel.match(/^(.*?)(\([^()]+\))$/);
    const baseModel = suffixMatch ? suffixMatch[1] : targetModel;
    const suffix = suffixMatch ? suffixMatch[2] : "";

    const modelsList = (context.provider?.models as any[]) || [];
    const modelEntry = modelsList.find(
      (m: any) => m.id === baseModel || (m.upstreamModelId && m.upstreamModelId === baseModel)
    );

    if (modelEntry?.upstreamModelId) {
      return `${modelEntry.upstreamModelId}${suffix}`;
    }
    return targetModel;
  }

  public buildUrl(context: ProviderRequestContext): string {
    const accountBase = (context.account?.providerSpecificData?.baseUrl || "").trim();
    const rawBase = (accountBase || context.provider?.baseUrl || getRegistryProvider(this.id)?.baseUrl || "").trim();
    const hasTerminalPath =
      rawBase.includes("/chat/completions") ||
      rawBase.includes("/messages") ||
      rawBase.includes("/responses") ||
      rawBase.includes("/api/chat") ||
      rawBase.includes("/generateAssistantResponse");

    if (hasTerminalPath) {
      return rawBase;
    }

    const cleanBase = rawBase.replace(/\/+$/, "");
    if (this.defaultFormat === "claude") {
      return cleanBase.endsWith("/v1") ? `${cleanBase}/messages` : `${cleanBase}/v1/messages`;
    }
    return cleanBase.endsWith("/v1") ? `${cleanBase}/chat/completions` : `${cleanBase}/v1/chat/completions`;
  }

  public async buildHeaders(context: ProviderRequestContext): Promise<Record<string, string>> {
    const bearerToken = extractTokenFromAccount(context.account);
    const psd = (context.account?.providerSpecificData || {}) as Record<string, any>;
    const prov = context.provider as any;
    const isNoApiKey =
      prov?.requiresApiKey === false ||
      prov?.authType === "none" ||
      this.requiresApiKey === false;

    const regProv = getRegistryProvider(prov?.id || this.id);
    const regDefaultHeaders = regProv?.defaultHeaders || (this as any).defaultHeaders || {};

    const outgoingHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
      ...regDefaultHeaders,
      ...(context.provider?.customHeaders || {}),
    };

    // Strip any explicitly disabled/omitted headers (empty string or null)
    for (const [k, v] of Object.entries(outgoingHeaders)) {
      if (v === "" || v == null) {
        delete outgoingHeaders[k];
      }
    }

    if (psd.chatgptAccountId) {
      outgoingHeaders["chatgpt-account-id"] = psd.chatgptAccountId;
      outgoingHeaders["ChatGPT-Account-Id"] = psd.chatgptAccountId;
    }

    if (isNoApiKey && !bearerToken) {
      delete outgoingHeaders["Authorization"];
    }

    const isWebCookie =
      prov?.category === "webCookie" ||
      prov?.format === "grok-web" ||
      prov?.id === "grok-web" ||
      prov?.id === "iflow" ||
      prov?.id === "perplexity-web";

    if (isWebCookie) {
      delete outgoingHeaders["Authorization"];
      if (bearerToken) {
        outgoingHeaders["Cookie"] = bearerToken;
      }
    }

    this.applyAnthropicClientHeaders(outgoingHeaders, context);
    return outgoingHeaders;
  }

  protected applyAnthropicClientHeaders(
    headers: Record<string, string>,
    context: ProviderRequestContext
  ): void {
    const incomingBeta = extractHeader(context.req, "anthropic-beta");
    const incomingVersion = extractHeader(context.req, "anthropic-version");

    if (incomingBeta) {
      const existingBetaKey = Object.keys(headers).find(
        (k) => k.toLowerCase() === "anthropic-beta"
      );
      if (existingBetaKey) {
        const merged = mergeAnthropicBeta(headers[existingBetaKey], incomingBeta);
        delete headers[existingBetaKey];
        headers["anthropic-beta"] = merged;
      } else {
        headers["anthropic-beta"] = incomingBeta;
      }
    }

    if (context.is1mContext && (this.defaultFormat === "claude" || this.id === "anthropic" || this.id === "claude")) {
      const existingBeta = headers["anthropic-beta"] || headers["Anthropic-Beta"];
      headers["anthropic-beta"] = mergeAnthropicBeta(existingBeta, "context-1m-2025-08-07");
      delete headers["Anthropic-Beta"];
    }

    if (incomingVersion) {
      const existingVersionKey = Object.keys(headers).find(
        (k) => k.toLowerCase() === "anthropic-version"
      );
      if (existingVersionKey) {
        delete headers[existingVersionKey];
      }
      headers["anthropic-version"] = incomingVersion;
    }
  }

  public transformRequestBody(context: ProviderRequestContext): any {
    return context.body;
  }

  public isRateLimitOrQuotaError(status: number, errorText?: string): boolean {
    return isRateLimitOrQuotaError(status, errorText);
  }

  public supportsQuota(): boolean {
    return false;
  }

  public getQuotaCacheTtlMs(): number {
    return 60_000;
  }

  public filterNormalizedQuotaEntry(_key: string, _bucket: RawQuotaBucket): boolean {
    return true;
  }

  public getWakeUpScopeKey(_targetModel?: string): string {
    return "default";
  }

  public getDefaultCycleHours(_label: string, _resetRemainingMs: number): number | undefined {
    return undefined;
  }

  public filterRelevantQuotaBuckets(
    quotas: NormalizedQuotaItem[],
    targetModel?: string,
    now: number = Date.now()
  ): NormalizedQuotaItem[] {
    return filterBaseQuotaBuckets(quotas, now, targetModel);
  }

  public evaluateAccountQuota(ctx: QuotaEvaluationContext): ProviderQuotaEvaluation {
    return evaluateGenericAccountQuota(ctx, {
      filterRelevantBuckets: (quotas, targetModel, now) =>
        this.filterRelevantQuotaBuckets(quotas, targetModel, now),
      getDefaultCycleHours: (label, resetRemainingMs) =>
        this.getDefaultCycleHours(label, resetRemainingMs),
    });
  }

  /**
   * Default model probing implementation for standard OpenAI / Anthropic compatible endpoints.
   * Providers with specialized discovery/auth (Antigravity, Codex, Kiro, OpenCode, Ollama, etc.)
   * override this method cleanly in their own provider class.
   */
  public async probeModels(context: ProviderProbeContext): Promise<ProviderProbeResult | null> {
    const token = (context.apiKey || context.account?.rawApiKey || "").trim();
    const psd = ((context.account?.providerSpecificData || context.providerSpecificData || {}) as any);
    const reg = getRegistryProvider(this.id);
    const regValidateUrl =
      reg?.validateUrl && (reg.validateUrl.includes("/models") || reg.validateUrl.includes("/tags"))
        ? reg.validateUrl
        : undefined;
    let rawBase = (
      psd.baseUrl ||
      context.baseUrl ||
      this.defaultBaseUrl ||
      regValidateUrl ||
      reg?.baseUrl ||
      ""
    ).replace(/\/+$/, "");

    if (!rawBase) {
      return { success: false, error: "Base URL is required to probe models." };
    }

    // 1. Local CLI process bridges (auggie://, devin://, zcode://, or .../stdio)
    const isStdioBridge =
      rawBase.startsWith("devin://") ||
      rawBase.startsWith("auggie://") ||
      rawBase.startsWith("zcode://") ||
      (rawBase.includes("://") && rawBase.endsWith("/stdio"));

    if (isStdioBridge) {
      const binary = this.id.includes("devin")
        ? "devin"
        : this.id.includes("auggie")
          ? "auggie"
          : this.id.includes("zcode")
            ? "zcode"
            : "";
      const isInstalled = await checkBinaryInstalled(binary);
      if (isInstalled) {
        return {
          success: true,
          endpointUrl: rawBase,
          count: 1,
        };
      }
      return {
        success: false,
        error: `${this.name} CLI binary "${binary || this.id}" not found locally. Please install ${binary || this.name} or connect via standard API.`,
      };
    }

    // 2. Substitute accountId template in URL if present
    const accountId = psd.accountId || "";
    if (accountId && rawBase.includes("{accountId}")) {
      rawBase = rawBase.replace(/\{accountId\}/g, accountId);
    }

    const candidateUrls = resolveCandidateUrls(
      rawBase,
      context.format || this.defaultFormat,
      this.id,
      reg,
      context.region || psd.region
    );

    const isAnthropic = this.defaultFormat === "claude" || this.id.includes("anthropic") || this.id.includes("claude");
    const isGemini =
      this.defaultFormat === "gemini" ||
      this.id.includes("gemini") ||
      context.format === "gemini" ||
      rawBase.toLowerCase().includes("generativelanguage") ||
      rawBase.toLowerCase().includes("googleapis.com");

    const reqHeaders: Record<string, string> = {
      Accept: "application/json",
      ...(reg?.defaultHeaders || {}),
      ...(context.customHeaders || {}),
    };

    if (token) {
      if (isAnthropic) {
        reqHeaders["x-api-key"] = token;
        reqHeaders["anthropic-version"] = "2023-06-01";
      } else if (isGemini) {
        reqHeaders["x-goog-api-key"] = token;
      } else {
        reqHeaders["Authorization"] = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
      }
    }

    let authError: string | null = null;
    let lastError: string | null = null;
    const timeoutMs = context.timeoutMs || 6000;

    for (const url of candidateUrls) {
      try {
        const doFetch = isLocalOrIpHost(url) ? fetch : fetchWithDnsBypass;
        const res = await doFetch(url, {
          method: "GET",
          headers: reqHeaders,
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.ok || res.status === 200) {
          const payload: any = await res.json();
          const models = extractModelsFromPayload(payload, this.id);
          if (models.length > 0) {
            return {
              success: true,
              endpointUrl: url,
              models,
              count: models.length,
            };
          }
          continue;
        }

        if (res.status === 401 || res.status === 403) {
          let errDetail = "";
          try {
            const errJson: any = await res.json();
            if (errJson?.error?.message) {
              errDetail = errJson.error.message;
            } else if (errJson?.message) {
              errDetail = errJson.message;
            } else if (typeof errJson?.error === "string") {
              errDetail = errJson.error;
            }
          } catch {
            const errText = await res.text().catch(() => "");
            if (errText && !errText.includes("<html") && errText.length < 200) {
              errDetail = errText.trim();
            }
          }
          authError = errDetail
            ? `Authentication failed (HTTP ${res.status}): ${errDetail}`
            : `Authentication failed (HTTP ${res.status}) for account "${context.account?.name || this.name}". Please verify credentials.`;
        } else {
          let errDetail = res.statusText;
          try {
            const errJson: any = await res.json();
            if (errJson?.message || errJson?.error?.message || errJson?.detail) {
              errDetail = errJson?.message || errJson?.error?.message || errJson?.detail;
            }
          } catch {}
          if (!(res.status === 404 && lastError && (lastError.includes("HTTP 5") || lastError.includes("HTTP 401") || lastError.includes("HTTP 403")))) {
            lastError = `Endpoint ${url} returned HTTP ${res.status}: ${errDetail}`;
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const cause = err instanceof Error ? (err as any).cause : undefined;
        const causeDetail = cause ? String(cause?.message || cause?.code || "") : "";
        const fullMsg = causeDetail && !msg.includes(causeDetail) ? `${msg} (${causeDetail})` : msg;
        if (fullMsg.includes("ENOTFOUND")) {
          const hostMatch = rawBase.match(/https?:\/\/([^/]+)/);
          const host = hostMatch ? hostMatch[1] : rawBase;
          lastError = `Domain "${host}" could not be resolved (DNS ENOTFOUND). The service may be offline or moved.`;
        } else if (rawBase.includes("localhost") || rawBase.includes("127.0.0.1")) {
          const portMatch = rawBase.match(/:(\d+)/);
          const port = portMatch ? ` (port ${portMatch[1]})` : "";
          lastError = `Local server for ${this.name} is not running on ${rawBase}. Start ${this.name}${port} to connect.`;
        } else {
          lastError = `Failed to connect to ${url}: ${fullMsg}`;
        }
      }
    }

    return {
      success: false,
      error: authError || lastError || "Failed to probe models",
      authError: authError || undefined,
    };
  }
}
