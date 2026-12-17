import type { ProviderRequestContext, ModelCallResult } from "../../core/types.js";
import { AnthropicAdapter } from "../../../core/adapters/anthropicAdapter.js";
import { ResponseLogger } from "../../../server/proxy/responseLogger.js";
import { logger, LogSymbol, formatDoneLine } from "../../../shared/logger.js";
import { mapKiroCreateResponseError } from "./createResponseConverter.js";
import { emptyKiroUsage, readKiroResponseUsage, resolveKiroContextWindow } from "./usage.js";

export interface StreamKiroCreateResponseParams {
  upstreamRes: globalThis.Response;
  res: any;
  context: ProviderRequestContext;
  rawModel: string;
  targetModel: string;
  responseId: string;
  created: number;
  /** Upstream request URL, outgoing headers, and payload for the payload-trace provider request snapshot. */
  providerRequest: { url: string; headers: Record<string, string>; body: any };
}

export async function streamKiroCreateResponse(
  params: StreamKiroCreateResponseParams
): Promise<ModelCallResult> {
  const { upstreamRes, res, context, rawModel, targetModel, responseId, created, providerRequest } = params;
  const { req, clientFormat, startTime, requestId, reqTag = "KIRO" } = context;

  const reader = upstreamRes.body?.getReader();
  if (!reader) {
    return { ok: false, status: 502, error: "Empty stream body from Kiro /v1/responses" };
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";
  let fullReasoning = "";
  const usage = emptyKiroUsage(context.rtkStats?.compressedTokens || 0);
  const contextWindow = resolveKiroContextWindow(targetModel);
  let sawToolUse = false;
  let sawRefusalDelta = false;
  let hasOutputContent = false;
  let headersCommitted = false;
  let terminalFinishReason: string | undefined;
  let toolIdxCounter = 0;
  let activeToolIdx = 0;
  let clientDisconnected = false;
  let lastEventType: string | undefined;
  let sawTerminalEvent = false;
  let terminalUsageRaw: any;
  const pendingRawChunks: string[] = [];
  const itemIdToToolIdx = new Map<string, number>();
  const itemsWithArgsDelta = new Set<string>();

  const onClose = () => {
    clientDisconnected = true;
    reader.cancel().catch(() => {});
  };
  if (typeof res?.once === "function") {
    res.once("close", onClose);
  }

  const detachClose = () => {
    if (typeof res?.off === "function") {
      res.off("close", onClose);
    } else if (typeof res?.removeListener === "function") {
      res.removeListener("close", onClose);
    }
  };

  const commitHeaders = () => {
    if (headersCommitted || clientDisconnected || res?.writableEnded || res?.destroyed) return;
    if (!res.headersSent) {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();
    }
    headersCommitted = true;
    if (clientFormat === "responses" && pendingRawChunks.length > 0) {
      for (const chunk of pendingRawChunks) {
        if (!clientDisconnected && !res?.writableEnded && !res?.destroyed) {
          res.write(chunk);
        }
      }
      pendingRawChunks.length = 0;
    }
  };

  const anthropicState =
    clientFormat === "anthropic" ? AnthropicAdapter.createStreamState(`msg_${requestId}`) : undefined;

  const writeOpenAiOrAnthropicChunk = (chunk: any) => {
    if (clientDisconnected || res?.writableEnded || res?.destroyed) return;
    commitHeaders();
    if (clientFormat === "anthropic" && anthropicState) {
      const events = AnthropicAdapter.openAiChunkToAnthropicEvent(chunk, `msg_${requestId}`, anthropicState);
      for (const ev of events) res.write(ev);
    } else {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
  };

  const processSseLine = (line: string): ModelCallResult | null => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return null;
    const jsonStr = trimmed.slice(5).trim();
    if (!jsonStr || jsonStr === "[DONE]") return null;

    let ev: any;
    try {
      ev = JSON.parse(jsonStr);
    } catch {
      return null;
    }

    const evType = ev?.type;
    if (typeof evType === "string") lastEventType = evType;
    if (evType === "kiro:keep_alive") return null;

    if (
      evType === "error" ||
      evType === "response.failed" ||
      (evType === "response.completed" && ev.response?.status === "failed")
    ) {
      const errObj = evType === "error" ? (ev.error || ev) : (ev.response?.error || ev.error || ev);
      const mapped = mapKiroCreateResponseError(errObj);
      reader.cancel().catch(() => {});
      if (headersCommitted && !clientDisconnected && !res?.writableEnded && !res?.destroyed) {
        res.end();
      }
      return { ok: false, status: mapped.status, error: mapped.message };
    }

    if (evType === "response.output_text.delta" && typeof ev.delta === "string") {
      fullText += ev.delta;
      if (ev.delta.length > 0) {
        hasOutputContent = true;
        commitHeaders();
        if (clientFormat !== "responses") {
          writeOpenAiOrAnthropicChunk({
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model: rawModel,
            choices: [{ index: 0, delta: { content: ev.delta }, finish_reason: null }],
          });
        }
      }
    } else if (
      (evType === "response.reasoning_text.delta" ||
        evType === "response.reasoning.delta" ||
        evType === "response.reasoning_summary_text.delta") &&
      typeof ev.delta === "string"
    ) {
      fullReasoning += ev.delta;
      if (ev.delta.length > 0) {
        hasOutputContent = true;
        commitHeaders();
        if (clientFormat !== "responses") {
          writeOpenAiOrAnthropicChunk({
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model: rawModel,
            choices: [{ index: 0, delta: { reasoning_content: ev.delta }, finish_reason: null }],
          });
        }
      }
    } else if (
      (evType === "response.refusal.delta" && typeof ev.delta === "string") ||
      (evType === "response.refusal.done" && typeof ev.refusal === "string" && !sawRefusalDelta)
    ) {
      const refusalText = evType === "response.refusal.delta" ? ev.delta : ev.refusal;
      if (evType === "response.refusal.delta") sawRefusalDelta = true;
      fullText += refusalText;
      if (refusalText.length > 0) {
        hasOutputContent = true;
        commitHeaders();
        if (clientFormat !== "responses") {
          writeOpenAiOrAnthropicChunk({
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model: rawModel,
            choices: [{ index: 0, delta: { content: refusalText }, finish_reason: null }],
          });
        }
      }
    } else if (evType === "response.output_item.added" && ev.item?.type === "function_call") {
      sawToolUse = true;
      hasOutputContent = true;
      commitHeaders();
      const idx = toolIdxCounter++;
      activeToolIdx = idx;
      const itemKey = ev.item.id || ev.item.call_id;
      if (itemKey) itemIdToToolIdx.set(itemKey, idx);
      const inlineArgs = typeof ev.item.arguments === "string" ? ev.item.arguments : "";
      if (inlineArgs && itemKey) itemsWithArgsDelta.add(itemKey);
      if (clientFormat !== "responses") {
        writeOpenAiOrAnthropicChunk({
          id: responseId,
          object: "chat.completion.chunk",
          created,
          model: rawModel,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: idx,
                    id: ev.item.call_id || ev.item.id || `call_${Date.now()}_${idx}`,
                    type: "function",
                    function: { name: ev.item.name || "", arguments: inlineArgs },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      }
    } else if (evType === "response.function_call_arguments.delta" && typeof ev.delta === "string") {
      sawToolUse = true;
      hasOutputContent = true;
      commitHeaders();
      if (ev.item_id) itemsWithArgsDelta.add(ev.item_id);
      const idx = (ev.item_id && itemIdToToolIdx.get(ev.item_id)) ?? activeToolIdx;
      if (clientFormat !== "responses") {
        writeOpenAiOrAnthropicChunk({
          id: responseId,
          object: "chat.completion.chunk",
          created,
          model: rawModel,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: idx, function: { arguments: ev.delta } }] },
              finish_reason: null,
            },
          ],
        });
      }
    } else if (evType === "response.function_call_arguments.done") {
      const itemKey = ev.item_id || ev.call_id;
      const doneArgs = typeof ev.arguments === "string" ? ev.arguments : "";
      if (doneArgs && (!itemKey || !itemsWithArgsDelta.has(itemKey))) {
        sawToolUse = true;
        hasOutputContent = true;
        commitHeaders();
        if (itemKey) itemsWithArgsDelta.add(itemKey);
        if (clientFormat !== "responses") {
          const idx = (itemKey && itemIdToToolIdx.get(itemKey)) ?? activeToolIdx;
          writeOpenAiOrAnthropicChunk({
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model: rawModel,
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: idx, function: { arguments: doneArgs } }] },
                finish_reason: null,
              },
            ],
          });
        }
      }
    } else if (evType === "response.output_item.done" && ev.item?.type === "reasoning") {
      if (!fullReasoning && typeof ev.item.encrypted_content === "string" && ev.item.encrypted_content.length > 0) {
        try {
          const envelope = JSON.parse(ev.item.encrypted_content);
          const envText = envelope?.reasoningText?.text;
          if (typeof envText === "string" && envText.length > 0) {
            fullReasoning += envText;
            hasOutputContent = true;
            commitHeaders();
            if (clientFormat !== "responses") {
              writeOpenAiOrAnthropicChunk({
                id: responseId,
                object: "chat.completion.chunk",
                created,
                model: rawModel,
                choices: [{ index: 0, delta: { reasoning_content: envText }, finish_reason: null }],
              });
            }
          }
        } catch {}
      }
    } else if (evType === "response.output_item.done" && ev.item?.type === "function_call") {
      const itemKey = ev.item.id || ev.item.call_id;
      const doneArgs =
        typeof ev.item.arguments === "string"
          ? ev.item.arguments
          : ev.item.arguments && typeof ev.item.arguments === "object"
          ? JSON.stringify(ev.item.arguments)
          : "";
      if (doneArgs && (!itemKey || !itemsWithArgsDelta.has(itemKey))) {
        sawToolUse = true;
        hasOutputContent = true;
        commitHeaders();
        if (itemKey) itemsWithArgsDelta.add(itemKey);
        if (clientFormat !== "responses") {
          const existingIdx = itemKey ? itemIdToToolIdx.get(itemKey) : undefined;
          if (existingIdx === undefined) {
            const idx = toolIdxCounter++;
            if (itemKey) itemIdToToolIdx.set(itemKey, idx);
            writeOpenAiOrAnthropicChunk({
              id: responseId,
              object: "chat.completion.chunk",
              created,
              model: rawModel,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: idx,
                        id: ev.item.call_id || ev.item.id || `call_${Date.now()}_${idx}`,
                        type: "function",
                        function: { name: ev.item.name || "", arguments: doneArgs },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            });
          } else {
            writeOpenAiOrAnthropicChunk({
              id: responseId,
              object: "chat.completion.chunk",
              created,
              model: rawModel,
              choices: [
                {
                  index: 0,
                  delta: { tool_calls: [{ index: existingIdx, function: { arguments: doneArgs } }] },
                  finish_reason: null,
                },
              ],
            });
          }
        }
      }
    } else if (evType === "response.completed" || evType === "response.incomplete") {
      sawTerminalEvent = true;
      terminalUsageRaw = ev.response?.usage;
      Object.assign(usage, readKiroResponseUsage(ev.response, usage.promptTokens, { contextWindow }));
      if (evType === "response.incomplete") {
        const reason = ev.response?.incomplete_details?.reason;
        terminalFinishReason = reason === "content_filter" ? "content_filter" : "length";
      }
    }

    return null;
  };

  try {
    while (true) {
      if (clientDisconnected) break;
      const { done, value } = await reader.read();
      if (done || clientDisconnected) break;
      if (!value) continue;

      const decoded = decoder.decode(value, { stream: true });
      if (clientFormat === "responses" && !clientDisconnected && !res?.writableEnded && !res?.destroyed) {
        if (headersCommitted) {
          res.write(decoded);
        } else {
          pendingRawChunks.push(decoded);
        }
      }

      buffer += decoded;
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const errResult = processSseLine(line);
        if (errResult) return errResult;
      }
    }

    if (buffer.trim()) {
      const errResult = processSseLine(buffer);
      if (errResult) return errResult;
    }

    if (!clientDisconnected && !hasOutputContent && !sawToolUse && usage.completionTokens === 0) {
      if (headersCommitted && !res?.writableEnded && !res?.destroyed) {
        res.end();
      }
      return {
        ok: false,
        status: 502,
        error: "Upstream Kiro /v1/responses stream returned empty content",
      };
    }

    if (!clientDisconnected && !res?.writableEnded && !res?.destroyed) {
      commitHeaders();
      if (clientFormat !== "responses") {
        writeOpenAiOrAnthropicChunk({
          id: responseId,
          object: "chat.completion.chunk",
          created,
          model: rawModel,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: terminalFinishReason || (sawToolUse ? "tool_calls" : "stop"),
            },
          ],
        });
        if (clientFormat === "anthropic" && anthropicState) {
          const finalEvents = AnthropicAdapter.finalizeStream(anthropicState);
          for (const ev of finalEvents) res.write(ev);
        } else {
          res.write("data: [DONE]\n\n");
        }
      }
      res.end();
    }
  } catch (streamErr: any) {
    if (!headersCommitted && !res.headersSent) {
      return { ok: false, status: 502, error: streamErr.message };
    }
    if (!res.writableEnded && !res.destroyed) res.end();
    return { ok: false, status: 502, error: streamErr.message };
  } finally {
    detachClose();
  }

  const durationMs = Date.now() - startTime;
  if (!usage.completionTokens) {
    usage.completionTokens = Math.ceil((fullText.length + fullReasoning.length) / 4);
  }
  const { promptTokens, completionTokens, cachedTokens, cacheCreationTokens, reasoningTokens } = usage;

  // Assemble the final OpenAI-shaped assistant message that reflects what was streamed to the
  // client, mirroring the non-streaming sibling's clientResponse.body shape. Streamed tool-call
  // arguments are not retained for reassembly here, so tool usage is reflected via finish_reason.
  const buildStreamClientResponseBody = () => ({
    id: responseId,
    object: "chat.completion",
    created,
    model: rawModel,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: fullText || null,
          ...(fullReasoning ? { reasoning_content: fullReasoning } : {}),
        },
        finish_reason: terminalFinishReason || (sawToolUse ? "tool_calls" : "stop"),
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      ...(cachedTokens ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
      ...(reasoningTokens ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } } : {}),
    },
  });

  if (logger.isDebugEnabled()) {
    logger.debugLine(
      reqTag,
      LogSymbol.USAGE,
      `kiro stream trace · lastEvent=${lastEventType ?? "none"} · terminalEvent=${sawTerminalEvent} · ` +
        `terminalUsage=${terminalUsageRaw === undefined ? "none" : JSON.stringify(terminalUsageRaw)} · ` +
        `clientDisconnected=${clientDisconnected} · hasOutputContent=${hasOutputContent} · ` +
        `sawToolUse=${sawToolUse} · promptTokens=${usage.promptTokens}`
    );
  }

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
    requestHeaders: req?.headers as Record<string, string>,
    requestBody: req?.body,
    providerRequest,
    providerResponse: {
      status: upstreamRes.status,
      headers: Object.fromEntries(upstreamRes.headers.entries()),
    },
    clientResponse: {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: buildStreamClientResponseBody(),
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

  return { ok: true, status: 200, isStream: true, modelUsed: targetModel };
}
