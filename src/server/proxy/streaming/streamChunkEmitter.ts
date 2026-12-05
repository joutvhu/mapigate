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

function ensureStreamToolCallIds(chunk: any, tracker: StreamToolCallTracker): boolean {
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
  safeWrite: (data: string) => boolean;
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
