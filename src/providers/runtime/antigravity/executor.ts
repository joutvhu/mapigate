import type { ProviderRequestContext, ModelCallResult } from "../../core/types.js";
import { executeUpstreamFetch } from "../../../server/proxy/proxyDispatcher.js";
import { ResponseLogger } from "../../../server/proxy/responseLogger.js";
import { AnthropicAdapter } from "../../../core/adapters/anthropicAdapter.js";
import {
  createResponsesStreamState,
  openAiChunkToResponsesEvents,
  finalizeResponsesStream,
  convertOpenAiResponseToResponsesApi,
} from "../../../core/adapters/responsesAdapter.js";
import { logger, LogSymbol, formatDoneLine } from "../../../shared/logger.js";
import { ProviderRepository } from "../../../storage/repositories/providerRepo.js";
import { AccountModelRepository } from "../../../storage/repositories/accountModelRepo.js";
import { SettingsRepository } from "../../../storage/repositories/settingsRepo.js";
import { formatUpstreamFetchError } from "../../../shared/utils/errorSanitizer.js";
import {
  isFixedVariantModel,
  resolveEffectiveEffort,
  resolveVariantModelForEffort,
  stripModelEffortSuffix,
} from "../../../core/thinking/effortResolver.js";
import { loadCodeAssist, refreshGoogleOAuthToken } from "./routes.js";
import { models } from "./models.js";
import { getAntigravityUserAgent } from "./clientBuild.js";
import { resolveOriginalEnvelopeReuse } from "./originalEnvelope.js";
import {
  cleanJSONSchemaForAntigravity,
  normalizeGeminiContents,
  isGemini4Model,
  sanitizeGeminiFunctionName,
  convertOpenAIContentToParts,
  tryParseJSON,
  mapFinishReason,
  createToolCallIdUniquifier,
  toNumericSessionId,
  resolveSessionId,
  ANTIGRAVITY_PROMPT_REWRITES,
  applyAntigravityPromptRewrites,
  isBare429PromptRejection,
  moveSystemInstructionToFirstUserTurn,
  buildIdeRequestId,
  ANTIGRAVITY_REQUEST_BLACKLIST,
  stripBlacklisted,
} from "./schema.js";

export { ANTIGRAVITY_REQUEST_BLACKLIST, stripBlacklisted };
import {
  storeGeminiThoughtSignature,
  getGeminiThoughtSignatureSync,
} from "./thoughtSignatureStore.js";
import { sanitizeToolArguments } from "../../../shared/utils/toolArgsSanitizer.js";
import { extractPlainTextContent } from "../../../shared/utils/extractText.js";

interface AntigravityAccountCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  projectId?: string;
}

function resolveAccountCredentials(context: ProviderRequestContext): AntigravityAccountCredentials | null {
  const account = context.account;
  const rawKey = account?.rawApiKey || (account as any)?.apiKey || (context.provider as any)?.apiKey || "";
  const psd = ((account?.providerSpecificData || {}) as any);

  let accessToken = rawKey;
  let refreshToken = psd.refreshToken || psd.refresh_token;
  let expiresAt = psd.expiresAt || psd.expires_at;
  let projectId = psd.projectId || psd.project_id;

  if (rawKey.startsWith("{")) {
    try {
      const parsed = JSON.parse(rawKey);
      accessToken = parsed.accessToken || parsed.access_token || "";
      refreshToken = parsed.refreshToken || parsed.refresh_token || refreshToken;
      expiresAt = parsed.expiresAt || parsed.expires_at || expiresAt;
      projectId = parsed.projectId || parsed.project_id || projectId;
    } catch {}
  }

  if (!accessToken && !refreshToken) return null;

  return {
    accessToken,
    refreshToken,
    expiresAt,
    projectId,
  };
}

function getGoogleErrorCodes(errorText: string): { status?: string; reasons: string[] } {
  try {
    const parsed: unknown = JSON.parse(errorText);
    if (!parsed || typeof parsed !== "object") return { reasons: [] };
    const wrapper = parsed as Record<string, unknown>;
    const error = wrapper.error && typeof wrapper.error === "object"
      ? wrapper.error as Record<string, unknown>
      : wrapper;
    const isSafeCode = (code: unknown): code is string =>
      typeof code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(code);
    const reasons = Array.isArray(error.details)
      ? error.details.flatMap((detail: unknown) => {
          if (!detail || typeof detail !== "object") return [];
          const reason = (detail as Record<string, unknown>).reason;
          return isSafeCode(reason) ? [reason] : [];
        })
      : [];
    return { status: isSafeCode(error.status) ? error.status : undefined, reasons: [...new Set(reasons)] };
  } catch {
    return { reasons: [] };
  }
}

function isAntigravityAccountRestriction(status: number, errorText: string): boolean {
  if (status !== 403) return false;
  const { reasons } = getGoogleErrorCodes(errorText);
  return reasons.includes("VALIDATION_REQUIRED") || reasons.includes("TOS_VIOLATION");
}

function antigravityErrorResult(
  response: Response,
  errorText: string,
  accountLabel: string,
  authRetryAttempted: boolean
): ModelCallResult {
  if (response.status === 401 || response.status === 403) {
    const { status, reasons } = getGoogleErrorCodes(errorText);
    const codes = [status, ...reasons].filter(Boolean);
    const contextLabel = authRetryAttempted ? "after OAuth refresh" : "without OAuth retry";
    logger.warn(
      "ANTIGRAVITY",
      `${accountLabel}: HTTP ${response.status} ${contextLabel}${codes.length ? ` · ${codes.join(" / ")}` : " · no structured reason"}`
    );
  }
  return {
    ok: false,
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    error: errorText || `Google Antigravity request failed with status ${response.status}`,
    ...(isAntigravityAccountRestriction(response.status, errorText) ? { skipAccountFailover: true } : {}),
  };
}

export async function executeAntigravity(
  context: ProviderRequestContext,
  providerInstance: any
): Promise<ModelCallResult> {
  const { req, res, targetModel, clientFormat, isPanel, startTime, requestId, reqTag = "AG" } = context;
  if (!res) {
    return { ok: false, status: 500, error: "Response object is required for Antigravity execution" };
  }
  const body = context.body || req?.body || {};
  const isStreaming = body.stream !== false && !isPanel;

  // 1. Resolve Account Credentials
  const accountLabel = context.account?.name || context.account?.id || "none";
  const creds = resolveAccountCredentials(context);
  if (!creds || (!creds.accessToken && !creds.refreshToken)) {
    logger.errorLine(
      reqTag,
      LogSymbol.ERROR,
      `Antigravity account '${accountLabel}' has no accessToken or refreshToken`
    );
    return {
      ok: false,
      status: 401,
      error: "No active Antigravity access token found. Please connect an Antigravity account.",
      accountName: accountLabel,
    };
  }

  // Refresh token proactively if missing accessToken or nearing expiry (within 5 minutes)
  const needsRefresh = Boolean(
    creds.refreshToken &&
      (!creds.accessToken || (creds.expiresAt && Date.now() >= creds.expiresAt - 300_000))
  );
  if (needsRefresh && creds.refreshToken) {
    try {
      const refreshed = await refreshGoogleOAuthToken(creds.refreshToken);
      if (refreshed?.accessToken) {
        creds.accessToken = refreshed.accessToken;
        creds.refreshToken = refreshed.refreshToken || creds.refreshToken;
        creds.expiresAt = Date.now() + (refreshed.expiresIn || 3600) * 1000;
        if (context.account) {
          context.account.rawApiKey = creds.accessToken;
          context.account.providerSpecificData = {
            ...(context.account.providerSpecificData || {}),
            refreshToken: creds.refreshToken,
            expiresAt: creds.expiresAt,
            projectId: creds.projectId,
          };
          if (context.account.id) {
            ProviderRepository.updateAccount(context.account.id, {
              rawApiKey: JSON.stringify(creds),
              providerSpecificData: context.account.providerSpecificData,
            });
          }
        }
      } else {
        logger.warn(reqTag, `Antigravity token refresh returned empty token for account '${accountLabel}'`);
      }
    } catch (err: any) {
      logger.warn(reqTag, `Antigravity token refresh failed for account '${accountLabel}': ${err?.message || err}`);
    }
  }

  if (!creds.accessToken) {
    logger.errorLine(
      reqTag,
      LogSymbol.ERROR,
      `Antigravity account '${accountLabel}' has no active accessToken after refresh`
    );
    return {
      ok: false,
      status: 401,
      error: "No active Antigravity access token found. Please connect an Antigravity account.",
      accountName: accountLabel,
    };
  }

  // Ensure Project ID exists
  let projectId = creds.projectId;
  if (!projectId) {
    try {
      const assist = await loadCodeAssist(creds.accessToken, context.provider?.clientProfile);
      if (assist?.projectId) {
        projectId = assist.projectId;
        creds.projectId = projectId;
        context.account!.providerSpecificData = {
          ...(context.account!.providerSpecificData || {}),
          projectId,
          tierId: assist.tierId,
        };
        ProviderRepository.updateAccount(context.account!.id, {
          providerSpecificData: context.account!.providerSpecificData,
        });
      }
    } catch {}
  }
  if (!projectId) {
    // Project id SSOT: cloudaicompanionProject.id from loadCodeAssist only — never fabricate one.
    // 503 keeps the per-account failover loop trying other pool accounts and surfaces a clear
    // recovery message when none can serve.
    logger.errorLine(
      reqTag,
      LogSymbol.ERROR,
      `Antigravity account '${accountLabel}' has no cloudaicompanionProject id (loadCodeAssist returned none)`
    );
    return {
      ok: false,
      status: 503,
      error: `Antigravity account '${accountLabel}' has no cloudaicompanionProject id (loadCodeAssist returned none). Reconnect the account (mapigate connect / Settings) to onboard a project.`,
      accountName: accountLabel,
    };
  }

  // 2. Resolve Target Model and Thinking Override
  const cleanModelName = (targetModel || "gemini-3.8-flash").replace(/^(antigravity|ag)\//, "");
  const strippedTarget = stripModelEffortSuffix(cleanModelName);
  const baseTargetModel = strippedTarget.model || cleanModelName;

  const availableModelsSet = new Set<string>();
  try {
    if (context.account?.id) {
      const accModels = AccountModelRepository.getAccountModels(context.account.id);
      if (accModels) {
        for (const m of accModels) availableModelsSet.add(m);
      }
    }
  } catch {}
  if (Array.isArray(context.provider?.models)) {
    for (const m of context.provider.models) {
      if (typeof m === "string" && m.trim()) availableModelsSet.add(m.trim());
    }
  }
  for (const m of models) {
    if (m?.id) availableModelsSet.add(m.id);
  }
  const availableModels = Array.from(availableModelsSet);
  const fixedVariant = isFixedVariantModel(baseTargetModel, availableModels);
  const requestedEffort = resolveEffectiveEffort({
    targetEffort: context.targetEffort || strippedTarget.effort,
    clientEffort: context.clientEffort,
    body,
    providerThinkingMode: context.provider?.thinkingMode,
    hasFixedVariant: fixedVariant,
  });
  const variantResolution = resolveVariantModelForEffort(baseTargetModel, requestedEffort, availableModels);
  const selectedModelName = variantResolution.matchedVariant ? variantResolution.model : baseTargetModel;

  const modelEntry = models.find((m) => m.id === selectedModelName);
  const rawUpstream = modelEntry?.upstreamModelId || selectedModelName;

  const match = rawUpstream.match(/^(.*)\(([^()]+)\)\s*$/);
  const upstreamModel = match ? match[1].trim() : rawUpstream;
  const _thinkingLevel = match ? match[2].trim() : requestedEffort;

  // 3. Build Google Cloud Code PA Request Envelope
  const accountIdentifier =
    context.account?.id ||
    context.account?.name ||
    (context.account?.providerSpecificData as any)?.email ||
    (context.account as any)?.email ||
    "anonymous";
  const rawSessionId = resolveSessionId(req, body, accountIdentifier);
  const sessionId = toNumericSessionId(rawSessionId);

  // Opt-in reuse of the intercepted Cloud Code PA envelope material carried in
  // `mapigateOriginalRequest` (protocol correctness only — Google's Antigravity
  // Additional Terms prohibit using Antigravity OAuth/entitlements outside the
  // official runtime).
  const originalReuse = resolveOriginalEnvelopeReuse(body);

  const rawMessages: any[] = Array.isArray(body.messages) ? body.messages : [];
  const messages: any[] = rawMessages;
  let systemText: string | undefined;

  const systemParts: string[] = [];
  for (const m of messages) {
    if (m && (m.role === "system" || m.role === "developer")) {
      const txt = extractPlainTextContent(m.content);
      if (txt) systemParts.push(txt);
    }
  }
  if (systemParts.length > 0) {
    systemText = systemParts.join("\n\n");
  } else if (body.system != null) {
    const sys = extractPlainTextContent(body.system);
    if (sys) systemText = sys;
  } else if (Array.isArray(body.systemInstruction?.parts)) {
    const sys = body.systemInstruction.parts
      .map((p: any) => (typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n\n");
    if (sys) systemText = sys;
  }
  if (systemText) {
    systemText = applyAntigravityPromptRewrites(systemText);
  }

  // Pre-build tool responses FIFO queue keyed by tool_call_id
  const toolResponses: Record<string, any[]> = {};
  for (const msg of messages) {
    if (msg.role === "tool" && msg.tool_call_id) {
      (toolResponses[msg.tool_call_id] ||= []).push(msg.content);
    }
  }
  const toolResponseCursor: Record<string, number> = {};

  const tcID2Name: Record<string, string> = {};
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.id && tc.function?.name) {
          tcID2Name[tc.id] = tc.function.name;
        }
      }
    }
  }

  const uniquifier = createToolCallIdUniquifier();
  const rawContents: any[] = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "system" || m.role === "developer") continue;

    if (m.role === "user") {
      const parts = convertOpenAIContentToParts(m.content);
      if (parts.length > 0) {
        rawContents.push({ role: "user", parts });
      }
    } else if (m.role === "assistant") {
      const parts: any[] = [];
      const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;

      // Note: Strip thought-only parts from historical assistant turns (Gemini rejects or loops on them)
      if (m.content) {
        const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
        if (text) parts.push({ text });
      }

      if (hasToolCalls) {
        const toolCallIds: Array<{ origId: string; emitId: string; name: string }> = [];

        for (const tc of m.tool_calls) {
          if (tc.type !== "function" || !tc.function) continue;
          const rawArgs = tryParseJSON(tc.function.arguments);
          const args = sanitizeToolArguments(rawArgs || tc.function.arguments);
          const origId = tc.id || `call_${Date.now()}`;
          const emitId = uniquifier.next(origId);

          // Thought signatures come from the original intercepted request or from real
          // stream responses (cached per tool_call_id). Never replay fabricated/default
          // signatures: parts without a real signature stay unsigned.
          const cachedSig =
            originalReuse.thoughtSignatures[origId] ||
            getGeminiThoughtSignatureSync(origId, String(rawSessionId || sessionId), targetModel);

          const part: any = {
            functionCall: {
              id: emitId,
              name: sanitizeGeminiFunctionName(tc.function.name),
              args,
            },
          };
          if (cachedSig) {
            part.thoughtSignature = cachedSig;
          }
          parts.push(part);
          toolCallIds.push({ origId, emitId, name: tc.function.name });
        }

        if (parts.length > 0) {
          rawContents.push({ role: "model", parts });
        }

        // Pair tool responses immediately with the calling function calls
        const isIntermediate = i < messages.length - 1;
        const hasActualResponses = toolCallIds.some(
          ({ origId }) => (toolResponseCursor[origId] || 0) < (toolResponses[origId]?.length ?? 0)
        );

        if (hasActualResponses || isIntermediate) {
          const toolParts: any[] = [];
          for (const { origId, emitId, name: callName } of toolCallIds) {
            const queue = toolResponses[origId];
            const cursor = toolResponseCursor[origId] || 0;
            let resp: any = "";
            if (queue && cursor < queue.length) {
              resp = queue[cursor];
              toolResponseCursor[origId] = cursor + 1;
            }

            let name = callName || tcID2Name[origId];
            if (!name) {
              const idParts = String(origId).split("-");
              if (idParts.length > 2) {
                name = idParts.slice(0, -2).join("-");
              } else {
                name = origId || "tool";
              }
            }

            let parsedResp = tryParseJSON(resp);
            if (parsedResp === null) {
              parsedResp = { result: resp };
            } else if (typeof parsedResp !== "object") {
              parsedResp = { result: parsedResp };
            }

            toolParts.push({
              functionResponse: {
                id: emitId,
                name: sanitizeGeminiFunctionName(name),
                response: { result: parsedResp },
              },
            });
          }

          if (toolParts.length > 0) {
            rawContents.push({ role: "user", parts: toolParts });
          }
        }
      } else if (parts.length > 0) {
        rawContents.push({ role: "model", parts });
      }
    }
    // Note: msg.role === "tool" is ignored here as all tool results are consumed
    // in strict FIFO pairing with their initiating assistant function calls.
  }

  const isG4 = isGemini4Model(targetModel) || isGemini4Model(upstreamModel);
  const contents = normalizeGeminiContents(rawContents, upstreamModel || targetModel);

  // Tools declaration
  let tools: any[] | undefined;
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const declarations: any[] = [];
    for (const t of body.tools) {
      if (t.name && (t.input_schema || t.parameters)) {
        declarations.push({
          name: sanitizeGeminiFunctionName(t.name),
          description: t.description || "",
          parameters: cleanJSONSchemaForAntigravity(t.input_schema || t.parameters || { type: "object", properties: {} }),
        });
      } else if (t.type === "function" && t.function) {
        declarations.push({
          name: sanitizeGeminiFunctionName(t.function.name),
          description: t.function.description || "",
          parameters: cleanJSONSchemaForAntigravity(t.function.parameters || { type: "object", properties: {} }),
        });
      } else if (t.function?.name) {
        declarations.push({
          name: sanitizeGeminiFunctionName(t.function.name),
          description: t.function.description || "",
          parameters: cleanJSONSchemaForAntigravity(t.function.parameters || { type: "object", properties: {} }),
        });
      }
    }
    if (declarations.length > 0) {
      tools = [{ functionDeclarations: declarations }];
    }
  }

  const generationConfig: any = {};
  if (originalReuse.generationConfig) {
    // Reuse the intercepted generationConfig verbatim (after stripBlacklisted).
    Object.assign(generationConfig, originalReuse.generationConfig);
  } else {
    if (!isG4) {
      if (body.temperature != null) generationConfig.temperature = body.temperature;
      if (body.top_p != null) generationConfig.topP = body.top_p;
      if (body.top_k != null) generationConfig.topK = body.top_k;
    }
    if (body.max_tokens != null) {
      generationConfig.maxOutputTokens = body.max_tokens;
    }
  }
  stripBlacklisted(generationConfig);

  const ideRequestId =
    originalReuse.requestId ||
    buildIdeRequestId({
      sessionId: String(sessionId),
      model: upstreamModel,
      contentCount: contents.length,
      requestType: "agent",
    });

  // project and model stay Mapigate-controlled (account orchestration + routing) and
  // are never overridden from the original request material.
  const envelope = {
    ...originalReuse.envelopeExtraFields,
    project: projectId,
    model: upstreamModel,
    userAgent: "antigravity",
    requestId: ideRequestId,
    request: {
      ...originalReuse.requestExtraFields,
      contents,
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      generationConfig,
      ...(tools ? { tools, toolConfig: { functionCallingConfig: { mode: "VALIDATED" } } } : {}),
      ...(originalReuse.metadata ? { metadata: originalReuse.metadata } : {}),
      sessionId: originalReuse.sessionId ?? sessionId,
    },
  };

  // 4. Endpoint URL and Headers
  const baseUrl = (context.provider?.baseUrl || "https://daily-cloudcode-pa.googleapis.com").replace(/\/+$/, "");
  const targetUrl = `${baseUrl}/v1internal:${isStreaming ? "streamGenerateContent?alt=sse" : "generateContent"}`;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${creds.accessToken}`,
    "User-Agent": getAntigravityUserAgent(context.provider?.clientProfile),
    Accept: isStreaming ? "text/event-stream" : "application/json",
  };
  const configuredUa = context.provider?.customHeaders && Object.entries(context.provider.customHeaders)
    .find(([key]) => key.toLowerCase() === "user-agent");
  if (configuredUa) {
    if (configuredUa[1]) headers["User-Agent"] = configuredUa[1];
    else delete headers["User-Agent"];
  } else if (context.provider?.customHeaders && "userCustomHeaders" in context.provider &&
      Object.keys(context.provider.userCustomHeaders as Record<string, string>).some((key) => key.toLowerCase() === "user-agent")) {
    delete headers["User-Agent"];
  }

  let globalProxyUrl = "";
  try {
    globalProxyUrl = SettingsRepository.getEndpointSettings().proxyUrl?.trim() || "";
  } catch {}
  const effectiveProxy = (context.provider?.proxyUrl && context.provider.proxyUrl.trim()) || globalProxyUrl;

  const upstreamTimeoutMs = Number(process.env.MAPIGATE_UPSTREAM_TIMEOUT_MS) || 180_000;
  const effectiveTimeoutMs = isStreaming
    ? Math.max(upstreamTimeoutMs, 1_800_000)
    : upstreamTimeoutMs;
  // Antigravity Go backend (`newCloudCodeTransport` / `openSSEStreamLeg`) strips HTTP/2 ("h2")
  // in TLS ALPN to force HTTP/1.1, sets ResponseHeaderTimeout=0, and uses a 600s stream idle timeout.
  const hasExplicitHeadersTimeoutEnv =
    process.env.MAPIGATE_UPSTREAM_HEADERS_TIMEOUT_MS !== undefined &&
    process.env.MAPIGATE_UPSTREAM_HEADERS_TIMEOUT_MS.trim() !== "";
  const antigravityStreamTimeoutMs = Math.max(600_000, upstreamTimeoutMs);
  const headersTimeoutMs = hasExplicitHeadersTimeoutEnv
    ? undefined
    : isStreaming
      ? antigravityStreamTimeoutMs
      : effectiveTimeoutMs;
  const bodyTimeoutMs = isStreaming ? antigravityStreamTimeoutMs : effectiveTimeoutMs;

  const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
  const clientSignal = context.abortController?.signal;
  const combinedSignal =
    clientSignal && (AbortSignal as any).any
      ? (AbortSignal as any).any([clientSignal, timeoutSignal])
      : clientSignal || timeoutSignal;

  const dispatchFetch = async (
    payload: any
  ): Promise<{ response?: globalThis.Response; errorResult?: ModelCallResult }> => {
    try {
      const response = await executeUpstreamFetch(
        targetUrl,
        {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: combinedSignal,
          allowH2: false,
          ...(headersTimeoutMs !== undefined ? { headersTimeoutMs } : {}),
          bodyTimeoutMs,
        },
        effectiveProxy
      );
      return { response };
    } catch (fetchErr: any) {
      if (timeoutSignal.aborted) {
        return {
          errorResult: {
            ok: false,
            status: 504,
            error: `Upstream gateway timeout after ${effectiveTimeoutMs / 1000}s`,
            accountName: accountLabel,
          },
        };
      }
      if (clientSignal?.aborted) {
        return {
          errorResult: {
            ok: false,
            status: 499,
            error: "Client aborted request",
            accountName: accountLabel,
          },
        };
      }
      const cleanErr = formatUpstreamFetchError(fetchErr);
      logger.errorLine(
        reqTag,
        LogSymbol.ERROR,
        `FETCH FAILED · antigravity/${targetModel} · ${Date.now() - startTime}ms [req: ${requestId}]\n    ${cleanErr}`
      );
      return {
        errorResult: {
          ok: false,
          status: 502,
          error: cleanErr,
          text: cleanErr,
          accountName: accountLabel,
        },
      };
    }
  };

  // 5. Upstream Dispatch
  const initialDispatch = await dispatchFetch(envelope);
  if (initialDispatch.errorResult || !initialDispatch.response) {
    return initialDispatch.errorResult!;
  }
  let upstreamRes = initialDispatch.response;
  let authRetryAttempted = false;
  let errorText: string | undefined;
  if (!upstreamRes.ok && upstreamRes.status === 403) {
    errorText = await upstreamRes.text().catch(() => "");
  }

  // 401 / 403 Auth Retry
  if (
    !upstreamRes.ok &&
    (upstreamRes.status === 401 || upstreamRes.status === 403) &&
    !isAntigravityAccountRestriction(upstreamRes.status, errorText || "") &&
    providerInstance.handleAuthRefresh
  ) {
    const refreshed = await providerInstance.handleAuthRefresh(context, upstreamRes.status);
    if (refreshed) {
      const refreshedCreds = resolveAccountCredentials(context);
      if (refreshedCreds?.accessToken) {
        await upstreamRes.body?.cancel().catch(() => {});
        headers.Authorization = `Bearer ${refreshedCreds.accessToken}`;
        authRetryAttempted = true;
        const authRetryDispatch = await dispatchFetch(envelope);
        if (authRetryDispatch.errorResult || !authRetryDispatch.response) {
          return authRetryDispatch.errorResult!;
        }
        upstreamRes = authRetryDispatch.response;
        errorText = undefined;
      }
    }
  }

  if (!upstreamRes.ok) {
    const errText = errorText ?? await upstreamRes.text().catch(() => "");
    if (isBare429PromptRejection(upstreamRes.status, errText)) {
      if (envelope.request.systemInstruction?.parts?.length) {
        logger.warn(
          "ANTIGRAVITY",
          "Bare 429 RESOURCE_EXHAUSTED prompt rejection detected; retrying once with systemInstruction moved into first user turn"
        );
        const retryEnvelope = moveSystemInstructionToFirstUserTurn(envelope);
        const bare429Dispatch = await dispatchFetch(retryEnvelope);
        if (bare429Dispatch.errorResult || !bare429Dispatch.response) {
          return bare429Dispatch.errorResult!;
        }
        upstreamRes = bare429Dispatch.response;
        if (!upstreamRes.ok) {
          const retryErrText = await upstreamRes.text().catch(() => "");
          if (isBare429PromptRejection(upstreamRes.status, retryErrText)) {
            return {
              ok: false,
              status: 400,
              error: retryErrText || "Google Antigravity rejected prompt (bare 429 RESOURCE_EXHAUSTED)",
            };
          }
          return antigravityErrorResult(upstreamRes, retryErrText, accountLabel, authRetryAttempted);
        }
      } else {
        return {
          ok: false,
          status: 400,
          error: errText || "Google Antigravity rejected prompt (bare 429 RESOURCE_EXHAUSTED)",
        };
      }
    } else {
      return antigravityErrorResult(upstreamRes, errText, accountLabel, authRetryAttempted);
    }
  }

  const responseId = `chatcmpl-${requestId}`;
  const created = Math.floor(Date.now() / 1000);

  // 6. Non-Streaming Response Path
  if (!isStreaming) {
    const rawText = await upstreamRes.text();
    let data: any;
    try {
      data = JSON.parse(rawText);
    } catch {
      return { ok: false, status: 502, error: "Failed to parse Google Antigravity JSON response" };
    }

    const responseObj = data.response || data;
    const candidate = responseObj?.candidates?.[0];
    const parts = candidate?.content?.parts || [];

    let fullText = "";
    let reasoningText = "";
    const toolCalls: any[] = [];
    let currentThoughtSignature: string | null = null;

    for (const part of parts) {
      const sig = part.thoughtSignature || (part as any).thought_signature;
      if (sig) {
        currentThoughtSignature = sig;
      }
    }

    for (const part of parts) {
      if (part.thought) {
        if (part.text) {
          reasoningText += part.text;
        }
      } else if (part.text) {
        fullText += part.text;
      } else if (part.functionCall) {
        const rawArgs = part.functionCall.args || {};
        const cleanedArgs = sanitizeToolArguments(rawArgs);
        const toolCall = {
          id: part.functionCall.id || `${part.functionCall.name}-${Date.now()}-${toolCalls.length}`,
          type: "function",
          function: {
            name: part.functionCall.name,
            arguments: JSON.stringify(cleanedArgs),
          },
        };
        toolCalls.push(toolCall);
        const sig = part.thoughtSignature || (part as any).thought_signature || currentThoughtSignature;
        if (sig) {
          storeGeminiThoughtSignature(toolCall.id, sig, String(rawSessionId || sessionId), targetModel);
          currentThoughtSignature = null;
        }
        const argsStr = JSON.stringify(cleanedArgs);
        const argsPreview = argsStr.length > 100 ? argsStr.slice(0, 100) + "..." : argsStr;
        logger.line(reqTag, "🛠️", `Tool invoked: ${part.functionCall.name}(${argsPreview}) [${toolCall.id}]`);
      }
    }

    const rawFinishReason = mapFinishReason(candidate?.finishReason);
    const finishReason = toolCalls.length > 0 && rawFinishReason === "stop" ? "tool_calls" : rawFinishReason;
    const usage = responseObj?.usageMetadata || responseObj?.usage || {};
    const promptTokens = usage.promptTokenCount ?? usage.prompt_tokens ?? 0;
    const completionTokens = usage.candidatesTokenCount ?? usage.completion_tokens ?? 0;
    const cachedTokens = usage.cachedContentTokenCount ?? usage.cached_tokens ?? 0;

    const openAiResponse = {
      id: responseId,
      object: "chat.completion",
      created,
      model: targetModel,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: fullText || null,
            ...(reasoningText ? { reasoning_content: reasoningText } : {}),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: finishReason,
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };

    if (isPanel) {
      return { ok: true, status: 200, json: openAiResponse, logged: false, modelUsed: `antigravity/${targetModel}` };
    }

    if (clientFormat === "responses") {
      const responsesRes = convertOpenAiResponseToResponsesApi(openAiResponse);
      res.status(200).json(responsesRes);
    } else if (clientFormat === "anthropic") {
      const contentBlocks: any[] = [];
      if (reasoningText) contentBlocks.push({ type: "thinking", thinking: reasoningText });
      if (fullText) contentBlocks.push({ type: "text", text: fullText });
      for (const tc of toolCalls) {
        contentBlocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function?.name,
          input: tryParseJSON(tc.function?.arguments),
        });
      }

      const anthropicRes = {
        id: `msg_${requestId}`,
        type: "message",
        role: "assistant",
        model: targetModel,
        content: contentBlocks,
        stop_reason: toolCalls.length > 0 ? "tool_use" : (finishReason === "length" ? "max_tokens" : "end_turn"),
        usage: { input_tokens: promptTokens, output_tokens: completionTokens },
      };
      res.status(200).json(anthropicRes);
    } else {
      res.status(200).json(openAiResponse);
    }

    const durationMs = Date.now() - startTime;
    const calculatedCost = ResponseLogger.logSuccess({
      requestId,
      startTime,
      durationMs,
      clientTool: context.clientTool || "generic",
      rawModel: context.rawModel || targetModel,
      targetModel,
      providerId: "antigravity",
      accountId: context.account?.id,
      accountName: context.account?.name,
      apiKeyId: context.apiKeyId,
      apiKeyName: context.apiKeyName,
      promptTokens,
      completionTokens,
      cachedTokens,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      tokensSavedByRtk: context.rtkStats?.tokensSaved || 0,
      is1mContext: context.is1mContext,
      requestHeaders: req.headers as Record<string, string>,
      requestBody: req.body,
    });

    const doneMsg = formatDoneLine({
      durationMs,
      promptTokens,
      completionTokens,
      cachedTokens,
      tokensSaved: context.rtkStats?.tokensSaved || 0,
      cost: calculatedCost,
    });
    logger.line(reqTag, LogSymbol.USAGE, `antigravity/${targetModel} · ${doneMsg}`);

    return { ok: true, status: 200, json: openAiResponse, logged: true, modelUsed: targetModel };
  }

  // 7. Streaming Response Path
  if (!upstreamRes.body) {
    return { ok: false, status: 502, error: "Empty stream body from Google Antigravity" };
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let ttftMs = 0;
  let hasSentInitial = false;
  let geminiToolCallCount = 0;
  let currentThoughtSignature: string | null = null;
  const collectedToolCalls: Array<{ name: string; arguments?: any }> = [];

  const anthropicState =
    clientFormat === "anthropic" ? AnthropicAdapter.createStreamState(`msg_${requestId}`, body.tools) : undefined;
  const responsesState =
    clientFormat === "responses" ? createResponsesStreamState(requestId) : undefined;

  if (clientFormat === "anthropic") {
    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: `msg_${requestId}`,
          type: "message",
          role: "assistant",
          model: targetModel,
          content: [],
        },
      })}\n\n`
    );
  }

  const writeChunk = (chunk: any) => {
    if (clientFormat === "responses" && responsesState) {
      const events = openAiChunkToResponsesEvents(chunk, responsesState);
      for (const ev of events) {
        res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
      }
    } else if (clientFormat === "anthropic" && anthropicState) {
      const events = AnthropicAdapter.openAiChunkToAnthropicEvent(chunk, `msg_${requestId}`, anthropicState);
      for (const ev of events) res.write(ev);
    } else {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      if (!ttftMs) {
        ttftMs = Date.now() - startTime;
        logger.line(reqTag, LogSymbol.STREAM, `TTFT ${ttftMs}ms · streaming chunks...`);
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;

        const jsonStr = trimmed.slice(5).trim();
        if (!jsonStr || jsonStr === "[DONE]") continue;

        let parsed: any;
        try {
          parsed = JSON.parse(jsonStr);
        } catch {
          continue;
        }

        const respObj = parsed.response || parsed;
        const candidate = respObj?.candidates?.[0];
        if (!candidate) continue;

        const rawFinishReason = candidate.finishReason ? mapFinishReason(candidate.finishReason) : null;

        if (respObj?.usageMetadata) {
          promptTokens = respObj.usageMetadata.promptTokenCount || promptTokens;
          completionTokens = respObj.usageMetadata.candidatesTokenCount || completionTokens;
          if (respObj.usageMetadata.cachedContentTokenCount != null) {
            cachedTokens = respObj.usageMetadata.cachedContentTokenCount;
          }
        }

        if (!hasSentInitial) {
          hasSentInitial = true;
          writeChunk({
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model: targetModel,
            choices: [
              {
                index: 0,
                delta: { role: "assistant" },
                finish_reason: null,
              },
            ],
          });
        }

        const parts = candidate.content?.parts || [];
        for (const part of parts) {
          const sig = part.thoughtSignature || (part as any).thought_signature;
          if (sig) {
            currentThoughtSignature = sig;
          }
        }

        for (const part of parts) {
          if (part.thought) {
            if (part.text && part.text.length > 0) {
              const chunk = {
                id: responseId,
                object: "chat.completion.chunk",
                created,
                model: targetModel,
                choices: [
                  {
                    index: 0,
                    delta: { reasoning_content: part.text },
                    finish_reason: null,
                  },
                ],
              };
              writeChunk(chunk);
            }
          } else if (part.text) {
            const chunk = {
              id: responseId,
              object: "chat.completion.chunk",
              created,
              model: targetModel,
              choices: [
                {
                  index: 0,
                  delta: { content: part.text },
                  finish_reason: null,
                },
              ],
            };
            writeChunk(chunk);
          } else if (part.functionCall) {
            const rawArgs = part.functionCall.args || {};
            const cleanedArgs = sanitizeToolArguments(rawArgs);
            collectedToolCalls.push({
              name: part.functionCall.name,
              arguments: cleanedArgs,
            });
            const toolCall = {
              id: part.functionCall.id || `${part.functionCall.name}-${Date.now()}-${geminiToolCallCount}`,
              index: geminiToolCallCount,
              type: "function",
              function: {
                name: part.functionCall.name,
                arguments: JSON.stringify(cleanedArgs),
              },
            };
            geminiToolCallCount++;
            const sig = part.thoughtSignature || (part as any).thought_signature || currentThoughtSignature;
            if (sig) {
              storeGeminiThoughtSignature(toolCall.id, sig, String(rawSessionId || sessionId), targetModel);
              currentThoughtSignature = null;
            }
            const argsStr = JSON.stringify(cleanedArgs);
            const argsPreview = argsStr.length > 100 ? argsStr.slice(0, 100) + "..." : argsStr;
            logger.line(reqTag, "🛠️", `Tool invoked: ${part.functionCall.name}(${argsPreview}) [${toolCall.id}]`);
            const chunk = {
              id: responseId,
              object: "chat.completion.chunk",
              created,
              model: targetModel,
              choices: [
                {
                  index: 0,
                  delta: { tool_calls: [toolCall] },
                  finish_reason: null,
                },
              ],
            };
            writeChunk(chunk);
          }
        }

        if (rawFinishReason) {
          const finishReason = geminiToolCallCount > 0 && rawFinishReason === "stop" ? "tool_calls" : rawFinishReason;
          const finishChunk = {
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model: targetModel,
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
          };
          writeChunk(finishChunk);
        }
      }
    }
  } catch (err: any) {
    logger.warn("ANTIGRAVITY", `Stream read error: ${err.message}`);
  }

  if (clientFormat === "responses" && responsesState) {
    const finalEvents = finalizeResponsesStream(responsesState);
    for (const ev of finalEvents) {
      res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
    }
    res.write("data: [DONE]\n\n");
  } else if (clientFormat === "anthropic" && anthropicState) {
    const finalEvents = AnthropicAdapter.finalizeStream(anthropicState);
    for (const ev of finalEvents) res.write(ev);
  } else {
    res.write("data: [DONE]\n\n");
  }
  res.end();

  const durationMs = Date.now() - startTime;
  const calculatedCost = ResponseLogger.logSuccess({
    requestId,
    startTime,
    durationMs,
    clientTool: context.clientTool || "generic",
    rawModel: context.rawModel || targetModel,
    targetModel,
    providerId: "antigravity",
    accountId: context.account?.id,
    accountName: context.account?.name,
    apiKeyId: context.apiKeyId,
    apiKeyName: context.apiKeyName,
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    tokensSavedByRtk: context.rtkStats?.tokensSaved || 0,
    is1mContext: context.is1mContext,
    ttftMs,
    requestHeaders: req.headers as Record<string, string>,
    requestBody: req.body,
  });

  const doneMsg = formatDoneLine({
    durationMs,
    promptTokens,
    completionTokens,
    cachedTokens,
    tokensSaved: context.rtkStats?.tokensSaved || 0,
    cost: calculatedCost,
  });
  logger.line(reqTag, LogSymbol.USAGE, `antigravity/${targetModel} · ${doneMsg}`);

  return { ok: true, status: 200, isStream: true, modelUsed: targetModel };
}
