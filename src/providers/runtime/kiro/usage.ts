import { extractUsageTokens, type ExtractedUsageTokens } from "../../../core/usage/tokenExtractor.js";
import { getCapabilitiesForModel } from "../../../core/capabilities/index.js";

export interface KiroUsageAccounting extends ExtractedUsageTokens {
  credits?: number;
}

const CREDIT_UNITS = new Set(["credit", "credits"]);

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  const parsed = finiteNumber(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

function mergeDefined(target: KiroUsageAccounting, incoming: Partial<KiroUsageAccounting>): void {
  for (const [key, value] of Object.entries(incoming) as Array<[keyof KiroUsageAccounting, number | undefined]>) {
    if (value !== undefined) target[key] = value;
  }
}

export function emptyKiroUsage(fallbackPromptTokens = 0): KiroUsageAccounting {
  return {
    promptTokens: fallbackPromptTokens,
    completionTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
  };
}

export function readKiroCreditCount(payload: any): number | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const unit = typeof payload.unit === "string" ? payload.unit.trim().toLowerCase() : "";
  if (unit && !CREDIT_UNITS.has(unit)) return undefined;
  // Kiro `/v1/responses` terminal events report credits as `{ value, unit, unit_plural }`;
  // other historical shapes use `usage` or `credits`. Accept all three, value first.
  return positiveNumber(payload.value ?? payload.usage ?? payload.credits);
}

/**
 * Locates a Kiro credit amount across the known payload shapes. The real `/v1/responses`
 * terminal event carries it under `response["kiro:credits"]` (object with a numeric `value`),
 * while older/alternate shapes nest it under `metering`/`usage.metering`.
 */
export function readKiroCredits(payload: any): number | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const candidates = [
    payload["kiro:credits"],
    payload?.usage?.["kiro:credits"],
    payload?.response?.["kiro:credits"],
    payload?.response?.usage?.["kiro:credits"],
    payload.metering,
    payload?.response?.metering,
    payload?.usage?.metering,
  ];
  for (const candidate of candidates) {
    const credits = readKiroCreditCount(candidate);
    if (credits !== undefined) return credits;
  }
  return undefined;
}

function finitePercentage(value: unknown): number | undefined {
  const parsed = finiteNumber(value);
  if (parsed === undefined || parsed < 0) return undefined;
  return parsed;
}

/** Reads `kiro:context_usage_percentage` (0–100) from a terminal event payload or its `response`. */
export function readKiroContextUsagePercentage(payload: any): number | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  return (
    finitePercentage(payload["kiro:context_usage_percentage"]) ??
    finitePercentage(payload?.usage?.["kiro:context_usage_percentage"]) ??
    finitePercentage(payload?.response?.["kiro:context_usage_percentage"]) ??
    finitePercentage(payload?.response?.usage?.["kiro:context_usage_percentage"])
  );
}

/**
 * True when `extractUsageTokens` found a genuine upstream prompt-token count (as opposed to
 * falling back to `fallbackPromptTokens`). Kiro `/v1/responses` omits token counts entirely,
 * so this lets the context-percentage estimate kick in only when no real count exists.
 */
function hasRealPromptTokenCount(payload: any): boolean {
  const usage = payload?.usage;
  if (usage && typeof usage === "object") {
    if (
      usage.prompt_tokens !== undefined ||
      usage.input_tokens !== undefined ||
      usage.prompt_eval_count !== undefined
    ) {
      return true;
    }
  }
  const geminiMeta = payload?.usageMetadata;
  if (!usage && geminiMeta && geminiMeta.promptTokenCount !== undefined) return true;
  return false;
}

export function readKiroMetadataUsage(payload: any): Partial<KiroUsageAccounting> {
  const usage = payload?.tokenUsage;
  if (!usage || typeof usage !== "object") return {};

  const uncachedInput = finiteNumber(usage.uncachedInputTokens);
  const cachedTokens = finiteNumber(usage.cacheReadInputTokens);
  const cacheCreationTokens = finiteNumber(usage.cacheWriteInputTokens);
  const outputTokens = finiteNumber(usage.outputTokens);
  const reasoningTokens = finiteNumber(usage.reasoningTokens);

  const result: Partial<KiroUsageAccounting> = {};
  if (uncachedInput !== undefined || cachedTokens !== undefined || cacheCreationTokens !== undefined) {
    result.promptTokens = Math.max(0, uncachedInput ?? 0) + Math.max(0, cachedTokens ?? 0) + Math.max(0, cacheCreationTokens ?? 0);
  }
  if (cachedTokens !== undefined) result.cachedTokens = Math.max(0, cachedTokens);
  if (cacheCreationTokens !== undefined) result.cacheCreationTokens = Math.max(0, cacheCreationTokens);
  if (outputTokens !== undefined) result.completionTokens = Math.max(0, outputTokens);
  if (reasoningTokens !== undefined) result.reasoningTokens = Math.max(0, reasoningTokens);
  return result;
}

export function applyKiroEventUsage(target: KiroUsageAccounting, eventType: string, payload: any): void {
  if (eventType === "metadataEvent") {
    mergeDefined(target, readKiroMetadataUsage(payload));
    return;
  }
  if (eventType === "meteringEvent") {
    const credits = readKiroCredits(payload) ?? readKiroCreditCount(payload);
    if (credits !== undefined) target.credits = credits;
  }
}

/**
 * Resolves the context window for a Kiro target model via the shared capabilities catalog,
 * reusing the repo's model resolution instead of hardcoding a window. Fails open to undefined.
 */
export function resolveKiroContextWindow(targetModel?: string): number | undefined {
  if (!targetModel) return undefined;
  try {
    const caps = getCapabilitiesForModel("kiro", targetModel);
    const window = caps?.contextWindow;
    return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined;
  } catch {
    return undefined;
  }
}

export interface ReadKiroResponseUsageOptions {
  /**
   * Resolved context window for the request's target model, used to derive prompt tokens from
   * `kiro:context_usage_percentage` when upstream omits a real token count. When undefined or
   * non-positive, the context-percentage estimate is skipped and prior fallback behavior stands.
   */
  contextWindow?: number;
}

export function readKiroResponseUsage(
  payload: any,
  fallbackPromptTokens = 0,
  options: ReadKiroResponseUsageOptions = {}
): KiroUsageAccounting {
  const result: KiroUsageAccounting = extractUsageTokens(payload, fallbackPromptTokens);

  // Credits are the only exact figure Kiro returns; surface them for the credit-based cost path.
  const credits = readKiroCredits(payload);
  if (credits !== undefined) result.credits = credits;

  // Kiro `/v1/responses` never sends token counts. When no real prompt-token count is present,
  // derive it from the reported context-usage percentage against the resolved context window.
  if (!hasRealPromptTokenCount(payload)) {
    const pct = readKiroContextUsagePercentage(payload);
    const contextWindow = options.contextWindow;
    if (
      pct !== undefined &&
      pct > 0 &&
      typeof contextWindow === "number" &&
      Number.isFinite(contextWindow) &&
      contextWindow > 0
    ) {
      const estimated = Math.round((pct / 100) * contextWindow);
      if (estimated > 0) result.promptTokens = estimated;
    }
  }

  return result;
}
