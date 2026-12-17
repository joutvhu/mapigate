import { extractUsageTokens, type ExtractedUsageTokens } from "../../../core/usage/tokenExtractor.js";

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
  return positiveNumber(payload.usage ?? payload.credits);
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
    const credits = readKiroCreditCount(payload);
    if (credits !== undefined) target.credits = credits;
  }
}

export function readKiroResponseUsage(payload: any, fallbackPromptTokens = 0): KiroUsageAccounting {
  const extracted = extractUsageTokens(payload, fallbackPromptTokens);
  const credits = readKiroCreditCount(payload?.metering ?? payload?.response?.metering ?? payload?.usage?.metering);
  return credits === undefined ? extracted : { ...extracted, credits };
}
