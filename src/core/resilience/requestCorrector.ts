/**
 * Request Self-Healing & Output Cap Memory
 *
 * Recovers from recoverable upstream HTTP 400 / 422 rejections before failing
 * or poisoning account/provider resilience state:
 * 1. Repair rejected reasoning history IDs or invalid thinking signatures.
 * 2. Drop rejected reasoning controls (e.g. `reasoning_effort`, `thinking`).
 * 3. Parse & clamp `max_tokens` / `max_completion_tokens` / `max_output_tokens`
 *    caps and remember the learned cap per `${providerId}:${model}`.
 * 4. Strip `stream_options.include_usage` when rejected by older backends.
 */

import crypto from "node:crypto";

const OUTPUT_TOKEN_FIELDS = ["max_completion_tokens", "max_tokens", "max_output_tokens"] as const;
const CAP_VALUE = String.raw`[\x60'"]?(\d+)[\x60'"]?`;
const FIELD_PATTERN = String.raw`(?<!\w)[\x60'"]?(?:max_completion_tokens|max_tokens|max_output_tokens)[\x60'"]?(?!\w)`;

const FIELD_BOUND_CAP_PATTERNS: RegExp[] = [
  new RegExp(
    String.raw`range\s+of\s+${FIELD_PATTERN}\s+should\s+be\s+\[\s*1\s*,\s*${CAP_VALUE}\s*\]`,
    "i"
  ),
  new RegExp(
    String.raw`${FIELD_PATTERN}\s*(?::\s*)?(?:(?:(?:must|should)\s+be\s+)?(?:less|smaller)\s+than\s+or\s+equal\s+to|(?:(?:must|should)\s+be\s*)?<=|(?:(?:must|should)\s+be\s+)?at\s+most|(?:must|should)\s+not\s+exceed|maximum(?:\s+allowed)?(?:\s+value)?\s+(?:is|of))\s*${CAP_VALUE}`,
    "i"
  ),
  new RegExp(
    String.raw`maximum(?:\s+allowed)?(?:\s+value)?\s+for\s+${FIELD_PATTERN}\s+is\s+${CAP_VALUE}`,
    "i"
  ),
  new RegExp(
    String.raw`maximum(?:\s+allowed)?(?:\s+value)?\s+of\s+${CAP_VALUE}\s+for\s+${FIELD_PATTERN}`,
    "i"
  ),
];

function extractStructuredErrorTexts(errorText: string): string[] {
  const texts: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(errorText);
  } catch {
    return [errorText];
  }

  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (Array.isArray(cur)) {
      for (const item of cur) {
        if (typeof item === "string") texts.push(item);
        else if (item && typeof item === "object") stack.push(item);
      }
      continue;
    }
    if (!cur || typeof cur !== "object") continue;
    const obj = cur as Record<string, unknown>;
    const rawParam = typeof obj.param === "string" ? obj.param.replace(/[`'"\s]/g, "").toLowerCase() : "";
    const isOutputField = (OUTPUT_TOKEN_FIELDS as readonly string[]).includes(rawParam);
    const msgs: string[] = [];
    for (const k of ["message", "detail", "error", "msg"] as const) {
      if (typeof obj[k] === "string" && obj[k]) {
        msgs.push(obj[k] as string);
      }
    }
    if (isOutputField) {
      for (const m of msgs) texts.push(`${rawParam} ${m}`);
    }
    if (obj.param !== undefined && obj.param !== null) {
      continue;
    }
    texts.push(...msgs);
    for (const containerKey of ["error", "errors", "detail", "details"] as const) {
      const nested = obj[containerKey];
      if (nested && typeof nested === "object") {
        stack.push(nested);
      }
    }
  }

  return texts.length > 0 ? texts : [errorText];
}

export function parseOutputTokenCap(status: number, errorText: string): number | null {
  if (status !== 400 && status !== 422) return null;
  if (!errorText) return null;

  const candidates = extractStructuredErrorTexts(errorText);
  let bestCap: number | null = null;
  for (const text of candidates) {
    for (const re of FIELD_BOUND_CAP_PATTERNS) {
      const match = re.exec(text);
      if (!match || !match[1]) continue;
      const cap = Number.parseInt(match[1], 10);
      if (Number.isFinite(cap) && cap >= 1 && (bestCap === null || cap < bestCap)) {
        bestCap = cap;
      }
    }
  }
  return bestCap;
}

export class OutputCapMemory {
  private readonly caps = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries = 2000) {
    this.maxEntries = maxEntries;
  }

  private key(providerId: string, model: string): string {
    return `${providerId}:${model}`;
  }

  public getCap(providerId: string, model: string): number | undefined {
    return this.caps.get(this.key(providerId, model));
  }

  public recordCap(providerId: string, model: string, cap: number): number {
    if (!Number.isFinite(cap) || cap < 1) return cap;
    const k = this.key(providerId, model);
    const prev = this.caps.get(k);
    const next = prev !== undefined ? Math.min(prev, cap) : cap;
    if (!this.caps.has(k) && this.caps.size >= this.maxEntries) {
      const oldest = this.caps.keys().next().value;
      if (oldest !== undefined) this.caps.delete(oldest);
    }
    this.caps.set(k, next);
    return next;
  }

  public clampBody(
    providerId: string,
    model: string,
    body: Record<string, any>,
    explicitCap?: number
  ): boolean {
    if (!body || typeof body !== "object") return false;
    const cap = explicitCap ?? this.getCap(providerId, model);
    if (cap === undefined || cap < 1) return false;

    let changed = false;
    for (const field of OUTPUT_TOKEN_FIELDS) {
      const val = body[field];
      if (typeof val === "number" && val > cap) {
        body[field] = cap;
        changed = true;
      }
    }

    if (
      changed &&
      body.thinking &&
      typeof body.thinking === "object" &&
      typeof body.thinking.budget_tokens === "number" &&
      body.thinking.budget_tokens >= cap
    ) {
      if (cap > 1024) {
        body.thinking = { ...body.thinking, budget_tokens: cap - 1024 };
      } else {
        delete body.thinking;
      }
    }

    return changed;
  }

  public clear(): void {
    this.caps.clear();
  }
}

export const outputCapMemory = new OutputCapMemory();

export function stripStreamUsageOnRejection(
  status: number,
  errorText: string,
  body: Record<string, any>
): Record<string, any> | null {
  if ((status !== 400 && status !== 422) || !body?.stream_options) return null;
  if (typeof body.stream_options !== "object" || body.stream_options.include_usage === undefined) {
    return null;
  }
  const lower = errorText.toLowerCase();
  const mentionsField = lower.includes("stream_options") || lower.includes("include_usage");
  const hasRejectionCue =
    lower.includes("unsupported") ||
    lower.includes("unknown") ||
    lower.includes("invalid") ||
    lower.includes("unrecognized") ||
    lower.includes("not allowed") ||
    lower.includes("extra") ||
    lower.includes("unexpected") ||
    lower.includes("forbidden");
  if (!mentionsField || !hasRejectionCue) return null;

  const next = structuredClone(body);
  delete next.stream_options.include_usage;
  if (Object.keys(next.stream_options).length === 0) {
    delete next.stream_options;
  }
  return next;
}

const REASONING_PATHS: Array<{ path: string[]; tokens: string[] }> = [
  { path: ["reasoning_effort"], tokens: ["reasoning_effort", "reasoning effort"] },
  { path: ["reasoning"], tokens: ["reasoning"] },
  { path: ["output_config", "effort"], tokens: ["output_config", "effort"] },
  { path: ["thinking"], tokens: ["thinking", "budget_tokens"] },
  { path: ["chat_template_kwargs", "enable_thinking"], tokens: ["enable_thinking", "chat_template_kwargs"] },
];

export function stripRejectedReasoningControl(
  status: number,
  errorText: string,
  sentBody: Record<string, any>
): Record<string, any> | null {
  if ((status !== 400 && status !== 422) || !sentBody || typeof sentBody !== "object") {
    return null;
  }
  const lower = errorText.toLowerCase();
  const hasRejectionCue =
    lower.includes("unsupported") ||
    lower.includes("unknown") ||
    lower.includes("invalid") ||
    lower.includes("not supported") ||
    lower.includes("unrecognized") ||
    lower.includes("extra") ||
    lower.includes("unexpected") ||
    lower.includes("not allowed");
  if (!hasRejectionCue) return null;

  const matchedPaths = REASONING_PATHS.filter(({ path, tokens }) => {
    let cur: any = sentBody;
    for (const key of path) {
      if (!cur || typeof cur !== "object" || !(key in cur)) return false;
      cur = cur[key];
    }
    return tokens.some((tok) => lower.includes(tok));
  });

  if (matchedPaths.length === 0) return null;
  const next = structuredClone(sentBody);
  for (const { path } of matchedPaths) {
    if (path.length === 1) {
      delete next[path[0]];
    } else if (path.length === 2 && next[path[0]] && typeof next[path[0]] === "object") {
      delete next[path[0]][path[1]];
      if (Object.keys(next[path[0]]).length === 0) {
        delete next[path[0]];
      }
    }
  }
  return next;
}

export function repairRejectedHistoryRecord(
  status: number,
  errorText: string,
  body: Record<string, any>
): Record<string, any> | null {
  if ((status !== 400 && status !== 422) || !body || typeof body !== "object") {
    return null;
  }
  const lower = errorText.toLowerCase();
  const invalidSignature =
    lower.includes("invalid_signature") ||
    lower.includes("invalid_encrypted_content") ||
    /invalid signature in thinking block|referenced reasoning item .+ (?:not found|expired)/i.test(
      errorText
    );
  const invalidId = /invalid.+(?:input|messages).+\.id.+(?:letters|characters|id)/i.test(errorText);

  if (!invalidSignature && !invalidId) return null;

  const next = structuredClone(body);
  let changed = false;

  const sanitizeArray = (arr: any[]) => {
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (!item || typeof item !== "object") continue;

      if (invalidId && typeof item.id === "string" && !/^[A-Za-z0-9_-]+$/.test(item.id)) {
        const hash = crypto.createHash("sha256").update(item.id).digest("hex").slice(0, 24);
        item.id = `rs_${hash}`;
        changed = true;
      }

      if (invalidSignature) {
        if ("signature" in item) {
          delete item.signature;
          changed = true;
        }
        if ("thinking_signature" in item) {
          delete item.thinking_signature;
          changed = true;
        }
        if ("encrypted_content" in item) {
          delete item.encrypted_content;
          changed = true;
        }
        if (Array.isArray(item.content)) {
          const filtered: any[] = [];
          for (const block of item.content) {
            if (!block || typeof block !== "object") {
              filtered.push(block);
              continue;
            }
            if (block.type === "redacted_thinking") {
              changed = true;
              continue;
            }
            if (block.type === "thinking") {
              if ("signature" in block) {
                delete block.signature;
                changed = true;
              }
              if (typeof block.thinking === "string" && block.thinking.trim()) {
                filtered.push({ type: "text", text: block.thinking });
                changed = true;
              } else {
                changed = true;
              }
              continue;
            }
            filtered.push(block);
          }
          item.content = filtered;
        }
      }
    }
  };

  if (Array.isArray(next.messages)) sanitizeArray(next.messages);
  if (Array.isArray(next.input)) sanitizeArray(next.input);

  return changed ? next : null;
}

export interface RequestCorrectionResult {
  body: Record<string, any>;
  step: "history_record" | "reasoning" | "output_cap" | "stream_usage";
  note: string;
  learnedCap?: number;
}

export function proposeRequestCorrection(opts: {
  providerId: string;
  model: string;
  status: number;
  errorText: string;
  sentBody: Record<string, any>;
  usedSteps: Set<string>;
}): RequestCorrectionResult | null {
  const { providerId, model, status, errorText, sentBody, usedSteps } = opts;
  if (status !== 400 && status !== 422) return null;

  if (!usedSteps.has("history_record")) {
    const repairedHistory = repairRejectedHistoryRecord(status, errorText, sentBody);
    if (repairedHistory) {
      usedSteps.add("history_record");
      return {
        body: repairedHistory,
        step: "history_record",
        note: "repaired rejected reasoning history record",
      };
    }
  }

  if (!usedSteps.has("reasoning")) {
    const strippedReasoning = stripRejectedReasoningControl(status, errorText, sentBody);
    if (strippedReasoning) {
      usedSteps.add("reasoning");
      return {
        body: strippedReasoning,
        step: "reasoning",
        note: "dropped rejected reasoning control",
      };
    }
  }

  const parsedCap = parseOutputTokenCap(status, errorText);
  if (parsedCap !== null) {
    const cloned = structuredClone(sentBody);
    const clamped = outputCapMemory.clampBody(providerId, model, cloned, parsedCap);
    if (clamped) {
      return {
        body: cloned,
        step: "output_cap",
        note: `clamped output tokens to ${parsedCap}`,
        learnedCap: parsedCap,
      };
    }
  }

  if (!usedSteps.has("stream_usage")) {
    const withoutUsage = stripStreamUsageOnRejection(status, errorText, sentBody);
    if (withoutUsage) {
      usedSteps.add("stream_usage");
      return {
        body: withoutUsage,
        step: "stream_usage",
        note: "removed rejected stream_options.include_usage",
      };
    }
  }

  return null;
}
