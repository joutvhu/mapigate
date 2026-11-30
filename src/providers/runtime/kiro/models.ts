import type { RegistryModel } from "../../core/types.js";
import { KIRO_DEFAULT_REGION } from "./constants.js";

export const models: RegistryModel[] = [
  {"id":"auto","name":"Auto (Kiro Agent)","isDefault":true},
  {"id":"claude-opus-5.5","name":"Claude Opus 5.5","isDefault":false},
  {"id":"claude-opus-5.5-thinking","name":"Claude Opus 5.5 (Thinking)","isDefault":false},
  {"id":"claude-opus-5.5-agentic","name":"Claude Opus 5.5 (Agentic)","isDefault":false},
  {"id":"claude-opus-5.5-thinking-agentic","name":"Claude Opus 5.5 (Thinking + Agentic)","isDefault":false},
  {"id":"claude-opus-5","name":"Claude Opus 5","isDefault":false},
  {"id":"claude-opus-5-thinking","name":"Claude Opus 5 (Thinking)","isDefault":false},
  {"id":"claude-opus-5-agentic","name":"Claude Opus 5 (Agentic)","isDefault":false},
  {"id":"claude-opus-5-thinking-agentic","name":"Claude Opus 5 (Thinking + Agentic)","isDefault":false},
  {"id":"claude-opus-4.8","name":"Claude Opus 4.8","isDefault":false},
  {"id":"claude-opus-4.8-thinking","name":"Claude Opus 4.8 (Thinking)","isDefault":false},
  {"id":"claude-opus-4.8-agentic","name":"Claude Opus 4.8 (Agentic)","isDefault":false},
  {"id":"claude-opus-4.8-thinking-agentic","name":"Claude Opus 4.8 (Thinking + Agentic)","isDefault":false},
  {"id":"claude-opus-4.7","name":"Claude Opus 4.7","isDefault":false},
  {"id":"claude-opus-4.7-thinking","name":"Claude Opus 4.7 (Thinking)","isDefault":false},
  {"id":"claude-opus-4.7-agentic","name":"Claude Opus 4.7 (Agentic)","isDefault":false},
  {"id":"claude-opus-4.7-thinking-agentic","name":"Claude Opus 4.7 (Thinking + Agentic)","isDefault":false},
  {"id":"claude-opus-4.6","name":"Claude Opus 4.6","isDefault":false},
  {"id":"claude-opus-4.6-thinking","name":"Claude Opus 4.6 (Thinking)","isDefault":false},
  {"id":"claude-opus-4.6-agentic","name":"Claude Opus 4.6 (Agentic)","isDefault":false},
  {"id":"claude-opus-4.6-thinking-agentic","name":"Claude Opus 4.6 (Thinking + Agentic)","isDefault":false},
  {"id":"claude-opus-4.5","name":"Claude Opus 4.5","isDefault":false},
  {"id":"claude-opus-4.5-thinking","name":"Claude Opus 4.5 (Thinking)","isDefault":false},
  {"id":"claude-opus-4.5-agentic","name":"Claude Opus 4.5 (Agentic)","isDefault":false},
  {"id":"claude-opus-4.5-thinking-agentic","name":"Claude Opus 4.5 (Thinking + Agentic)","isDefault":false},
  {"id":"claude-sonnet-5.5","name":"Claude Sonnet 5.5","isDefault":false},
  {"id":"claude-sonnet-5.5-thinking","name":"Claude Sonnet 5.5 (Thinking)","isDefault":false},
  {"id":"claude-sonnet-5.5-agentic","name":"Claude Sonnet 5.5 (Agentic)","isDefault":false},
  {"id":"claude-sonnet-5.5-thinking-agentic","name":"Claude Sonnet 5.5 (Thinking + Agentic)","isDefault":false},
  {"id":"claude-sonnet-5","name":"Claude Sonnet 5","isDefault":false},
  {"id":"claude-sonnet-4.6","name":"Claude Sonnet 4.6","isDefault":false},
  {"id":"claude-sonnet-4.5","name":"Claude Sonnet 4.5","isDefault":false},
  {"id":"claude-haiku-5.5","name":"Claude Haiku 5.5","isDefault":false},
  {"id":"claude-haiku-4.5","name":"Claude Haiku 4.5","isDefault":false},
  {"id":"claude-fable-5","name":"Claude Fable 5","isDefault":false},
  {"id":"deepseek-3.2","name":"DeepSeek 3.2","isDefault":false},
  {"id":"qwen3-coder-next","name":"Qwen3 Coder Next","isDefault":false},
  {"id":"glm-5","name":"GLM 5","isDefault":false},
  {"id":"kirin-inference-glm","name":"Kirin Inference GLM","isDefault":false},
  {"id":"minimax-m2.5","name":"MiniMax M2.5","isDefault":false},
  {"id":"minimax-m2.1","name":"MiniMax M2.1","isDefault":false},
  {"id":"kimi-k3","name":"Kimi K3","isDefault":false},
  {"id":"gpt-6.2-sol","name":"GPT 6.2 Sol","upstreamModelId":"gpt-6.2-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.2-astra","name":"GPT 6.2 Astra","upstreamModelId":"gpt-6.2-astra","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.1-terra","name":"GPT 6.1 Terra","upstreamModelId":"gpt-6.1-terra","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.1-sol","name":"GPT 6.1 Sol","upstreamModelId":"gpt-6.1-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-sol","name":"GPT 5.6 Sol","upstreamModelId":"gpt-5.6-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-terra","name":"GPT 5.6 Terra","upstreamModelId":"gpt-5.6-terra","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-luna","name":"GPT 5.6 Luna","upstreamModelId":"gpt-5.6-luna","isDefault":false,"contextLength":272000},
  {"id":"claude-sonnet-5-thinking","name":"Claude Sonnet 5 (Thinking)","isDefault":false},
  {"id":"claude-sonnet-4.6-thinking","name":"Claude Sonnet 4.6 (Thinking)","isDefault":false},
  {"id":"claude-sonnet-4.5-thinking","name":"Claude Sonnet 4.5 (Thinking)","isDefault":false},
  {"id":"claude-haiku-4.5-thinking","name":"Claude Haiku 4.5 (Thinking)","isDefault":false},
  {"id":"gpt-6.2-sol-thinking","name":"GPT 6.2 Sol (Thinking)","upstreamModelId":"gpt-6.2-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.2-astra-thinking","name":"GPT 6.2 Astra (Thinking)","upstreamModelId":"gpt-6.2-astra","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.1-terra-thinking","name":"GPT 6.1 Terra (Thinking)","upstreamModelId":"gpt-6.1-terra","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.1-sol-thinking","name":"GPT 6.1 Sol (Thinking)","upstreamModelId":"gpt-6.1-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-sol-thinking","name":"GPT 5.6 Sol (Thinking)","upstreamModelId":"gpt-5.6-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-terra-thinking","name":"GPT 5.6 Terra (Thinking)","upstreamModelId":"gpt-5.6-terra","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-luna-thinking","name":"GPT 5.6 Luna (Thinking)","upstreamModelId":"gpt-5.6-luna","isDefault":false,"contextLength":272000},
  {"id":"claude-sonnet-5-agentic","name":"Claude Sonnet 5 (Agentic)","isDefault":false},
  {"id":"claude-sonnet-4.6-agentic","name":"Claude Sonnet 4.6 (Agentic)","isDefault":false},
  {"id":"claude-sonnet-4.5-agentic","name":"Claude Sonnet 4.5 (Agentic)","isDefault":false},
  {"id":"claude-haiku-4.5-agentic","name":"Claude Haiku 4.5 (Agentic)","isDefault":false},
  {"id":"gpt-6.2-sol-agentic","name":"GPT 6.2 Sol (Agentic)","upstreamModelId":"gpt-6.2-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.2-astra-agentic","name":"GPT 6.2 Astra (Agentic)","upstreamModelId":"gpt-6.2-astra","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.1-terra-agentic","name":"GPT 6.1 Terra (Agentic)","upstreamModelId":"gpt-6.1-terra","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.1-sol-agentic","name":"GPT 6.1 Sol (Agentic)","upstreamModelId":"gpt-6.1-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-sol-agentic","name":"GPT 5.6 Sol (Agentic)","upstreamModelId":"gpt-5.6-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-terra-agentic","name":"GPT 5.6 Terra (Agentic)","upstreamModelId":"gpt-5.6-terra","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-luna-agentic","name":"GPT 5.6 Luna (Agentic)","upstreamModelId":"gpt-5.6-luna","isDefault":false,"contextLength":272000},
  {"id":"claude-sonnet-5-thinking-agentic","name":"Claude Sonnet 5 (Thinking + Agentic)","isDefault":false},
  {"id":"claude-sonnet-4.6-thinking-agentic","name":"Claude Sonnet 4.6 (Thinking + Agentic)","isDefault":false},
  {"id":"claude-sonnet-4.5-thinking-agentic","name":"Claude Sonnet 4.5 (Thinking + Agentic)","isDefault":false},
  {"id":"claude-haiku-4.5-thinking-agentic","name":"Claude Haiku 4.5 (Thinking + Agentic)","isDefault":false},
  {"id":"gpt-6.2-sol-thinking-agentic","name":"GPT 6.2 Sol (Thinking + Agentic)","upstreamModelId":"gpt-6.2-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.2-astra-thinking-agentic","name":"GPT 6.2 Astra (Thinking + Agentic)","upstreamModelId":"gpt-6.2-astra","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.1-terra-thinking-agentic","name":"GPT 6.1 Terra (Thinking + Agentic)","upstreamModelId":"gpt-6.1-terra","isDefault":false,"contextLength":272000},
  {"id":"gpt-6.1-sol-thinking-agentic","name":"GPT 6.1 Sol (Thinking + Agentic)","upstreamModelId":"gpt-6.1-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-sol-thinking-agentic","name":"GPT 5.6 Sol (Thinking + Agentic)","upstreamModelId":"gpt-5.6-sol","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-terra-thinking-agentic","name":"GPT 5.6 Terra (Thinking + Agentic)","upstreamModelId":"gpt-5.6-terra","isDefault":false,"contextLength":272000},
  {"id":"gpt-5.6-luna-thinking-agentic","name":"GPT 5.6 Luna (Thinking + Agentic)","upstreamModelId":"gpt-5.6-luna","isDefault":false,"contextLength":272000},
];
const ANTHROPIC_SNAPSHOT_SUFFIX = /-\d{8}$/;

const KIRO_ALL_REGIONS = new Set([
  "us-east-1",
  "eu-central-1",
  "us-gov-east-1",
  "us-gov-west-1",
  "us-iso-east-1",
  "us-isob-east-1",
  "us-isof-south-1",
  "us-isof-east-1",
]);

const KIRO_ISO_DNS_SUFFIX: Record<string, string> = {
  "us-iso-east-1": "c2s.ic.gov",
  "us-isob-east-1": "sc2s.sgov.gov",
  "us-isof-south-1": "csp.hci.ic.gov",
  "us-isof-east-1": "csp.hci.ic.gov",
};

export const KIRO_SERVICE_REGIONS: Record<string, ReadonlySet<string>> = {
  q: KIRO_ALL_REGIONS,
  runtime: KIRO_ALL_REGIONS,
  management: KIRO_ALL_REGIONS,
  codewhisperer: new Set([KIRO_DEFAULT_REGION]),
};

export function resolveKiroServiceRegion(
  service: keyof typeof KIRO_SERVICE_REGIONS | string,
  requestedRegion?: string
): string {
  const clean = (requestedRegion || "").trim() || KIRO_DEFAULT_REGION;
  const covered = KIRO_SERVICE_REGIONS[service];
  return covered && covered.has(clean) ? clean : KIRO_DEFAULT_REGION;
}

/**
 * Builds the official Kiro service base URL for a given service & region,
 * matching `tJe` / `l0a` / `XZu` in Kiro 1.6.2.
 */
export function buildKiroServiceEndpoint(
  service: "runtime" | "management" | "q" | "codewhisperer",
  requestedRegion?: string
): string {
  const region = resolveKiroServiceRegion(service, requestedRegion);
  const isoSuffix = KIRO_ISO_DNS_SUFFIX[region];
  if (isoSuffix) {
    return service === "q"
      ? `https://q.${region}.${isoSuffix}`
      : `https://kiro-${service}.${region}.${isoSuffix}`;
  }
  if (service === "q") {
    return region.startsWith("us-gov-")
      ? `https://q-fips.${region}.amazonaws.com`
      : `https://q.${region}.amazonaws.com`;
  }
  if (service === "codewhisperer") {
    return `https://codewhisperer.${region}.amazonaws.com`;
  }
  return `https://${service}.${region}.kiro.dev`;
}

export function normalizeKiroUpstreamModelId(model?: string): string {
  if (typeof model !== "string" || !model) return model || "";

  const id = model.toLowerCase().replace(ANTHROPIC_SNAPSHOT_SUFFIX, "");

  if (id.includes("sonnet")) {
    if (id.includes("5.5") || id.includes("5-5")) return "claude-sonnet-5.5";
    if (id.includes("4.6") || id.includes("4-6")) return "claude-sonnet-4.6";
    if (id.includes("sonnet-5") || id.includes("sonnet.5")) return "claude-sonnet-5";
    if (id.includes("4.5") || id.includes("4-5")) return "claude-sonnet-4.5";
    if (id.includes("sonnet-4") || id.includes("sonnet.4")) return "claude-sonnet-4";
    return "claude-sonnet-4.5";
  }
  if (id.includes("fable")) return "claude-fable-5";
  if (id.includes("opus")) {
    if (id.includes("5.5") || id.includes("5-5")) return "claude-opus-5.5";
    if (id.includes("opus-5") || id.includes("opus.5") || id.includes("opus 5")) return "claude-opus-5";
    if (id.includes("4.8") || id.includes("4-8")) return "claude-opus-4.8";
    if (id.includes("4.7") || id.includes("4-7")) return "claude-opus-4.7";
    if (id.includes("4.5") || id.includes("4-5")) return "claude-opus-4.5";
    return "claude-opus-4.6";
  }
  if (id.includes("haiku")) {
    return id.includes("5.5") || id.includes("5-5") ? "claude-haiku-5.5" : "claude-haiku-4.5";
  }
  if (id === "auto") return "auto";
  if (id.includes("deepseek")) return "deepseek-3.2";
  if (id.includes("kirin-inference-glm")) return "kirin-inference-glm";
  if (id.includes("glm")) return "glm-5";
  if (id.includes("minimax")) {
    return id.includes("2.5") || id.includes("2-5") ? "minimax-m2.5" : "minimax-m2.1";
  }
  if (id.includes("qwen")) return "qwen3-coder-next";
  if (id.includes("kimi")) return "kimi-k3";
  if (id.includes("gpt")) {
    if (id.includes("6.2") || id.includes("6-2")) {
      if (id.includes("astra")) return "gpt-6.2-astra";
      if (id.includes("sol")) return "gpt-6.2-sol";
    }
    if (id.includes("6.1") || id.includes("6-1")) {
      if (id.includes("terra")) return "gpt-6.1-terra";
      if (id.includes("sol")) return "gpt-6.1-sol";
    }
    if (id.includes("terra")) return "gpt-5.6-terra";
    if (id.includes("luna")) return "gpt-5.6-luna";
    if (id.includes("sol") || id.includes("5.6") || id.includes("5-6")) return "gpt-5.6-sol";
    return model;
  }
  return model;
}
