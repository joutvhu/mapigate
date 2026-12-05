import type { Response } from "express";
import { AnthropicAdapter } from "../../../core/adapters/anthropicAdapter.js";
import {
  createResponsesStreamState,
  finalizeResponsesStream,
} from "../../../core/adapters/responsesAdapter.js";
import {
  toolSchemaMap,
  createStreamToolCallTracker,
} from "../../../core/adapters/helpers/index.js";
import { logger, LogSymbol } from "../../../shared/logger.js";
import type { ProviderRequestContext, IProvider, StreamExecutionResult } from "../../../providers/core/types.js";
import { createStreamTrackingState } from "./streamState.js";
import { OrderedToolCallBuffer, MAX_TOOL_BUFFER_BYTES } from "./orderedToolCallBuffer.js";
import {
  emitAnthropicMessageStartIfNeeded,
  emitStreamChunkToClient,
  ensureStreamToolCallIds,
  flushPendingPreCommitChunks,
  type StreamEmitterState,
} from "./streamChunkEmitter.js";
import { reasoningCache } from "../../../core/caching/reasoningCache.js";
import { getRegistryProvider } from "../../../providers/core/metadataRegistry.js";

export async function pipeSseStream(
  upstreamRes: globalThis.Response,
  clientRes: Response,
  context: ProviderRequestContext,
  provider: IProvider
): Promise<StreamExecutionResult> {
  const { reqTag, startTime, requestId, clientFormat, targetFormat, targetModel, rtkStats } = context;
  const reader = upstreamRes.body?.getReader();
  if (!reader) {
    throw new Error("Upstream response body is not readable");
  }

  const state = createStreamTrackingState(rtkStats.compressedTokens || 0);
  const requestTools =
    Array.isArray(context.req?.body?.tools) && context.req.body.tools.length > 0
      ? context.req.body.tools
      : context.body?.tools;
  const toolSchemas = toolSchemaMap(requestTools);
  const toolNameSet = new Set(toolSchemas.keys());

  const regMeta = provider?.id ? getRegistryProvider(provider.id) : undefined;
  const shouldRescue = Boolean(
    (context.provider as any)?.rescueInlineTools ?? regMeta?.rescueInlineTools
  );
  const rescueToolNames = shouldRescue ? toolNameSet : undefined;
  const requestSafeguards = context.req?.body?.safeguards || context.body?.safeguards;

  const decoder = new TextDecoder();
  let buffer = "";
  let clientDisconnected = false;

  const onClose = () => {
    clientDisconnected = true;
    reader.cancel().catch(() => {});
    context.abortController?.abort();
  };

  if (typeof clientRes?.once === "function") {
    clientRes.once("close", onClose);
  }

  const ensureHeaders = () => {
    if (!clientRes.headersSent && !clientRes.writableEnded && !clientRes.destroyed) {
      clientRes.setHeader("Content-Type", "text/event-stream");
      clientRes.setHeader("Cache-Control", "no-cache");
      clientRes.setHeader("Connection", "keep-alive");
      clientRes.setHeader("X-Accel-Buffering", "no");
      clientRes.flushHeaders?.();
    }
  };

  const safeWrite = (data: string): boolean => {
    if (clientDisconnected || clientRes?.writableEnded || clientRes?.destroyed) return false;
    try {
      ensureHeaders();
      return clientRes.write(data);
    } catch {
      return false;
    }
  };

  const emitter: StreamEmitterState = {
    clientFormat,
    targetFormat,
    targetModel,
    requestId,
    reqTag,
    provider,
    tracking: state,
    openAiToAnthropicState: AnthropicAdapter.createStreamState(
      requestId,
      requestTools,
      requestSafeguards
    ),
    claudeToOpenAiState: AnthropicAdapter.createAnthropicToOpenAiState(rescueToolNames),
    responsesState:
      clientFormat === "responses" ? createResponsesStreamState(requestId, rescueToolNames) : null,
    toolCallTracker: createStreamToolCallTracker(),
    currentEventName: "",
    doneSent: false,
    hasCommittedClientOutput: false,
    pendingPreCommitChunks: [],
    safeWrite,
  };

  const orderedToolBuffer =
    targetFormat !== "claude"
      ? new OrderedToolCallBuffer(
          toolSchemas,
          MAX_TOOL_BUFFER_BYTES,
          provider.transformResponseChunk
            ? (sealedChunk) => provider.transformResponseChunk!(sealedChunk, context)
            : undefined
        )
      : null;

  try {
    let firstRead: Awaited<ReturnType<typeof reader.read>>;
    try {
      firstRead = await reader.read();
    } catch (readErr) {
      reader.cancel().catch(() => {});
      throw readErr;
    }

    if (firstRead.done && !firstRead.value) {
      reader.cancel().catch(() => {});
      throw new Error("Upstream stream ended immediately without sending any data");
    }

    if (firstRead.value) {
      buffer = decoder.decode(firstRead.value, { stream: true });
    }

    let isFirstIteration = true;

    while (true) {
      if (clientDisconnected || clientRes?.writableEnded || clientRes?.destroyed) break;

      if (!isFirstIteration) {
        const { done, value } = await reader.read();
        if (done || clientDisconnected) break;
        if (value) {
          buffer += decoder.decode(value, { stream: true });
        }
      } else {
        isFirstIteration = false;
      }

      if (!state.ttftMs) {
        state.ttftMs = Date.now() - startTime;
        logger.line(reqTag || "STREAM", LogSymbol.STREAM, `TTFT ${state.ttftMs}ms · streaming chunks...`);
      }

      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const rawLine of lines) {
        if (clientDisconnected || clientRes?.writableEnded || clientRes?.destroyed) break;
        const line = rawLine.trim();
        if (!line) continue;

        if (line.startsWith("event:")) {
          emitter.currentEventName = line.slice(6).trim();
          continue;
        }

        if (!line.startsWith("data:")) continue;
        const dataStr = line.slice(5).trim();

        if (dataStr === "[DONE]") {
          emitter.currentEventName = "";
          if (orderedToolBuffer) {
            for (const flushed of orderedToolBuffer.flushOnEnd()) {
              emitStreamChunkToClient(emitter, flushed, null, true);
            }
          }
          flushPendingPreCommitChunks(emitter);
          if (clientFormat === "openai") {
            emitter.doneSent = true;
            safeWrite("data: [DONE]\n\n");
          }
          continue;
        }

        let jsonChunk: any;
        try {
          jsonChunk = JSON.parse(dataStr);
        } catch {
          emitter.currentEventName = "";
          if (emitter.hasCommittedClientOutput || !orderedToolBuffer) {
            safeWrite(rawLine + "\n\n");
          }
          continue;
        }

        if (!clientRes?.headersSent && !emitter.hasCommittedClientOutput && jsonChunk && jsonChunk.error) {
          const msg = jsonChunk.error.message || "Upstream stream error in initial chunk";
          const isRateLimit =
            jsonChunk.error.code === "rate_limit_exceeded" ||
            jsonChunk.error.type?.includes("rate_limit") ||
            msg.toLowerCase().includes("rate limit") ||
            msg.toLowerCase().includes("quota");
          const errObj: any = new Error(msg);
          errObj.status = isRateLimit ? 429 : 502;
          errObj.isRateLimit = isRateLimit;
          reader.cancel().catch(() => {});
          throw errObj;
        }

        let chunkModified = false;
        if (provider.transformResponseChunk) {
          jsonChunk = provider.transformResponseChunk(jsonChunk, context);
          chunkModified = true;
        }

        if (orderedToolBuffer) {
          if (ensureStreamToolCallIds(jsonChunk, emitter.toolCallTracker)) {
            chunkModified = true;
          }
          const readyChunks = orderedToolBuffer.feed(jsonChunk);
          for (const readyChunk of readyChunks) {
            const isOriginal = readyChunk === jsonChunk;
            emitStreamChunkToClient(
              emitter,
              readyChunk,
              isOriginal ? rawLine : null,
              chunkModified || !isOriginal
            );
          }
        } else {
          emitStreamChunkToClient(emitter, jsonChunk, rawLine, chunkModified);
        }
      }
    }

    if (!clientDisconnected && !clientRes?.writableEnded && !clientRes?.destroyed) {
      if (orderedToolBuffer && orderedToolBuffer.hasPending) {
        for (const flushed of orderedToolBuffer.flushOnEnd()) {
          emitStreamChunkToClient(emitter, flushed, null, true);
        }
      }
      flushPendingPreCommitChunks(emitter);
      if (clientFormat === "responses" && emitter.responsesState) {
        for (const ev of finalizeResponsesStream(emitter.responsesState)) {
          safeWrite(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
        }
        safeWrite("data: [DONE]\n\n");
      } else if (clientFormat === "anthropic" && targetFormat === "openai") {
        emitAnthropicMessageStartIfNeeded(emitter);
        for (const ev of AnthropicAdapter.finalizeStream(emitter.openAiToAnthropicState)) {
          safeWrite(ev);
        }
      } else if (clientFormat === "openai" && !emitter.doneSent) {
        emitter.doneSent = true;
        safeWrite("data: [DONE]\n\n");
      }
      try {
        clientRes.end();
      } catch {}
    }
  } catch (err) {
    orderedToolBuffer?.discardPending();
    throw err;
  } finally {
    if (typeof clientRes?.removeListener === "function") {
      clientRes.removeListener("close", onClose);
    }
  }

  if (logger.isDebugEnabled()) {
    logger.debug(
      "STREAM",
      `[${reqTag || "STREAM"}] Completed in ${Date.now() - startTime}ms (TTFT: ${state.ttftMs || 0}ms, tools: ${state.tools.length})`
    );
  }

  if (state.capturedToolCallIds.length > 0 && state.capturedReasoningText) {
    reasoningCache.saveMultiple(
      state.capturedToolCallIds,
      provider.id,
      targetModel,
      state.capturedReasoningText
    );
  }

  if (state.completionTokens === 0 && state.capturedResponseText.length > 0) {
    state.completionTokens = Math.max(1, Math.round(state.capturedResponseText.length / 4));
  }

  return {
    inputTokens: state.promptTokens,
    outputTokens: state.completionTokens,
    cachedTokens: state.cachedTokens,
    cacheCreationTokens: state.cacheCreationTokens,
    reasoningTokens: state.reasoningTokens,
    tools: state.tools,
    ttftMs: state.ttftMs || (Date.now() - startTime),
    totalDurationMs: Date.now() - startTime,
  };
}
