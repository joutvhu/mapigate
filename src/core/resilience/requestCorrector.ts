/**
 * Request Self-Healing Orchestrator
 *
 * Recovers from recoverable upstream HTTP 400 / 422 rejections before failing
 * or poisoning account/provider resilience state:
 * 1. Repair rejected reasoning/tool history IDs or invalid thinking signatures.
 * 2. Drop rejected reasoning controls (e.g. `reasoning_effort`, `thinking`).
 * 3. Parse & clamp `max_tokens` / `max_completion_tokens` / `max_output_tokens`
 *    caps via OutputCapMemory.
 * 4. Strip `stream_options.include_usage` when rejected by older backends.
 */

import crypto from "node:crypto";
import {
  extractStructuredErrorEntries,
  outputCapMemory,
  parseOutputTokenCap,
} from "./outputCapMemory.js";

function shortHashId(rawId: string): string {
  const hash = crypto.createHash("sha256").update(rawId).digest("hex").slice(0, 24);
  return `rs_${hash}`;
}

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

const REASONING_PATHS: Array<{ path: string[]; paramNames: string[]; fieldRegex: RegExp }> = [
  {
    path: ["reasoning_effort"],
    paramNames: ["reasoning_effort"],
    fieldRegex: /(?<![\w.])['"`]?(?:reasoning_effort|reasoning effort)['"`]?(?![\w.])/i,
  },
  {
    path: ["reasoning"],
    paramNames: ["reasoning"],
    fieldRegex: /(?<![\w.])['"`]?reasoning['"`]?(?![\w.])(?!\s+(?:block|item|content))/i,
  },
  {
    path: ["output_config", "effort"],
    paramNames: ["output_config", "output_config.effort", "effort"],
    fieldRegex: /(?<![\w.])['"`]?(?:output_config(?:\.effort)?|effort)['"`]?(?![\w.])/i,
  },
  {
    path: ["thinking"],
    paramNames: ["thinking", "thinking.budget_tokens", "budget_tokens"],
    fieldRegex: /(?<![\w.])['"`]?(?:thinking(?:\.budget_tokens)?|budget_tokens)['"`]?(?![\w.])/i,
  },
  {
    path: ["chat_template_kwargs", "enable_thinking"],
    paramNames: ["chat_template_kwargs", "enable_thinking"],
    fieldRegex: /(?<![\w.])['"`]?(?:enable_thinking|chat_template_kwargs)['"`]?(?![\w.])/i,
  },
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

  const { texts, params } = extractStructuredErrorEntries(errorText);
  const matchedPaths = REASONING_PATHS.filter(({ path, paramNames, fieldRegex }) => {
    let cur: any = sentBody;
    for (const key of path) {
      if (!cur || typeof cur !== "object" || !(key in cur)) return false;
      cur = cur[key];
    }
    if (paramNames.some((p) => params.has(p))) return true;
    return texts.some((t) => fieldRegex.test(t));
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
  const renamedToolIds = new Map<string, string>();

  const sanitizeArray = (arr: any[]) => {
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (!item || typeof item !== "object") continue;

      if (invalidId) {
        if (typeof item.id === "string" && !/^[A-Za-z0-9_-]+$/.test(item.id)) {
          item.id = shortHashId(item.id);
          changed = true;
        }
        if (Array.isArray(item.tool_calls)) {
          for (const tc of item.tool_calls) {
            if (tc && typeof tc.id === "string" && !/^[A-Za-z0-9_-]+$/.test(tc.id)) {
              const replacement = shortHashId(tc.id);
              renamedToolIds.set(tc.id, replacement);
              tc.id = replacement;
              changed = true;
            }
          }
        }
        if (typeof item.tool_call_id === "string" && renamedToolIds.has(item.tool_call_id)) {
          item.tool_call_id = renamedToolIds.get(item.tool_call_id);
          changed = true;
        }
        if (typeof item.call_id === "string" && !/^[A-Za-z0-9_-]+$/.test(item.call_id)) {
          const replacement = renamedToolIds.get(item.call_id) || shortHashId(item.call_id);
          renamedToolIds.set(item.call_id, replacement);
          item.call_id = replacement;
          changed = true;
        }
        if (Array.isArray(item.content)) {
          for (const block of item.content) {
            if (!block || typeof block !== "object") continue;
            if (
              block.type === "tool_use" &&
              typeof block.id === "string" &&
              !/^[A-Za-z0-9_-]+$/.test(block.id)
            ) {
              const replacement = shortHashId(block.id);
              renamedToolIds.set(block.id, replacement);
              block.id = replacement;
              changed = true;
            } else if (
              block.type === "tool_result" &&
              typeof block.tool_use_id === "string" &&
              renamedToolIds.has(block.tool_use_id)
            ) {
              block.tool_use_id = renamedToolIds.get(block.tool_use_id);
              changed = true;
            }
          }
        }
      }

      if (invalidSignature) {
        for (const sigKey of ["signature", "thinking_signature", "encrypted_content"] as const) {
          if (sigKey in item) {
            delete item[sigKey];
            changed = true;
          }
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
              }
              changed = true;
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
    if (outputCapMemory.clampBody(providerId, model, cloned, parsedCap)) {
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
