import { BaseProvider } from "../../core/base/baseProvider.js";
import type { ModelCallResult, ProviderRequestContext, ProviderProbeContext, ProviderProbeResult } from "../../core/types.js";
import { extractModelsFromPayload } from "../../../core/scanner/payloadExtractor.js";
import { buildResponsesRequestPayload } from "../../core/base/responsesPayloadBuilder.js";
import { executeResponsesUpstream } from "../../core/base/responsesExecution.js";
import { extractSessionId } from "../../../server/proxy/executorHelpers.js";
import {
  OPENCODE_UA,
  OPENCODE_CLIENT,
  OPENCODE_BASE_URL,
  OPENCODE_SESSION_RE,
  isMessagesModel,
  isResponsesModel,
} from "./types.js";
import { getStableSessionId, forgetOpencodeSession } from "./sessions.js";
import { applyFingerprintTools, restoreToolNames } from "./tools.js";

export function buildOpenCodeUrl(modelId?: string, baseUrl: string = OPENCODE_BASE_URL): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (isResponsesModel(modelId)) return `${base}/inference/v1/responses`;
  if (isMessagesModel(modelId)) return `${base}/inference/v1/messages`;
  return `${base}/inference/v1/chat/completions`;
}

export function buildOpenCodeHeaders(
  reqHeaders: Record<string, string> = {},
  sessionId?: string,
  requestId?: string,
  url?: string,
  stream: boolean = true
): Record<string, string> {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(reqHeaders)) {
    lower[k.toLowerCase()] = v;
  }

  const downstreamUa = lower["user-agent"] || "";
  const isOpencodeDownstream =
    /opencode\/latest\/\d+\.\d+\.\d+/i.test(downstreamUa) ||
    /opencode\/(?:[2-9]|\d{2,})\.\d+/i.test(downstreamUa);

  const incomingSession = lower["x-opencode-session"];
  const normalizedExplicit =
    sessionId && OPENCODE_SESSION_RE.test(sessionId.trim()) ? sessionId.trim() : "";
  const session =
    normalizedExplicit ||
    (incomingSession && OPENCODE_SESSION_RE.test(incomingSession.trim())
      ? incomingSession.trim()
      : getStableSessionId(sessionId || "default"));

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Authorization": "Bearer public",
    "User-Agent": isOpencodeDownstream ? downstreamUa : OPENCODE_UA,
    "x-opencode-client": lower["x-opencode-client"] || OPENCODE_CLIENT,
    "x-opencode-session": session,
    "x-opencode-session-id": session,
    "x-session-affinity": session,
    "x-session-id": session,
    "x-opencode-project": lower["x-opencode-project"] || "global",
    "Accept": stream ? "text/event-stream" : "application/json",
  };

  if (url && (url.endsWith("/messages") || url.includes("/v1/messages"))) {
    headers["anthropic-version"] = "2023-06-01";
  }

  return headers;
}

const OPENCODE_OVERLOAD_RE = /overloaded/i;
const OPENCODE_SESSION_REJECT_RE = /(limit|quota|too many requests|session|forbidden)/i;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class OpenCodeProvider extends BaseProvider {
  public readonly id = "opencode";
  public readonly name = "OpenCode Free";
  public readonly defaultFormat = "openai";
  public override readonly requiresAccount = false;

  private toolMaps = new WeakMap<object, Map<string, string>>();
  private sentSessions = new WeakMap<object, string>();

  public override resolveTargetFormat(targetModel: string, _clientFormat: string): string | undefined {
    const modelId = targetModel || "";
    if (isResponsesModel(modelId)) return "openai-responses";
    if (isMessagesModel(modelId)) return "claude";
    return undefined;
  }

  public shouldExecute(context: ProviderRequestContext): boolean {
    return isResponsesModel(this.resolveUpstreamModelId(context));
  }

  public async handleUpstreamError(
    context: ProviderRequestContext,
    status: number,
    errorText: string
  ): Promise<boolean> {
    if (context.abortController?.signal.aborted) return false;
    if (status !== 403 && status !== 429) return false;

    const sentSid = this.sentSessions.get(context.req || context);
    const isOverload = status === 429 && OPENCODE_OVERLOAD_RE.test(errorText);

    if (isOverload) {
      await sleepAbortable(800 + Math.floor(Math.random() * 400), context.abortController?.signal);
      return !context.abortController?.signal.aborted;
    }

    if (status === 403 || OPENCODE_SESSION_REJECT_RE.test(errorText)) {
      if (sentSid) forgetOpencodeSession(sentSid);
      return !context.abortController?.signal.aborted;
    }

    return false;
  }

  public async execute(context: ProviderRequestContext): Promise<ModelCallResult> {
    const maxAttempts = 3;
    let res: ModelCallResult = { ok: false, status: 500, error: "OpenCode execution failed" };
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      res = await executeResponsesUpstream(context, this);
      if (res.ok || context.abortController?.signal.aborted || context.res?.headersSent || context.res?.writableEnded || context.res?.destroyed) return res;
      if (res.status !== 403 && res.status !== 429) return res;

      const errText = res.error || res.text || "";
      const shouldRetry = await this.handleUpstreamError(context, res.status, errText);
      if (!shouldRetry) return res;
    }
    return res;
  }

  public override buildUrl(context: ProviderRequestContext): string {
    return buildOpenCodeUrl(context.targetModel, context.provider?.baseUrl);
  }

  public override async buildHeaders(context: ProviderRequestContext): Promise<Record<string, string>> {
    const url = this.buildUrl(context);
    const isStreaming = Boolean(context.body?.stream) && !context.isPanel;
    const rawHeaders = (context.req?.headers || {}) as Record<string, string>;
    const identitySeed = context.req
      ? extractSessionId(context.req, context.body)
      : context.requestId || context.clientTool || context.account?.id || "default";
    const sessionKey = `${context.clientTool || "generic"}:${identitySeed}`;
    const headers = buildOpenCodeHeaders(
      rawHeaders,
      sessionKey,
      undefined,
      url,
      isStreaming
    );
    this.sentSessions.set(context.req || context, headers["x-opencode-session"]);
    this.applyAnthropicClientHeaders(headers, context);
    return headers;
  }

  public override transformRequestBody(context: ProviderRequestContext): any {
    const upstreamModel = this.resolveUpstreamModelId(context);
    if (isResponsesModel(upstreamModel)) {
      const payload = buildResponsesRequestPayload(context, upstreamModel, {
        forceStoreFalse: true,
        allowMaxOutputTokens: true,
        allowSamplingParams: true,
        stripGptTemperature: true,
        maxToolNameLen: 128,
      });
      const toolMap = applyFingerprintTools(payload, "flat");
      if (context.req) {
        this.toolMaps.set(context.req, toolMap);
      }
      return payload;
    }

    const body = { ...context.body };
    body.stream = Boolean(context.body?.stream);
    const format = context.targetFormat === "claude" ? "claude" : false;
    const toolMap = applyFingerprintTools(body, format);
    if (context.req) {
      this.toolMaps.set(context.req, toolMap);
    }
    return body;
  }

  public transformResponseChunk(chunk: any, context: ProviderRequestContext): any {
    const toolMap = context.req ? this.toolMaps.get(context.req) : undefined;
    if (toolMap) {
      return restoreToolNames(chunk, toolMap);
    }
    return chunk;
  }

  public transformResponseBody(body: any, context: ProviderRequestContext): any {
    const toolMap = context.req ? this.toolMaps.get(context.req) : undefined;
    if (toolMap) {
      return restoreToolNames(body, toolMap);
    }
    return body;
  }

  public override async probeModels(context: ProviderProbeContext): Promise<ProviderProbeResult | null> {
    const timeoutMs = context.timeoutMs || 6000;
    const url = "https://opencode.ai/zen/v1/models";

    let token = (context.apiKey || context.account?.rawApiKey || "public").trim();
    if (!token) token = "public";

    const reqHeaders: Record<string, string> = {
      "User-Agent": "opencode/1.18.31",
      "x-opencode-client": "desktop",
      Authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}`,
      Accept: "application/json",
      ...(context.customHeaders || {}),
    };

    try {
      const res = await fetch(url, {
        method: "GET",
        headers: reqHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok || res.status === 200) {
        const payload: any = await res.json();
        const models = extractModelsFromPayload(payload, this.id);
        const DEAD = new Set(["deepseek-v4-flash-free"]);
        const cleaned = models.filter((m) => !DEAD.has(m.id));
        return {
          success: true,
          endpointUrl: url,
          models: cleaned,
          count: cleaned.length,
        };
      }

      return {
        success: false,
        error: `Endpoint ${url} returned HTTP ${res.status}: ${res.statusText}`,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: `Failed to connect to ${url}: ${msg}`,
      };
    }
  }
}

export default OpenCodeProvider;
