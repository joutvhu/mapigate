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

import {
  extractStructuredErrorEntries,
  outputCapMemory,
  parseOutputTokenCap,
} from "./outputCapMemory.js";
import {
  repairRejectedHistoryRecord,
  safeCloneBody,
} from "./historyRecordRepair.js";

export { repairRejectedHistoryRecord };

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

  const next = safeCloneBody(body);
  if (!next) return null;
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
    paramNames: ["reasoning", "reasoning.effort"],
    fieldRegex: /(?<![\w.])['"`]?reasoning(?:\.effort)?['"`]?(?![\w.])(?!\s+(?:block|item|content))/i,
  },
  {
    path: ["output_config", "effort"],
    paramNames: ["output_config", "output_config.effort", "effort"],
    fieldRegex: /(?<![\w.])['"`]?(?:output_config(?:\.effort)?|effort)['"`]?(?![\w.])/i,
  },
  {
    path: ["thinking"],
    paramNames: ["thinking", "thinking.budget_tokens", "budget_tokens"],
    fieldRegex: /(?<![\w.])['"`]?(?:thinking(?:\.(?:budget_tokens|type))?|budget_tokens)['"`]?(?![\w.])/i,
  },
  {
    path: ["chat_template_kwargs", "enable_thinking"],
    paramNames: ["chat_template_kwargs", "chat_template_kwargs.enable_thinking", "enable_thinking"],
    fieldRegex: /(?<![\w.])['"`]?(?:chat_template_kwargs(?:\.enable_thinking)?|enable_thinking)['"`]?(?![\w.])/i,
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
  const next = safeCloneBody(sentBody);
  if (!next) return null;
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
    const cloned = safeCloneBody(sentBody);
    if (cloned && outputCapMemory.clampBody(providerId, model, cloned, parsedCap)) {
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
