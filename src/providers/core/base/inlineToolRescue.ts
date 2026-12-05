import type { ProviderRequestContext } from "../types.js";
import { createStreamToolCallRescuer } from "../../../core/adapters/helpers/toolCallRescue.js";
import { extractToolNames } from "../../../core/adapters/helpers/toolArgsRepair.js";

function getRequestToolNames(context: ProviderRequestContext): Set<string> | undefined {
  const tools = context.req?.body?.tools || context.body?.tools;
  if (!Array.isArray(tools)) return undefined;
  const names = extractToolNames(tools);
  return names.size > 0 ? names : undefined;
}

/**
 * Shared streaming inline tool-call rescue helper for providers (MiMo, Xiaomi TokenPlan)
 * that may emit `<tool_call>` / `<function=...>` blocks in `delta.content`.
 * Maintains a monotonically increasing tool-call index on `context` across chunks so
 * sequential rescued calls never collide in `OrderedToolCallBuffer`.
 */
export function rescueInlineToolsInChunk(
  chunk: any,
  context: ProviderRequestContext,
  idPrefix = "call_mimo"
): any {
  if (!chunk?.choices?.length) return chunk;
  const choice = chunk.choices[0];
  const delta = choice?.delta;

  const ctx = context as any;
  if (!ctx._toolRescuer) {
    ctx._toolRescuer = createStreamToolCallRescuer(getRequestToolNames(context));
    ctx._rescuedToolCallIndex = 0;
  }

  const nextToolCalls = (calls: Array<{ name: string; arguments: string }>) =>
    calls.map((c) => {
      const idx = ctx._rescuedToolCallIndex++;
      return {
        index: idx,
        id: `${idPrefix}_${Date.now()}_${idx}`,
        type: "function",
        function: {
          name: c.name,
          arguments: c.arguments,
        },
      };
    });

  if (choice.finish_reason) {
    const { calls, cleanText } = ctx._toolRescuer.flush();
    if (calls.length > 0) {
      if (!choice.delta) choice.delta = {};
      choice.delta.tool_calls = nextToolCalls(calls);
      choice.finish_reason = "tool_calls";
    }
    if (cleanText && choice.delta) {
      choice.delta.content = (choice.delta.content || "") + cleanText;
    }
    return chunk;
  }

  if (!delta?.content || typeof delta.content !== "string") return chunk;

  const { calls, cleanText } = ctx._toolRescuer.feed(delta.content);
  if (calls.length > 0) {
    delta.tool_calls = nextToolCalls(calls);
    delta.content = cleanText || null;
    if (choice.finish_reason === "stop") {
      choice.finish_reason = "tool_calls";
    }
    return chunk;
  }

  delta.content = cleanText;
  return chunk;
}

export function rescueInlineToolsInBody(
  body: any,
  context: ProviderRequestContext,
  idPrefix = "call_mimo"
): any {
  if (!body || typeof body !== "object") return body;
  const choice = body.choices?.[0];
  const msg = choice?.message;
  if (msg?.content && typeof msg.content === "string") {
    const rescuer = createStreamToolCallRescuer(getRequestToolNames(context));
    const r1 = rescuer.feed(msg.content);
    const r2 = rescuer.flush();
    const allCalls = [...r1.calls, ...r2.calls];
    if (allCalls.length > 0) {
      msg.tool_calls = allCalls.map((c, idx) => ({
        id: `${idPrefix}_${Date.now()}_${idx}`,
        type: "function",
        function: {
          name: c.name,
          arguments: c.arguments,
        },
      }));
      const combinedClean = [r1.cleanText, r2.cleanText].filter(Boolean).join("");
      msg.content = combinedClean.trim() || null;
      if (choice.finish_reason === "stop" || !choice.finish_reason) {
        choice.finish_reason = "tool_calls";
      }
    }
  }
  return body;
}
