import type { ProviderRequestContext, ModelCallResult } from "../../core/types.js";
import { executeUpstreamFetch } from "../../../server/proxy/proxyDispatcher.js";
import { AnthropicAdapter } from "../../../core/adapters/anthropicAdapter.js";
import { isZeroContentResponse } from "../../../core/adapters/helpers/zeroContentCheck.js";
import { ResponseLogger } from "../../../server/proxy/responseLogger.js";
import { logger, LogSymbol, formatDoneLine } from "../../../shared/logger.js";
import { resolveDefaultProfileArn } from "./quota.js";
import { refreshKiroToken } from "./auth.js";
import {
  KIRO_CLIENT_ATTRIBUTION,
  KIRO_CREATE_RESPONSE_USER_AGENT,
  KIRO_DEFAULT_OPTOUT,
  KIRO_USER_AGENT,
  applyHeaderOverrides,
  getHeaderValue,
  isHeaderExplicitlyDisabled,
} from "./constants.js";
import {
  type KiroCreateResponseMode,
  getKiroCreateResponseMode,
  isKiroUserRateExceeded,
  parseKiroRetryAfterMs,
  buildKiroCreateResponseUrl,
  buildKiroCreateResponsePayload,
  responsesApiToOpenAiResponse,
} from "./createResponseConverter.js";
import { streamKiroCreateResponse } from "./createResponseStream.js";
import { readKiroResponseUsage, resolveKiroContextWindow } from "./usage.js";

export {
  type KiroCreateResponseMode,
  getKiroCreateResponseMode,
  isKiroUserRateExceeded,
  buildKiroCreateResponseUrl,
  buildKiroCreateResponsePayload,
  responsesApiToOpenAiResponse,
};

export interface ExecuteKiroCreateResponseOptions {
  context: ProviderRequestContext;
  upstreamModel: string;
  region: string;
  headers: Record<string, string>;
  effectiveProxy: string;
  isStreaming: boolean;
  profileArn?: string;
  fetchFn?: typeof executeUpstreamFetch;
  retryDelayMs?: number;
}

export async function executeKiroCreateResponse(
  opts: ExecuteKiroCreateResponseOptions
): Promise<ModelCallResult> {
  const {
    context,
    upstreamModel,
    region,
    headers,
    effectiveProxy,
    isStreaming,
    fetchFn = executeUpstreamFetch,
    retryDelayMs = 1500,
  } = opts;

  const { req, res, clientFormat, startTime, requestId, reqTag = "KIRO" } = context;
  if (!res) {
    return { ok: false, status: 500, error: "Response object is required for Kiro CreateResponse" };
  }

  const rawModel = context.targetModel || upstreamModel;
  const targetModel = context.targetModel || rawModel;
  const body = context.body || req?.body || {};

  const psd = (context.account?.providerSpecificData || {}) as Record<string, any>;
  const effectiveProfileArn =
    (opts.profileArn || "").trim() ||
    (psd.profileArn || "").trim() ||
    (headers["x-amzn-codewhisperer-profile-arn"] || "").trim() ||
    resolveDefaultProfileArn(psd.authMethod);

  const url = buildKiroCreateResponseUrl(region);
  const payload = buildKiroCreateResponsePayload(body, upstreamModel, isStreaming, effectiveProfileArn, {
    targetEffort: context.targetEffort,
    clientEffort: context.clientEffort,
    providerThinkingMode: context.provider?.thinkingMode,
  });

  const provCustomHeaders = (context.provider as any)?.customHeaders || {};
  const customUa = getHeaderValue(provCustomHeaders, "User-Agent");
  const uaDisabled = isHeaderExplicitlyDisabled(provCustomHeaders, "User-Agent");
  const incomingUa = (getHeaderValue(headers, "User-Agent") || "").trim();
  const effectiveUa = uaDisabled
    ? undefined
    : customUa && customUa.trim()
    ? customUa.trim()
    : !incomingUa || incomingUa === KIRO_USER_AGENT
    ? KIRO_CREATE_RESPONSE_USER_AGENT
    : incomingUa;

  let reqHeaders: Record<string, string> = {
    ...headers,
    "Content-Type": "application/json",
    Accept: isStreaming ? "text/event-stream" : "application/json",
    ...(effectiveUa ? { "User-Agent": effectiveUa } : {}),
    "x-amzn-kiro-origin": getHeaderValue(headers, "x-amzn-kiro-origin") || "AI_EDITOR",
    "x-amzn-codewhisperer-optout": getHeaderValue(headers, "x-amzn-codewhisperer-optout") || KIRO_DEFAULT_OPTOUT,
    "x-amzn-kiro-client-attribution":
      getHeaderValue(headers, "x-amzn-kiro-client-attribution") || KIRO_CLIENT_ATTRIBUTION,
    "x-amzn-kiro-attempt": getHeaderValue(headers, "x-amzn-kiro-attempt") || "1;max=3",
    "x-amzn-kiro-fallback": getHeaderValue(headers, "x-amzn-kiro-fallback") || "0;max=0",
    ...(effectiveProfileArn ? { "x-amzn-kiro-profile": effectiveProfileArn } : {}),
  };
  delete reqHeaders["X-Amz-Target"];
  delete reqHeaders["user-agent"];
  delete reqHeaders["x-amz-sso-bearer"];
  delete reqHeaders["x-amz-user-agent"];
  delete reqHeaders["x-amzn-codewhisperer-machine-id"];
  delete reqHeaders["x-amzn-codewhisperer-profile-arn"];
  delete reqHeaders["x-amzn-kiro-agent-mode"];

  reqHeaders = applyHeaderOverrides(reqHeaders, provCustomHeaders);
  if (effectiveUa === undefined) {
    delete reqHeaders["User-Agent"];
  }

  let upstreamRes = await fetchFn(
    url,
    { method: "POST", headers: reqHeaders, body: JSON.stringify(payload) },
    effectiveProxy
  );

  // Auto-refresh token and retry once on 401/403
  if (!upstreamRes.ok && (upstreamRes.status === 401 || upstreamRes.status === 403) && context.account) {
    const refreshedToken = await refreshKiroToken(context.account);
    if (refreshedToken) {
      await upstreamRes.body?.cancel().catch(() => {});
      reqHeaders["Authorization"] = refreshedToken.startsWith("Bearer ")
        ? refreshedToken
        : `Bearer ${refreshedToken}`;
      upstreamRes = await fetchFn(
        url,
        { method: "POST", headers: reqHeaders, body: JSON.stringify(payload) },
        effectiveProxy
      );
    }
  }

  // Match Kiro IDE QClientRetryStrategy (max=3 attempts -> up to 2 retries on transient 429, capped at 5000ms)
  const MAX_ATTEMPTS = 3;
  const MAX_INLINE_RETRY_WAIT_MS = 5000;
  let preReadErrText: string | null = null;
  for (let attempt = 1; attempt < MAX_ATTEMPTS && !upstreamRes.ok && upstreamRes.status === 429; attempt++) {
    preReadErrText = await upstreamRes.text().catch(() => "");
    const hintedMs = parseKiroRetryAfterMs(upstreamRes.headers, preReadErrText);
    const snippet = preReadErrText.replace(/\s+/g, " ").trim().slice(0, 180);
    if (hintedMs !== undefined && hintedMs > MAX_INLINE_RETRY_WAIT_MS) {
      logger.warn(
        "KIRO",
        `/v1/responses returned 429 (retry-after ${hintedMs}ms > ${MAX_INLINE_RETRY_WAIT_MS}ms); failing over immediately${snippet ? ` · ${snippet}` : ""}`
      );
      break;
    }

    const baseDelay = retryDelayMs === 0 ? 0 : retryDelayMs * attempt;
    const waitMs =
      retryDelayMs === 0
        ? 0
        : hintedMs !== undefined && hintedMs > 0
        ? Math.min(hintedMs, MAX_INLINE_RETRY_WAIT_MS)
        : Math.min(baseDelay, MAX_INLINE_RETRY_WAIT_MS);
    logger.warn(
      "KIRO",
      `/v1/responses returned 429 (attempt ${attempt}/${MAX_ATTEMPTS}); retrying after ${waitMs}ms${
        hintedMs !== undefined ? ` (server hint: ${hintedMs}ms)` : ""
      }${snippet ? ` · ${snippet}` : ""}`
    );
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    preReadErrText = null;
    const nextAttempt = attempt + 1;
    const retryHeaders: Record<string, string> = {
      ...reqHeaders,
      "x-amzn-kiro-attempt": `${nextAttempt};max=${MAX_ATTEMPTS}`,
    };
    upstreamRes = await fetchFn(
      url,
      { method: "POST", headers: retryHeaders, body: JSON.stringify(payload) },
      effectiveProxy
    );
  }

  if (!upstreamRes.ok) {
    const errText = preReadErrText !== null ? preReadErrText : await upstreamRes.text().catch(() => "");
    return {
      ok: false,
      status: upstreamRes.status,
      error: errText || `Kiro /v1/responses failed with status ${upstreamRes.status}`,
    };
  }

  const responseId = `chatcmpl-${requestId}`;
  const created = Math.floor(Date.now() / 1000);

  if (isStreaming) {
    return await streamKiroCreateResponse({
      upstreamRes,
      res,
      context,
      rawModel,
      targetModel,
      responseId,
      created,
      providerRequest: { url, headers: reqHeaders, body: payload },
    });
  }

  // Non-streaming path
  const rawText = await upstreamRes.text();
  let data: any;
  try {
    data = JSON.parse(rawText);
  } catch {
    return { ok: false, status: 502, error: "Failed to parse Kiro /v1/responses JSON response" };
  }

  const openAiJson = responsesApiToOpenAiResponse(data, rawModel);
  let clientResponseBody: any = openAiJson;
  if (clientFormat === "responses") {
    clientResponseBody = data;
  } else if (clientFormat === "anthropic") {
    clientResponseBody = AnthropicAdapter.openAiResponseToAnthropic(openAiJson, requestId);
  }

  if (isZeroContentResponse(clientResponseBody)) {
    return { ok: false, status: 502, error: "Upstream returned HTTP 200 with empty content" };
  }

  const durationMs = Date.now() - startTime;
  const usage = readKiroResponseUsage(data, context.rtkStats?.compressedTokens || 0, {
    contextWindow: resolveKiroContextWindow(targetModel),
  });
  const { promptTokens, completionTokens, cachedTokens, cacheCreationTokens, reasoningTokens } = usage;
  const calculatedCost = ResponseLogger.logSuccess({
    requestId,
    startTime,
    durationMs,
    clientTool: context.clientTool || "generic",
    rawModel: context.rawModel || targetModel,
    targetModel,
    providerId: "kiro",
    accountId: context.account?.id,
    accountName: context.account?.name,
    apiKeyId: context.apiKeyId,
    apiKeyName: context.apiKeyName,
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheCreationTokens,
    reasoningTokens,
    credits: usage.credits,
    tokensSavedByRtk: context.rtkStats?.tokensSaved || 0,
    is1mContext: context.is1mContext,
    requestHeaders: req.headers as Record<string, string>,
    requestBody: req.body,
    clientResponse: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: clientResponseBody,
    },
  });
  const doneMsg = formatDoneLine({
    durationMs,
    promptTokens,
    completionTokens,
    tokensSaved: context.rtkStats?.tokensSaved || 0,
    cost: calculatedCost,
  });
  logger.line(reqTag, LogSymbol.SUCCESS, `kiro/${targetModel} (responses) · ${doneMsg}`);

  res.status(200).json(clientResponseBody);
  return { ok: true, status: 200, json: clientResponseBody, logged: true, modelUsed: targetModel };
}
