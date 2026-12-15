/**
 * `mapigateOriginalRequest` — Original-request structure preservation.
 *
 * Purpose: when a Cloud Code PA (Google Antigravity) request is intercepted by the
 * Mapigate MITM handler, protocol conversion (Gemini -> OpenAI -> provider envelope)
 * would otherwise silently drop the client's original envelope material (requestId,
 * sessionId, trajectory ids, real thought signatures, metadata, generationConfig and
 * the remaining envelope/request extras). This module defines a single typed body
 * property that carries that material through every conversion stage instead of
 * discarding it.
 *
 * Lifecycle:
 *   1. Created at MITM capture (`src/mitm/handlers/antigravity/originalCapture.ts`)
 *      and attached to the converted client body by `convertGeminiToOpenAI`.
 *   2. Carried on the routed request body across the local gateway hop (JSON round
 *      trip), Token Saver processing (mutates messages in place, top-level properties
 *      untouched) and body cloning (`structuredClone`).
 *   3. Consumed OPT-IN at provider dispatch: a provider that wants the original
 *      parameters reads `body[ORIGINAL_REQUEST_BODY_KEY]` inside its
 *      `transformRequestBody` / `execute` and merges the chosen fields into its own
 *      upstream body (see `src/providers/runtime/antigravity/originalEnvelope.ts`).
 *   4. Stripped from every upstream-bound body of a provider that did NOT opt in
 *      (`src/server/proxy/singleModelExecutor.ts` and
 *      `src/providers/core/base/responsesExecution.ts`), so the property never leaks
 *      to third-party upstreams.
 *
 * The property is internal to the Mapigate pipeline; it is not part of any public API
 * contract and is never emitted upstream. The captured `headers` subset is capture-only
 * as well (documentation / debugging), never fabricated and never re-emitted.
 *
 * Note: this is protocol correctness work only and does not make the raw-proxy
 * architecture ToS-compliant (Google's Antigravity Additional Terms prohibit using
 * Antigravity OAuth/entitlements outside the official runtime).
 */

/** Body property carrying the preserved original-request material. */
export const ORIGINAL_REQUEST_BODY_KEY = "mapigateOriginalRequest";

/**
 * Original Cloud Code PA envelope material as intercepted at the MITM boundary.
 * All fields are captured values only — never synthesized.
 */
export interface OriginalCloudCodeEnvelope {
  /** Envelope `project` (captured for reference; project selection stays Mapigate-controlled). */
  project?: string;
  /** Envelope `model` (captured for reference; model routing stays Mapigate-controlled). */
  model?: string;
  /** Envelope `userAgent` value as sent by the client. */
  userAgent?: string;
  /** Envelope `requestId` (e.g. `agent/<conversationId>/<ts>/<trajectoryId>/<step>`). */
  requestId?: string;
  /** Request `sessionId` kept verbatim (numeric form preserved as number when sent as number). */
  sessionId?: string | number;
  /** Normalized trajectory id (from `trajectoryId`/`trajectory_id` at either level or metadata). */
  trajectoryId?: string;
  /** `metadata` (inner request level preferred, envelope level fallback). */
  metadata?: Record<string, unknown>;
  /** `generationConfig` (inner request level preferred, envelope level fallback). */
  generationConfig?: Record<string, unknown>;
  /**
   * Real server-provided thought signatures from `functionCall` parts, keyed by the
   * exact tool call id that `convertGeminiToOpenAI` assigned to the call.
   */
  thoughtSignatures: Record<string, string>;
  /** Every remaining envelope-level key (at its original level for re-emission). */
  envelopeExtraFields?: Record<string, unknown>;
  /** Every remaining request-level key (at its original level for re-emission). */
  requestExtraFields?: Record<string, unknown>;
}

/**
 * Full captured material attached to the routed body under `mapigateOriginalRequest`.
 */
export interface OriginalRequestMaterial {
  /** Discriminator for future material kinds (today only Cloud Code PA envelopes). */
  kind: "cloudcode-pa-envelope";
  /** Capture timestamp (ms). */
  capturedAt: number;
  envelope: OriginalCloudCodeEnvelope;
  /**
   * Capture whitelist of non-secret intercepted request headers only
   * (`user-agent` and any `x-aicode-*` present on the request). Never contains
   * authorization/cookie/API keys, and never emitted upstream.
   */
  headers: Record<string, string>;
}

/** Body shapes that may carry the original-request property. */
export interface OriginalRequestCarrier {
  [ORIGINAL_REQUEST_BODY_KEY]?: OriginalRequestMaterial;
}

/**
 * Attach the captured material to a routed request body (mutates and returns `body`).
 */
export function attachOriginalRequest<T extends object>(
  body: T,
  material: OriginalRequestMaterial
): T & OriginalRequestCarrier {
  return Object.assign(body, { [ORIGINAL_REQUEST_BODY_KEY]: material });
}

/**
 * Read the captured material from a routed request body (fail-open: returns
 * `undefined` for missing or malformed values instead of throwing).
 */
export function readOriginalRequest(body: unknown): OriginalRequestMaterial | undefined {
  if (!body || typeof body !== "object") return undefined;
  const raw = (body as Record<string, unknown>)[ORIGINAL_REQUEST_BODY_KEY];
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Record<string, unknown>;
  if (candidate.kind !== "cloudcode-pa-envelope") return undefined;
  if (!candidate.envelope || typeof candidate.envelope !== "object") return undefined;
  return candidate as unknown as OriginalRequestMaterial;
}

/**
 * Remove the property from an upstream-bound body of a provider that did not opt in
 * (mutates and returns `body`). Fail-open for non-object bodies.
 */
export function stripOriginalRequest<T>(body: T): T {
  if (body && typeof body === "object") {
    delete (body as unknown as Record<string, unknown>)[ORIGINAL_REQUEST_BODY_KEY];
  }
  return body;
}
