import type {
  GeminiContent,
  GeminiFunctionCall,
  GeminiPart,
  GeminiRequestBody,
} from "./converter.js";
import { resolveGeminiSource } from "./converter.js";
import type {
  OriginalCloudCodeEnvelope,
  OriginalRequestMaterial,
} from "../../../shared/types/originalRequest.js";

/**
 * Intercepted request headers (Node `IncomingMessage["headers"]`-compatible).
 */
export type OriginalRequestHeaders = Record<string, string | string[] | undefined>;

type GeminiPartWithSnakeCall = { function_call?: GeminiFunctionCall };

/**
 * Derives the tool call id `convertGeminiToOpenAI` assigns to a `functionCall` part.
 * Single source of truth so captured thought signatures are keyed identically.
 */
export function deriveFunctionCallId(
  fc: { id?: string; name: string },
  turnIdx: number,
  partIdx: number
): string {
  return fc.id || `call_${turnIdx}_${partIdx}_${fc.name}`;
}

export function functionCallOf(part: GeminiPart | undefined): GeminiFunctionCall | undefined {
  if (!part) return undefined;
  return part.functionCall || (part as GeminiPartWithSnakeCall).function_call;
}

function thoughtSignatureOf(part: GeminiPart | undefined): string | undefined {
  if (!part) return undefined;
  const sig = part.thoughtSignature || part.thought_signature;
  return typeof sig === "string" && sig ? sig : undefined;
}

function readStringField(
  source: GeminiRequestBody | undefined,
  ...keys: string[]
): string | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

function readSessionIdField(
  source: GeminiRequestBody | undefined,
  ...keys: string[]
): string | number | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function readRecordField(
  source: GeminiRequestBody | undefined,
  ...keys: string[]
): Record<string, unknown> | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return { ...(value as Record<string, unknown>) };
    }
  }
  return undefined;
}

function readStringFromRecord(
  record: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

function readTrajectoryId(
  inner: GeminiRequestBody | undefined,
  outer: GeminiRequestBody | undefined
): string | undefined {
  for (const source of [inner, outer]) {
    const direct = readStringField(source, "trajectoryId", "trajectory_id");
    if (direct) return direct;
    const fromMetadata = readStringFromRecord(
      readRecordField(source, "metadata"),
      "trajectoryId",
      "trajectory_id"
    );
    if (fromMetadata) return fromMetadata;
  }
  return undefined;
}

// Keys modeled on OriginalCloudCodeEnvelope (re-emitted at their fixed positions
// instead of the extras). Trajectory keys are deliberately NOT listed: they stay in
// the extras so re-emission preserves their original envelope/request level.
const MODELED_KEYS: ReadonlySet<string> = new Set([
  "project",
  "model",
  "userAgent",
  "user_agent",
  "requestId",
  "request_id",
  "sessionId",
  "session_id",
  "metadata",
  "generationConfig",
  "generation_config",
]);

// Structural keys rebuilt by the provider from the routed messages/tools.
const STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  "request",
  "contents",
  "systemInstruction",
  "system_instruction",
  "tools",
  "toolConfig",
  "tool_config",
]);

function collectExtraFields(
  source: GeminiRequestBody | undefined
): Record<string, unknown> | undefined {
  if (!source) return undefined;
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (MODELED_KEYS.has(key) || STRUCTURAL_KEYS.has(key)) continue;
    if (value === undefined) continue;
    extras[key] = value;
  }
  return Object.keys(extras).length > 0 ? extras : undefined;
}

function collectThoughtSignatures(src: GeminiRequestBody): Record<string, string> {
  const signatures: Record<string, string> = {};
  const contents = Array.isArray(src.contents) ? src.contents : [];
  for (let turnIdx = 0; turnIdx < contents.length; turnIdx++) {
    const content: GeminiContent | undefined = contents[turnIdx];
    if (content?.role !== "model") continue;
    const parts = Array.isArray(content.parts) ? content.parts : [];
    for (let partIdx = 0; partIdx < parts.length; partIdx++) {
      const part = parts[partIdx];
      const fc = functionCallOf(part);
      if (!fc?.name) continue;
      const signature = thoughtSignatureOf(part);
      if (signature) {
        signatures[deriveFunctionCallId(fc, turnIdx, partIdx)] = signature;
      }
    }
  }
  return signatures;
}

const HEADER_CAPTURE_ALLOWLIST: ReadonlySet<string> = new Set(["user-agent"]);

function isCapturableHeader(key: string): boolean {
  const lower = key.toLowerCase();
  return HEADER_CAPTURE_ALLOWLIST.has(lower) || lower.startsWith("x-aicode-");
}

/**
 * Capture whitelist of non-secret headers only. Never captures authorization,
 * cookie or API keys; captured values are never fabricated and never emitted upstream.
 */
function captureHeaders(headers: OriginalRequestHeaders | undefined): Record<string, string> {
  const captured: Record<string, string> = {};
  if (!headers) return captured;
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    if (!isCapturableHeader(rawKey)) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
    if (typeof value === "string" && value) captured[rawKey.toLowerCase()] = value;
  }
  return captured;
}

/**
 * Captures the original Cloud Code PA envelope material of an intercepted request.
 *
 * Envelope (`.request` wrapper) vs inner request level is resolved with
 * `resolveGeminiSource`; remaining keys of each level are preserved in
 * `envelopeExtraFields` / `requestExtraFields` so opt-in re-emission can put every
 * field back at its original level. Metadata and generationConfig prefer the inner
 * request level and fall back to the envelope level.
 *
 * Protocol correctness only — this does not make the raw-proxy architecture
 * ToS-compliant (Google's Antigravity Additional Terms prohibit using Antigravity
 * OAuth/entitlements outside the official runtime).
 */
export function captureOriginalCloudCodeRequest(
  body: GeminiRequestBody,
  requestHeaders?: OriginalRequestHeaders
): OriginalRequestMaterial {
  const src = resolveGeminiSource(body);
  const envelopeLevel: GeminiRequestBody | undefined = src === body ? undefined : body;

  const envelope: OriginalCloudCodeEnvelope = {
    thoughtSignatures: collectThoughtSignatures(src),
  };

  const project = readStringField(envelopeLevel, "project") ?? readStringField(src, "project");
  if (project) envelope.project = project;
  const model = readStringField(envelopeLevel, "model") ?? readStringField(src, "model");
  if (model) envelope.model = model;
  const userAgent =
    readStringField(envelopeLevel, "userAgent", "user_agent") ??
    readStringField(src, "userAgent", "user_agent");
  if (userAgent) envelope.userAgent = userAgent;
  const requestId =
    readStringField(envelopeLevel, "requestId", "request_id") ??
    readStringField(src, "requestId", "request_id");
  if (requestId) envelope.requestId = requestId;

  const sessionId =
    readSessionIdField(src, "sessionId", "session_id") ??
    readSessionIdField(envelopeLevel, "sessionId", "session_id");
  if (sessionId !== undefined) envelope.sessionId = sessionId;

  const trajectoryId = readTrajectoryId(src, envelopeLevel);
  if (trajectoryId) envelope.trajectoryId = trajectoryId;

  const metadata = readRecordField(src, "metadata") ?? readRecordField(envelopeLevel, "metadata");
  if (metadata) envelope.metadata = metadata;

  const generationConfig =
    readRecordField(src, "generationConfig", "generation_config") ??
    readRecordField(envelopeLevel, "generationConfig", "generation_config");
  if (generationConfig) envelope.generationConfig = generationConfig;

  const envelopeExtraFields = collectExtraFields(envelopeLevel);
  if (envelopeExtraFields) envelope.envelopeExtraFields = envelopeExtraFields;
  const requestExtraFields = collectExtraFields(src);
  if (requestExtraFields) envelope.requestExtraFields = requestExtraFields;

  return {
    kind: "cloudcode-pa-envelope",
    capturedAt: Date.now(),
    envelope,
    headers: captureHeaders(requestHeaders),
  };
}
