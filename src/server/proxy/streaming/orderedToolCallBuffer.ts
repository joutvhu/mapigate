/**
 * Ordered Tool Call Buffer
 *
 * Streams text and reasoning chunks immediately (zero TTFT impact) while
 * buffering `delta.tool_calls` fragments until each tool call completes.
 * Once sealed:
 * 1. Runs schema-aware `repairToolCalls` on the full assembled JSON arguments.
 * 2. Preserves source chunk ordering across interleaved content and tool calls.
 * 3. Discards incomplete tool calls on stream error/truncation so clients never
 *    receive half-written, unparseable JSON arguments.
 * 4. Enforces a 16 MiB pending retention cap to bound memory usage.
 */

import { OpenAiAdapter } from "../../../core/adapters/openAiAdapter.js";
import type { JsonSchemaish } from "../../../core/adapters/helpers/toolArgsRepair.js";

export const MAX_TOOL_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MiB

interface PendingCall {
  slotKey: string;
  choiceIndex: number;
  tcIndex: number;
  id: string;
  name: string;
  type: string;
  args: string;
  extraFields: Record<string, unknown>;
  metaId?: string;
  metaModel?: string;
  metaCreated?: number;
  metaFingerprint?: string;
}

interface QueueSlot {
  ready: boolean;
  discarded?: boolean;
  slotKey?: string;
  chunk?: any;
  bytes: number;
}

function isValidJsonObjectOrEmpty(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

export class OrderedToolCallBuffer {
  private readonly toolSchemas?: Map<string, JsonSchemaish>;
  private readonly maxBytes: number;
  private readonly onBeforeRepair?: (chunk: any) => any;
  private readonly queue: QueueSlot[] = [];
  private readonly pending = new Map<string, PendingCall>();
  private readonly slots = new Map<string, QueueSlot>();
  private readonly activeSlotAlias = new Map<string, string>();
  private maxSeenTcIndex = -1;
  private bufferedBytes = 0;

  constructor(
    toolSchemas?: Map<string, JsonSchemaish>,
    maxBytes = MAX_TOOL_BUFFER_BYTES,
    onBeforeRepair?: (chunk: any) => any
  ) {
    this.toolSchemas = toolSchemas;
    this.maxBytes = maxBytes;
    this.onBeforeRepair = onBeforeRepair;
  }

  public get hasPending(): boolean {
    return this.pending.size > 0;
  }

  private addBytes(delta: number): void {
    if (this.bufferedBytes + delta > this.maxBytes) {
      throw new Error("Buffered tool call response exceeded pending output limit");
    }
    this.bufferedBytes += delta;
  }

  /**
   * Ingest one OpenAI-format SSE chunk and return any chunks ready to emit
   * in source order.
   */
  public feed(chunk: any): any[] {
    if (!chunk || typeof chunk !== "object" || !Array.isArray(chunk.choices) || chunk.choices.length === 0) {
      return this.enqueueReadyAndDrain(chunk);
    }

    const choice = chunk.choices[0];
    const delta = choice?.delta;
    const finishReason = choice?.finish_reason;
    const rawToolCalls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : null;

    if (!rawToolCalls || rawToolCalls.length === 0) {
      if (finishReason === "length" || finishReason === "content_filter") {
        this.discardPending();
      } else if (finishReason && this.pending.size > 0) {
        this.sealAll(false);
      } else if (
        this.pending.size > 0 &&
        delta &&
        (typeof delta.content === "string" && delta.content.length > 0 ||
          typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0 ||
          typeof delta.reasoning === "string" && delta.reasoning.length > 0)
      ) {
        // Text/reasoning resumed after tool calls; seal completed pending calls.
        this.sealAll(true);
      }
      return this.enqueueReadyAndDrain(chunk);
    }

    // If the same chunk carries non-tool content (text/reasoning), emit that part first
    const nonToolDelta: Record<string, unknown> = {};
    let hasNonToolContent = false;
    for (const [k, v] of Object.entries(delta)) {
      if (k === "tool_calls") continue;
      nonToolDelta[k] = v;
      if (k !== "role" && v !== undefined && v !== null && v !== "") {
        hasNonToolContent = true;
      }
    }
    if (hasNonToolContent) {
      this.enqueueReady({
        ...chunk,
        choices: [{ ...choice, delta: nonToolDelta, finish_reason: null }],
      });
    }

    // Buffer each tool call fragment
    for (const tc of rawToolCalls) {
      if (!tc || typeof tc !== "object") continue;
      const choiceIndex = choice.index ?? 0;
      const rawTcIndex = tc.index ?? 0;
      this.maxSeenTcIndex = Math.max(this.maxSeenTcIndex, rawTcIndex);
      const baseKey = `${choiceIndex}:${rawTcIndex}`;
      let slotKey = this.activeSlotAlias.get(baseKey) ?? baseKey;
      let tcIndex = rawTcIndex;

      let call = this.pending.get(slotKey);
      if (call) {
        const incomingId = typeof tc.id === "string" && tc.id ? tc.id : undefined;
        const incomingName =
          typeof tc.function?.name === "string" && tc.function.name ? tc.function.name : undefined;
        if (
          (incomingId && call.id && incomingId !== call.id) ||
          (incomingName && call.name && incomingName !== call.name)
        ) {
          tcIndex = ++this.maxSeenTcIndex;
          slotKey = `${choiceIndex}:${tcIndex}`;
          this.activeSlotAlias.set(baseKey, slotKey);
          call = undefined;
        } else {
          tcIndex = call.tcIndex;
        }
      }

      if (!call) {
        call = {
          slotKey,
          choiceIndex,
          tcIndex,
          id: typeof tc.id === "string" ? tc.id : "",
          name: typeof tc.function?.name === "string" ? tc.function.name : "",
          type: typeof tc.type === "string" ? tc.type : "function",
          args: "",
          extraFields: {},
          metaId: typeof chunk.id === "string" ? chunk.id : undefined,
          metaModel: typeof chunk.model === "string" ? chunk.model : undefined,
          metaCreated: typeof chunk.created === "number" ? chunk.created : undefined,
          metaFingerprint: typeof chunk.system_fingerprint === "string" ? chunk.system_fingerprint : undefined,
        };
        const slot: QueueSlot = { ready: false, slotKey, bytes: 0 };
        this.pending.set(slotKey, call);
        this.slots.set(slotKey, slot);
        this.queue.push(slot);
      }

      if (typeof tc.id === "string" && tc.id && !call.id) {
        call.id = tc.id;
      }
      if (typeof tc.function?.name === "string" && tc.function.name && !call.name) {
        call.name = tc.function.name;
      }
      if (typeof tc.type === "string" && tc.type) {
        call.type = tc.type;
      }
      for (const [k, v] of Object.entries(tc)) {
        if (k !== "index" && k !== "id" && k !== "type" && k !== "function") {
          call.extraFields[k] = v;
        }
      }

      const argPiece = typeof tc.function?.arguments === "string" ? tc.function.arguments : "";
      if (argPiece) {
        const pieceBytes = Buffer.byteLength(argPiece, "utf8");
        this.addBytes(pieceBytes);
        const slot = this.slots.get(slotKey);
        if (slot) slot.bytes += pieceBytes;
        call.args += argPiece;
      }
    }

    if (finishReason === "length" || finishReason === "content_filter") {
      this.discardPending();
      this.enqueueReady({
        ...chunk,
        choices: [{ ...choice, delta: {}, finish_reason: finishReason }],
      });
    } else if (finishReason) {
      this.sealAll(false);
      this.enqueueReady({
        ...chunk,
        choices: [{ ...choice, delta: {}, finish_reason: finishReason }],
      });
    }

    return this.drain();
  }

  /**
   * Flush at normal stream completion (EOF / [DONE]).
   * Seals any pending calls whose accumulated arguments are complete valid JSON
   * (or empty), and discards truncated/broken calls.
   */
  public flushOnEnd(): any[] {
    if (this.pending.size > 0) {
      this.sealAll(true);
    }
    return this.drain();
  }

  /**
   * Discard all unresolved tool calls (e.g. on mid-stream error or abort).
   */
  public discardPending(): void {
    for (const [slotKey] of this.pending) {
      const slot = this.slots.get(slotKey);
      if (slot) {
        slot.ready = true;
        slot.discarded = true;
      }
      this.slots.delete(slotKey);
    }
    this.pending.clear();
    this.activeSlotAlias.clear();
    this.maxSeenTcIndex = -1;
  }

  private sealAll(requireValidJson: boolean): void {
    for (const [slotKey, call] of this.pending) {
      const slot = this.slots.get(slotKey);
      this.slots.delete(slotKey);
      if (!slot) continue;

      if (!call.name || (requireValidJson && !isValidJsonObjectOrEmpty(call.args))) {
        slot.ready = true;
        slot.discarded = true;
        continue;
      }

      const assembledCall: Record<string, unknown> = {
        ...call.extraFields,
        index: call.tcIndex,
        id: call.id || `call_${Date.now()}_${call.tcIndex}`,
        type: call.type || "function",
        function: {
          name: call.name,
          arguments: call.args || "{}",
        },
      };

      let sealedChunk: any = {
        id: call.metaId || `chatcmpl_${Date.now()}`,
        object: "chat.completion.chunk",
        ...(call.metaCreated !== undefined ? { created: call.metaCreated } : {}),
        ...(call.metaModel !== undefined ? { model: call.metaModel } : {}),
        ...(call.metaFingerprint !== undefined ? { system_fingerprint: call.metaFingerprint } : {}),
        choices: [
          {
            index: call.choiceIndex,
            delta: {
              tool_calls: [assembledCall],
            },
            finish_reason: null,
          },
        ],
      };

      if (this.onBeforeRepair) {
        sealedChunk = this.onBeforeRepair(sealedChunk);
      }
      const sealedCalls = sealedChunk?.choices?.[0]?.delta?.tool_calls;
      if (Array.isArray(sealedCalls)) {
        OpenAiAdapter.repairToolCalls(sealedCalls, this.toolSchemas);
      }

      slot.chunk = sealedChunk;
      slot.ready = true;
    }
    this.pending.clear();
    this.activeSlotAlias.clear();
    this.maxSeenTcIndex = -1;
  }

  private enqueueReady(chunk: any): void {
    const size = Buffer.byteLength(JSON.stringify(chunk), "utf8");
    this.addBytes(size);
    this.queue.push({ ready: true, chunk, bytes: size });
  }

  private enqueueReadyAndDrain(chunk: any): any[] {
    this.enqueueReady(chunk);
    return this.drain();
  }

  private drain(): any[] {
    const out: any[] = [];
    while (this.queue.length > 0 && this.queue[0].ready) {
      const slot = this.queue.shift()!;
      this.bufferedBytes = Math.max(0, this.bufferedBytes - slot.bytes);
      if (!slot.discarded && slot.chunk !== undefined) {
        out.push(slot.chunk);
      }
    }
    return out;
  }
}
