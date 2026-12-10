import { buildKiroServiceEndpoint } from "./models.js";
import { KIRO_DEFAULT_REGION } from "./constants.js";
import { extractPlainTextContent } from "../../../shared/utils/extractText.js";
import { resolveTargetEffortFromContext } from "../../../core/thinking/effortResolver.js";

export type KiroCreateResponseMode = "auto" | "always" | "off";

export function getKiroCreateResponseMode(): KiroCreateResponseMode {
  const raw = (process.env.MAPIGATE_KIRO_CREATE_RESPONSE || "auto").trim().toLowerCase();
  if (raw === "always") return "always";
  if (raw === "off" || raw === "false" || raw === "0") return "off";
  return "auto";
}

export function isKiroUserRateExceeded(status: number, errText: string): boolean {
  return status === 429 && typeof errText === "string" && errText.includes("USER_REQUEST_RATE_EXCEEDED");
}

const KIRO_GAR_COOLDOWN_MS = 10 * 60 * 1000;
const garCooldownMap = new Map<string, number>();

export function isKiroGarInCooldown(accountKey: string, now = Date.now()): boolean {
  if (!accountKey) return false;
  const expiresAt = garCooldownMap.get(accountKey);
  if (!expiresAt) return false;
  if (now >= expiresAt) {
    garCooldownMap.delete(accountKey);
    return false;
  }
  return true;
}

export function markKiroGarRateLimited(
  accountKey: string,
  cooldownMs = KIRO_GAR_COOLDOWN_MS,
  now = Date.now()
): void {
  if (!accountKey) return;
  garCooldownMap.set(accountKey, now + cooldownMs);
}

export function clearKiroGarCooldown(accountKey?: string): void {
  if (accountKey) {
    garCooldownMap.delete(accountKey);
  } else {
    garCooldownMap.clear();
  }
}

/**
 * Extracts retry delay in milliseconds from Kiro /v1/responses 429 headers or JSON body,
 * matching Kiro IDE's `parseRetryAfterMsHeader` / `parseRetryAfterHeader` logic.
 */
export function parseKiroRetryAfterMs(
  headers?: Headers | Record<string, string | string[] | undefined>,
  bodyText?: string,
  now = Date.now()
): number | undefined {
  const readHeader = (name: string): string | undefined => {
    if (!headers) return undefined;
    if (typeof (headers as Headers).get === "function") {
      return (headers as Headers).get(name) ?? undefined;
    }
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) {
        return Array.isArray(v) ? v[0] : v;
      }
    }
    return undefined;
  };

  const kiroMsRaw = readHeader("x-amzn-kiro-ratelimit-retry-after")?.trim();
  if (kiroMsRaw) {
    const ms = Number(kiroMsRaw);
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }

  if (bodyText && bodyText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(bodyText);
      const bodyMs = parsed?.retryAfterMilliseconds;
      if (typeof bodyMs === "number" && Number.isFinite(bodyMs) && bodyMs >= 0) {
        return bodyMs;
      }
    } catch {}
  }

  const retryAfterRaw = readHeader("retry-after")?.trim();
  if (retryAfterRaw) {
    if (/^\d+(\.\d+)?$/.test(retryAfterRaw)) {
      const secs = Number(retryAfterRaw);
      if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
    }
    const parsedDate = Date.parse(retryAfterRaw);
    if (Number.isFinite(parsedDate)) {
      return Math.max(0, parsedDate - now);
    }
  }

  return undefined;
}

export interface KiroCreateResponseMappedError {
  status: number;
  message: string;
  code?: string;
  type?: string;
}

const KIRO_STREAM_ERROR_TYPES = new Set([
  "invalid_request",
  "not_found",
  "too_many_requests",
  "insufficient_quota",
  "server_error",
  "model_error",
]);

const KIRO_FORBIDDEN_CODES = new Set([
  "FEATURE_NOT_SUPPORTED",
  "TEMPORARILY_SUSPENDED",
  "UNAUTHORIZED_CUSTOMIZATION_RESOURCE_ACCESS",
  "UNAUTHORIZED_WORKSPACE_CONTEXT_FEATURE_ACCESS",
]);

const KIRO_BAD_REQUEST_CODES = new Set([
  "CONTENT_LENGTH_EXCEEDS_THRESHOLD",
  "DISALLOWED_FILE_TYPE",
  "DOCUMENT_COUNT_EXCEEDED",
  "DOCUMENT_DUPLICATE_NAME",
  "DOCUMENT_MAXIMUM_PAGES_EXCEEDED",
  "DOCUMENT_MODEL_NOT_SUPPORTED",
  "DOCUMENT_PASSWORD_PROTECTED",
  "DOCUMENT_SIZE_EXCEEDED",
  "IMAGE_COUNT_EXCEEDED",
  "IMAGE_DIMENSION_EXCEEDED",
  "IMAGE_FORMAT_UNSUPPORTED",
  "IMAGE_MIME_MISMATCH",
  "IMAGE_SIZE_EXCEEDED",
  "INVALID_CONVERSATION_ID",
  "INVALID_DOCUMENT_NAME",
  "INVALID_KMS_GRANT",
  "PROMPT_TOO_LONG",
  "REQUEST_BODY_INVALID",
  "REQUEST_BODY_INVALID_JSON",
  "THINKING_SIGNATURE_INVALID",
  "TOOL_CONFIG_MISSING",
  "TOOL_DUPLICATE",
  "TOOL_SCHEMA_INVALID",
  "TOOL_USE_RESULT_MISMATCH",
  "UNSUPPORTED_LANGUAGE",
]);

/**
 * Maps Kiro /v1/responses in-band SSE error payloads (from `error` or `response.failed`)
 * to HTTP status codes matching Kiro IDE's CreateResponse error classifier (`Vfc` / `ehi`).
 */
export function mapKiroCreateResponseError(
  err: any,
  fallbackStatus = 502
): KiroCreateResponseMappedError {
  const errObj = err && typeof err === "object" ? err : {};
  const rawType = typeof errObj.type === "string" ? errObj.type : undefined;
  const rawCode = typeof errObj.code === "string" ? errObj.code : undefined;
  const codeRaw = rawCode || "";
  const codeLower = codeRaw.toLowerCase();
  const typeLower = (rawType || "").toLowerCase() || (KIRO_STREAM_ERROR_TYPES.has(codeLower) ? codeLower : "");
  const codeUpper = codeRaw.replace(/^kiro:/i, "").toUpperCase();

  let status = fallbackStatus;
  if (codeRaw === "context_length_exceeded" || codeUpper === "CONTENT_LENGTH_EXCEEDS_THRESHOLD") {
    status = 413;
  } else if (codeRaw === "model_not_found" || typeLower === "not_found" || codeUpper === "INVALID_MODEL_ID") {
    status = 404;
  } else if (
    typeLower === "too_many_requests" ||
    codeRaw === "rate_limit_exceeded" ||
    codeUpper === "USER_REQUEST_RATE_EXCEEDED" ||
    codeUpper === "CREDIT_CONSUMPTION_RATE_EXCEEDED" ||
    codeUpper === "SERVICE_REQUEST_RATE_EXCEEDED" ||
    codeUpper === "DAILY_REQUEST_COUNT" ||
    codeUpper === "INSUFFICIENT_MODEL_CAPACITY"
  ) {
    status = 429;
  } else if (
    typeLower === "insufficient_quota" ||
    codeRaw === "credit_balance_exhausted" ||
    codeUpper === "MONTHLY_REQUEST_COUNT" ||
    codeUpper === "USAGE_LIMIT_REACHED" ||
    codeUpper === "OVERAGE_REQUEST_LIMIT_EXCEEDED" ||
    codeUpper === "CONVERSATION_LIMIT_EXCEEDED"
  ) {
    status = 402;
  } else if (
    codeRaw === "access_denied" ||
    codeRaw === "kiro:model_requires_user_opt_in" ||
    codeUpper === "MODEL_REQUIRES_USER_OPT_IN" ||
    KIRO_FORBIDDEN_CODES.has(codeUpper)
  ) {
    status = 403;
  } else if (
    typeLower === "invalid_request" ||
    codeRaw === "invalid_function_parameters" ||
    codeRaw === "invalid_json" ||
    KIRO_BAD_REQUEST_CODES.has(codeUpper) ||
    /^(invalid|unsupported|missing)_/.test(codeLower)
  ) {
    status = 400;
  } else if (
    codeRaw === "server_is_overloaded" ||
    codeUpper === "MODEL_TEMPORARILY_UNAVAILABLE"
  ) {
    status = 503;
  } else if (typeLower === "model_error" || typeLower === "server_error") {
    status = 500;
  }

  const message =
    (typeof errObj.message === "string" && errObj.message.trim()) ||
    `Kiro /v1/responses stream failed (${rawType || rawCode || "unknown"})`;

  return {
    status,
    message,
    ...(rawCode ? { code: rawCode } : {}),
    ...(rawType ? { type: rawType } : {}),
  };
}

export function buildKiroCreateResponseUrl(region?: string): string {
  return `${buildKiroServiceEndpoint("runtime", (region || "").trim() || KIRO_DEFAULT_REGION)}/v1/responses`;
}

function buildKiroReasoningField(
  body: any,
  resolvedEffort?: string | null
): Record<string, any> | undefined {
  const rawReasoning =
    body?.reasoning && typeof body.reasoning === "object" && !Array.isArray(body.reasoning)
      ? body.reasoning
      : undefined;
  const thinkingObj =
    body?.thinking && typeof body.thinking === "object" && !Array.isArray(body.thinking)
      ? body.thinking
      : undefined;

  const type =
    (typeof rawReasoning?.type === "string" && rawReasoning.type.trim()) ||
    (typeof thinkingObj?.type === "string" && thinkingObj.type.trim()) ||
    undefined;

  let effort: string | undefined = typeof resolvedEffort === "string" ? resolvedEffort : undefined;
  if (type === "disabled" && (effort === "xhigh" || effort === "max")) {
    effort = "high";
  }

  const summary =
    (typeof rawReasoning?.summary === "string" && rawReasoning.summary.trim()) ||
    (typeof thinkingObj?.display === "string" && thinkingObj.display.trim()) ||
    undefined;

  const merged: Record<string, any> = {
    ...(rawReasoning || {}),
    ...(type ? { type } : {}),
    ...(summary ? { summary } : {}),
  };

  if (resolvedEffort === null || !effort) {
    delete merged.effort;
  } else {
    merged.effort = effort;
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function buildKiroCreateResponsePayload(
  body: any,
  upstreamModel: string,
  isStreaming: boolean,
  profileArn?: string,
  effortContext?: {
    targetEffort?: string;
    clientEffort?: string;
    providerThinkingMode?: string;
  }
): Record<string, any> {
  const effortRes = resolveTargetEffortFromContext({
    providerId: "kiro",
    targetModel: upstreamModel,
    targetEffort: effortContext?.targetEffort,
    clientEffort: effortContext?.clientEffort,
    body,
    providerThinkingMode: effortContext?.providerThinkingMode,
  });

  const payload: Record<string, any> = {
    model: effortRes.cleanModel || upstreamModel,
    stream: isStreaming,
  };
  const cleanProfileArn = (profileArn || "").trim();
  if (cleanProfileArn) {
    payload.profileArn = cleanProfileArn;
  }

  if (Array.isArray(body?.input)) {
    payload.input = body.input;
    if (body.instructions) payload.instructions = body.instructions;
  } else if (Array.isArray(body?.messages)) {
    const systemParts: string[] = [];
    const inputItems: any[] = [];

    for (const msg of body.messages) {
      if (!msg) continue;
      if (msg.role === "system" || msg.role === "developer") {
        const txt = extractPlainTextContent(msg.content);
        if (txt) systemParts.push(txt);
        continue;
      }

      if (msg.role === "user") {
        if (Array.isArray(msg.content)) {
          const parts = msg.content.map((c: any) => {
            if (c?.type === "text") return { type: "input_text", text: c.text ?? "" };
            if (c?.type === "image_url") {
              return {
                type: "input_image",
                image_url: c.image_url?.url || "",
                ...(c.image_url?.detail ? { detail: c.image_url.detail } : {}),
              };
            }
            return c;
          });
          inputItems.push({ type: "message", role: "user", content: parts });
        } else {
          inputItems.push({
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: String(msg.content ?? "") }],
          });
        }
      } else if (msg.role === "assistant") {
        const text = extractPlainTextContent(msg.content);
        if (text) {
          inputItems.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          });
        }
        if (Array.isArray(msg.tool_calls)) {
          for (const tc of msg.tool_calls) {
            if (!tc?.function?.name) continue;
            inputItems.push({
              type: "function_call",
              call_id: tc.id || `call_${Date.now()}`,
              name: tc.function.name,
              arguments:
                typeof tc.function.arguments === "string"
                  ? tc.function.arguments
                  : JSON.stringify(tc.function.arguments ?? {}),
            });
          }
        }
      } else if (msg.role === "tool") {
        inputItems.push({
          type: "function_call_output",
          call_id: msg.tool_call_id || "",
          output: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? ""),
        });
      }
    }

    if (systemParts.length > 0) {
      payload.instructions = systemParts.join("\n\n");
    }
    payload.input = inputItems;
  }

  if (Array.isArray(body?.tools) && body.tools.length > 0) {
    payload.tools = body.tools.map((t: any) => {
      if (t?.type === "function" && t.function) {
        return {
          type: "function",
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.parameters,
        };
      }
      return t;
    });
  }

  if (body?.tool_choice !== undefined) {
    payload.tool_choice = body.tool_choice;
  }

  const maxTokens = body?.max_output_tokens ?? body?.max_tokens;
  if (maxTokens !== undefined) payload.max_output_tokens = maxTokens;
  if (body?.temperature !== undefined) payload.temperature = body.temperature;
  if (body?.top_p !== undefined) payload.top_p = body.top_p;

  if (body?.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) && Object.keys(body.metadata).length > 0) {
    payload.metadata = body.metadata;
  }
  const reasoning = buildKiroReasoningField(body, effortRes.effort);
  if (reasoning) {
    payload.reasoning = reasoning;
  }

  return payload;
}

export function responsesApiToOpenAiResponse(data: any, model: string): any {
  const output: any[] = Array.isArray(data?.output) ? data.output : [];
  let contentText = "";
  let reasoningText = "";
  const toolCalls: any[] = [];

  for (const item of output) {
    if (!item) continue;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === "output_text" || part?.type === "text") {
          contentText += part.text || "";
        }
      }
    } else if (item.type === "reasoning") {
      const parts = Array.isArray(item.summary) ? item.summary : Array.isArray(item.content) ? item.content : [];
      for (const part of parts) {
        if (part?.text) reasoningText += part.text;
      }
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: item.call_id || item.id || `call_${Date.now()}`,
        type: "function",
        function: {
          name: item.name || "",
          arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
        },
      });
    }
  }

  const usage = data?.usage || {};
  const promptTokens = usage.input_tokens ?? 0;
  const completionTokens = usage.output_tokens ?? 0;

  return {
    id: data?.id ? `chatcmpl-${data.id}` : `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: data?.created_at || Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: contentText || null,
          ...(reasoningText ? { reasoning_content: reasoningText } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}
