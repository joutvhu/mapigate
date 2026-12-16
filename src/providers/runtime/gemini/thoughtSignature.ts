import { randomUUID } from "node:crypto";

const MEMORY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SIGNATURES = 2000;

interface SignatureEntry {
  signature: string;
  expiresAt: number;
}

interface CaptureState {
  signatureByIndex: Map<string, string>;
  idByIndex: Map<string, string>;
}

const signatures = new Map<string, SignatureEntry>();
const captureStates = new WeakMap<object, CaptureState>();

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function prune(): void {
  const now = Date.now();
  for (const [key, entry] of signatures) {
    if (entry.expiresAt <= now) signatures.delete(key);
  }
  while (signatures.size > MAX_SIGNATURES) {
    const oldest = signatures.keys().next().value;
    if (!oldest) break;
    signatures.delete(oldest);
  }
}

export function clearGeminiThoughtSignatures(): void {
  signatures.clear();
}

function remember(toolCallId: string, signature: string): void {
  prune();
  signatures.set(toolCallId, { signature, expiresAt: Date.now() + MEMORY_TTL_MS });
}

function recall(toolCallId: string): string | undefined {
  const entry = signatures.get(toolCallId);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    signatures.delete(toolCallId);
    return undefined;
  }
  signatures.delete(toolCallId);
  signatures.set(toolCallId, entry);
  return entry.signature;
}

function readSignature(toolCall: any): string | undefined {
  const google = toolCall?.extra_content?.google;
  return (
    text(google?.thought_signature) ||
    text(google?.thoughtSignature) ||
    text(toolCall?.function?.thought_signature) ||
    text(toolCall?.function?.thoughtSignature)
  );
}

function promote(toolCall: any, signature: string): void {
  const current = toolCall.extra_content;
  const google = current && typeof current === "object" ? current.google : undefined;
  if (text(google?.thought_signature)) return;
  toolCall.extra_content = {
    ...(current && typeof current === "object" ? current : {}),
    google: {
      ...(google && typeof google === "object" ? google : {}),
      thought_signature: signature,
    },
  };
}

function stateFor(context?: object): CaptureState | undefined {
  if (!context) return undefined;
  let state = captureStates.get(context);
  if (!state) {
    state = { signatureByIndex: new Map(), idByIndex: new Map() };
    captureStates.set(context, state);
  }
  return state;
}

function captureCall(
  toolCall: any,
  choiceIndex: number,
  state: CaptureState | undefined,
  assignMissingId: boolean
): void {
  if (!toolCall || typeof toolCall !== "object") return;
  const signature = readSignature(toolCall);
  if (signature) promote(toolCall, signature);

  let id = text(toolCall.id);
  if (!id && assignMissingId && signature) {
    id = `call_${randomUUID()}`;
    toolCall.id = id;
  }

  const key = typeof toolCall.index === "number" ? `${choiceIndex}:${toolCall.index}` : undefined;
  if (state && key) {
    if (signature) state.signatureByIndex.set(key, signature);
    if (id) state.idByIndex.set(key, id);
  }

  const resolvedId = id || (key ? state?.idByIndex.get(key) : undefined);
  const resolvedSig = signature || (key ? state?.signatureByIndex.get(key) : undefined);
  if (resolvedId && resolvedSig) remember(resolvedId, resolvedSig);
}

export function captureGeminiThoughtSignatures(payload: any, context?: object): void {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.choices)) return;
  const state = stateFor(context);
  for (const choice of payload.choices) {
    const choiceIndex = typeof choice?.index === "number" ? choice.index : 0;
    if (Array.isArray(choice?.delta?.tool_calls)) {
      for (const toolCall of choice.delta.tool_calls) {
        captureCall(toolCall, choiceIndex, state, false);
      }
    }
    if (Array.isArray(choice?.message?.tool_calls)) {
      for (const toolCall of choice.message.tool_calls) {
        captureCall(toolCall, choiceIndex, state, true);
      }
    }
  }
}

function withSignature(toolCall: any): any {
  if (!toolCall || typeof toolCall !== "object") return toolCall;
  const echoed = text(toolCall.extra_content?.google?.thought_signature);
  const fromFunction =
    text(toolCall.function?.thought_signature) || text(toolCall.function?.thoughtSignature);
  const stored = text(toolCall.id) ? recall(toolCall.id) : undefined;
  const signature = echoed || fromFunction || stored;
  if (!signature || (echoed === signature && !fromFunction)) return toolCall;

  const fn =
    toolCall.function && typeof toolCall.function === "object"
      ? { ...toolCall.function }
      : toolCall.function;
  if (fn && typeof fn === "object") {
    delete fn.thought_signature;
    delete fn.thoughtSignature;
  }
  const current = toolCall.extra_content;
  const google = current && typeof current === "object" ? current.google : undefined;
  return {
    ...toolCall,
    ...(fn ? { function: fn } : {}),
    extra_content: {
      ...(current && typeof current === "object" ? current : {}),
      google: {
        ...(google && typeof google === "object" ? google : {}),
        thought_signature: signature,
      },
    },
  };
}

export function attachGeminiThoughtSignatures(payload: any): any {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.messages)) return payload;
  let changed = false;
  const messages = payload.messages.map((msg: any) => {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.tool_calls)) return msg;
    let callsChanged = false;
    const toolCalls = msg.tool_calls.map((toolCall: any) => {
      const next = withSignature(toolCall);
      if (next !== toolCall) callsChanged = true;
      return next;
    });
    if (!callsChanged) return msg;
    changed = true;
    return { ...msg, tool_calls: toolCalls };
  });
  return changed ? { ...payload, messages } : payload;
}
