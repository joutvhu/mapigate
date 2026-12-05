import { AnthropicAdapter } from "../../../core/adapters/anthropicAdapter.js";
import {
  openAiChunkToResponsesEvents,
  type ResponsesStreamState,
} from "../../../core/adapters/responsesAdapter.js";
import {
  normalizeStreamToolCallIndices,
  type StreamToolCallTracker,
} from "../../../core/adapters/helpers/index.js";
import type { AnthropicStreamState, AnthropicToOpenAiStreamState } from "../../../core/adapters/anthropic/types.js";
import type { IProvider } from "../../../providers/core/types.js";
import { logger } from "../../../shared/logger.js";
import {
  extractTokensFromChunk,
  recordStreamToolCall,
  type StreamTrackingState,
} from "./streamState.js";

export function ensureStreamToolCallIds(chunk: any, tracker: StreamToolCallTracker): boolean {
  if (!chunk?.choices?.length) return false;
  let changed = false;
  for (const choice of chunk.choices) {
    const calls = choice?.delta?.tool_calls;
    if (!Array.isArray(calls) || calls.length === 0) continue;
    if (normalizeStreamToolCallIndices(calls, tracker)) {
      changed = true;
    }
  }
  return changed;
}

function isRoleOnlyOrEmptyDelta(chunk: any): boolean {
  if (!chunk || typeof chunk !== "object" || chunk.usage) return false;
  if (!Array.isArray(chunk.choices) || chunk.choices.length === 0) return false;
  for (const choice of chunk.choices) {
    if (!choice || typeof choice !== "object") continue;
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) return false;
    const delta = choice.delta;
    if (!delta || typeof delta !== "object") continue;
    for (const [k, v] of Object.entries(delta)) {
      if (k === "role") continue;
      if (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "") {
        return false;
      }
    }
  }
  return true;
}

export interface StreamEmitterState {
  clientFormat: "openai" | "anthropic" | "responses";
  targetFormat: string;
  targetModel: string;
  requestId: string;
  reqTag?: string;
  provider: IProvider;
  tracking: StreamTrackingState;
  openAiToAnthropicState: AnthropicStreamState;
  claudeToOpenAiState: AnthropicToOpenAiStreamState;
  responsesState: ResponsesStreamState | null;
  toolCallTracker: StreamToolCallTracker;
  currentEventName: string;
  doneSent: boolean;
  hasCommittedClientOutput: boolean;
  pendingPreCommitChunks: Array<{ chunk: any; rawLine: string | null; chunkModified: boolean }>;
  safeWrite: (data: string) => boolean;
}

export function flushPendingPreCommitChunks(emitter: StreamEmitterState): void {
  if (emitter.pendingPreCommitChunks.length === 0) return;
  const queued = emitter.pendingPreCommitChunks.splice(0);
  for (const item of queued) {
    if (emitter.clientFormat === "responses" && emitter.responsesState && emitter.targetFormat !== "claude") {
      const responsesEvents = openAiChunkToResponsesEvents(item.chunk, emitter.responsesState);
      for (const ev of responsesEvents) {
        emitter.hasCommittedClientOutput = true;
        emitter.safeWrite(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
      }
      continue;
    }
    emitter.hasCommittedClientOutput = true;
    if (item.rawLine && !emitter.provider.transformResponseChunk && !item.chunkModified) {
      emitter.safeWrite(item.rawLine + "\n\n");
    } else {
      emitter.safeWrite(`data: ${JSON.stringify(item.chunk)}\n\n`);
    }
  }
}

export function emitAnthropicMessageStartIfNeeded(emitter: StreamEmitterState): void {
  if (
    emitter.clientFormat === "anthropic" &&
    emitter.targetFormat === "openai" &&
    !emitter.openAiToAnthropicState.messageStartSent
  ) {
    emitter.safeWrite(
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: `msg_${emitter.requestId}`,
          type: "message",
          role: "assistant",
          model: emitter.targetModel,
          content: [],
        },
      })}\n\n`
    );
    emitter.openAiToAnthropicState.messageStartSent = true;
  }
}

export function emitStreamChunkToClient(
  emitter: StreamEmitterState,
  emittedChunk: any,
  rawLineForPassthrough: string | null,
  wasChunkModified: boolean
): void {
  let chunkModified = wasChunkModified;
  if (ensureStreamToolCallIds(emittedChunk, emitter.toolCallTracker)) {
    chunkModified = true;
  }

  extractTokensFromChunk(emittedChunk, emitter.tracking);

  recordStreamToolCall(emittedChunk, emitter.tracking, (toolName) => {
    logger.line(emitter.reqTag || "STREAM", "🛠️", `Tool invoked: ${toolName}`);
  });

  if (emitter.clientFormat === "responses" && emitter.responsesState) {
    if (emitter.targetFormat === "claude") {
      const eventPayload = {
        type: emitter.currentEventName || emittedChunk.type,
        ...emittedChunk,
      };
      emitter.currentEventName = "";
      const openAiChunks = AnthropicAdapter.anthropicChunkToOpenAiEvent(
        eventPayload,
        emitter.requestId,
        emitter.claudeToOpenAiState
      );
      for (const ch of openAiChunks) {
        const trimmed = ch.trim();
        if (trimmed.startsWith("data:") && !trimmed.includes("[DONE]")) {
          try {
            const parsedOpenAiChunk = JSON.parse(trimmed.slice(5).trim());
            const responsesEvents = openAiChunkToResponsesEvents(
              parsedOpenAiChunk,
              emitter.responsesState
            );
            for (const ev of responsesEvents) {
              emitter.hasCommittedClientOutput = true;
              emitter.safeWrite(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
            }
          } catch {}
        }
      }
    } else {
      if (!emitter.hasCommittedClientOutput && isRoleOnlyOrEmptyDelta(emittedChunk)) {
        emitter.currentEventName = "";
        emitter.pendingPreCommitChunks.push({
          chunk: emittedChunk,
          rawLine: rawLineForPassthrough,
          chunkModified,
        });
        return;
      }
      flushPendingPreCommitChunks(emitter);
      emitter.currentEventName = "";
      const responsesEvents = openAiChunkToResponsesEvents(emittedChunk, emitter.responsesState);
      for (const ev of responsesEvents) {
        emitter.hasCommittedClientOutput = true;
        emitter.safeWrite(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
      }
    }
    return;
  }

  if (emitter.clientFormat === "anthropic" && emitter.targetFormat === "openai") {
    emitter.currentEventName = "";
    const anthropicEvents = AnthropicAdapter.openAiChunkToAnthropicEvent(
      emittedChunk,
      emitter.requestId,
      emitter.openAiToAnthropicState
    );
    if (anthropicEvents.length > 0) {
      emitAnthropicMessageStartIfNeeded(emitter);
      for (const ev of anthropicEvents) {
        emitter.hasCommittedClientOutput = true;
        emitter.safeWrite(ev);
      }
    }
    return;
  }

  if (emitter.clientFormat === "openai" && emitter.targetFormat === "claude") {
    const eventPayload = {
      type: emitter.currentEventName || emittedChunk.type,
      ...emittedChunk,
    };
    emitter.currentEventName = "";
    const openAiChunks = AnthropicAdapter.anthropicChunkToOpenAiEvent(
      eventPayload,
      emitter.requestId,
      emitter.claudeToOpenAiState
    );
    for (const ch of openAiChunks) {
      if (ch.includes("[DONE]")) {
        emitter.doneSent = true;
      }
      emitter.hasCommittedClientOutput = true;
      emitter.safeWrite(ch);
    }
    return;
  }

  if (
    !emitter.hasCommittedClientOutput &&
    emitter.clientFormat === "openai" &&
    isRoleOnlyOrEmptyDelta(emittedChunk)
  ) {
    emitter.currentEventName = "";
    emitter.pendingPreCommitChunks.push({
      chunk: emittedChunk,
      rawLine: rawLineForPassthrough,
      chunkModified,
    });
    return;
  }

  flushPendingPreCommitChunks(emitter);

  if (emitter.currentEventName && emitter.clientFormat === "anthropic") {
    emitter.hasCommittedClientOutput = true;
    emitter.safeWrite(`event: ${emitter.currentEventName}\n`);
  }
  emitter.currentEventName = "";
  emitter.hasCommittedClientOutput = true;
  if (rawLineForPassthrough && !emitter.provider.transformResponseChunk && !chunkModified) {
    emitter.safeWrite(rawLineForPassthrough + "\n\n");
  } else {
    emitter.safeWrite(`data: ${JSON.stringify(emittedChunk)}\n\n`);
  }
}
