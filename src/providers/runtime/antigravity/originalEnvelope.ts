import {
  readOriginalRequest,
  type OriginalRequestMaterial,
} from "../../../shared/types/originalRequest.js";

/**
 * Opt-in reuse bundle of the original Cloud Code PA envelope material
 * (`mapigateOriginalRequest`, see `src/shared/types/originalRequest.ts`).
 *
 * The antigravity provider is the only provider that opts in: when the routed body
 * carries captured material, the rebuilt upstream envelope reuses the client's
 * requestId, sessionId (verbatim, numeric form kept), metadata, generationConfig and
 * real thought signatures, and re-emits every extra field at its original level.
 * `project` and `model` stay Mapigate-controlled (account orchestration + routing)
 * and are never taken from the original material. Without the property the executor
 * keeps its synthesized envelope behavior.
 */
export interface OriginalEnvelopeReuse {
  originalRequest: OriginalRequestMaterial | undefined;
  requestId: string | undefined;
  /** Kept verbatim — numeric session ids stay numbers (never re-hashed). */
  sessionId: string | number | undefined;
  metadata: Record<string, unknown> | undefined;
  generationConfig: Record<string, unknown> | undefined;
  /** Real thought signatures keyed by tool call id (original -> store -> unsigned). */
  thoughtSignatures: Record<string, string>;
  envelopeExtraFields: Record<string, unknown>;
  requestExtraFields: Record<string, unknown>;
}

function toStringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== "object") return out;
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val === "string" && val) out[key] = val;
  }
  return out;
}

function toObjectRecord(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!value || typeof value !== "object") return out;
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (val !== undefined) out[key] = val;
  }
  return out;
}

/**
 * Resolves the typed reuse bundle from a routed request body (fail-open: a body
 * without the property yields an empty bundle).
 */
export function resolveOriginalEnvelopeReuse(body: unknown): OriginalEnvelopeReuse {
  const originalRequest = readOriginalRequest(body);
  const envelope = originalRequest?.envelope;
  return {
    originalRequest,
    requestId: envelope?.requestId,
    sessionId: envelope?.sessionId,
    metadata: envelope?.metadata,
    generationConfig: envelope?.generationConfig,
    thoughtSignatures: toStringRecord(envelope?.thoughtSignatures),
    envelopeExtraFields: toObjectRecord(envelope?.envelopeExtraFields),
    requestExtraFields: toObjectRecord(envelope?.requestExtraFields),
  };
}
