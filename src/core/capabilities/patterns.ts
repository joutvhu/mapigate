import type { ModelCapabilities } from "./types.js";
import { NOT_VISION, VISION_NAME } from "./constants.js";

/**
 * Name-based vision detection as a last-resort fallback.
 */
export function looksLikeVisionModel(modelId?: string | null): boolean {
  if (!modelId) return false;
  const id = String(modelId).toLowerCase();
  if (NOT_VISION.test(id)) return false;
  return VISION_NAME.test(id);
}

const PATTERN_REGEX_CACHE = new Map<string, RegExp>();

/**
 * Get or compile a RegExp for a glob pattern (* = wildcard).
 */
export function getPatternRegex(pattern: string): RegExp {
  let regex = PATTERN_REGEX_CACHE.get(pattern);
  if (!regex) {
    regex = new RegExp(
      "^" + pattern.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
      "i"
    );
    PATTERN_REGEX_CACHE.set(pattern, regex);
  }
  return regex;
}

/**
 * Glob pattern match (* = wildcard), case-insensitive and anchored.
 */
export function matchPattern(pattern: string, model: string): boolean {
  if (!pattern || !model) return false;
  return getPatternRegex(pattern).test(model);
}

/**
 * Glob pattern matching ordered from specific to generic.
 */
export const PATTERN_CAPABILITIES: Array<{ pattern: string; caps: Partial<ModelCapabilities> }> = [
  // ── Claude ──
  { pattern: "*claude*fable-5.2*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*fable-5-2*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*fable-5.1*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*fable-5-1*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*fable-5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*opus-5.5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false } },
  { pattern: "*claude*opus-5-5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false } },
  { pattern: "*claude*sonnet-5.5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false } },
  { pattern: "*claude*sonnet-5-5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false } },
  { pattern: "*claude*haiku-5.5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*haiku-5-5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*opus-5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*sonnet-5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*opus-4.8*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*opus-4-8*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*opus-4.7*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*opus-4-7*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*opus-4.6*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*opus-4-6*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*sonnet-4.7*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*sonnet-4-7*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*sonnet-4.6*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*sonnet-4-6*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*haiku-6*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*haiku-5*", caps: { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*claude*haiku-4*", caps: { vision: true, pdf: true, reasoning: false, search: true, contextWindow: 200000, maxOutput: 64000 } },
  { pattern: "*claude*3.7*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 200000, maxOutput: 64000 } },
  { pattern: "*claude*3-7*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 200000, maxOutput: 64000 } },
  { pattern: "*claude*3.5*sonnet*", caps: { vision: true, search: true, contextWindow: 200000, maxOutput: 8192 } },
  { pattern: "*claude*3-5*sonnet*", caps: { vision: true, search: true, contextWindow: 200000, maxOutput: 8192 } },
  { pattern: "*claude*3.5*haiku*", caps: { vision: true, search: true, contextWindow: 200000, maxOutput: 8192 } },
  { pattern: "*claude*3-5*haiku*", caps: { vision: true, search: true, contextWindow: 200000, maxOutput: 8192 } },
  { pattern: "*claude*3*opus*", caps: { vision: true, contextWindow: 200000, maxOutput: 4096 } },
  { pattern: "*claude*3*sonnet*", caps: { vision: true, contextWindow: 200000, maxOutput: 4096 } },
  { pattern: "*claude*3*haiku*", caps: { vision: true, contextWindow: 200000, maxOutput: 4096 } },
  { pattern: "*claude-3*", caps: { vision: true, contextWindow: 200000, maxOutput: 4096 } },
  { pattern: "*claude*haiku*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 200000, maxOutput: 8192 } },
  { pattern: "*claude*opus*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 200000, maxOutput: 64000 } },
  { pattern: "*claude*sonnet*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 200000, maxOutput: 64000 } },
  { pattern: "*claude*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 200000, maxOutput: 64000 } },

  // ── Gemini ──
  { pattern: "*gemini*image*", caps: { vision: true, imageOutput: true, contextWindow: 1048576 } },
  { pattern: "*gemini-4*", caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high"], contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-3.8*", caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high"], contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-3.7*", caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high"], contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-3.6*", caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-level", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high"], contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-2.5*", caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, search: true, thinkingFormat: "gemini-budget", thinkingRange: { min: 0, max: 24576 }, supportedEfforts: ["none", "low", "medium", "high"], contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini-2*", caps: { vision: true, audioInput: true, videoInput: true, search: true, contextWindow: 1048576, maxOutput: 65536 } },
  { pattern: "*gemini*", caps: { vision: true, search: true, contextWindow: 1048576 } },
  { pattern: "*gemma*", caps: { vision: true, contextWindow: 128000 } },

  // ── OpenAI GPT ──
  { pattern: "*gpt*image*", caps: { imageOutput: true, tools: false, reasoning: false } },
  { pattern: "*gpt-6.3-astra*", caps: { vision: true, audioInput: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-6.2-sol*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-6.2-astra*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-6.1-terra*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-6.1-sol*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-6*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-5.6*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-5.5*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-5.4-mini*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 400000, maxOutput: 128000 } },
  { pattern: "*gpt-5.4-nano*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 400000, maxOutput: 128000 } },
  { pattern: "*gpt-5.4*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 1050000, maxOutput: 128000 } },
  { pattern: "*gpt-5*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh"], contextWindow: 400000, maxOutput: 128000 } },
  { pattern: "*gpt-4o*", caps: { vision: true, search: true, contextWindow: 128000, maxOutput: 16384 } },
  { pattern: "*gpt-4.1*", caps: { vision: true, contextWindow: 1047576, maxOutput: 32768 } },
  { pattern: "*gpt-4-turbo*", caps: { vision: true, contextWindow: 128000 } },
  { pattern: "*gpt-4*", caps: { contextWindow: 128000 } },
  { pattern: "*gpt-3.5*", caps: { contextWindow: 16385, maxOutput: 4096 } },
  { pattern: "*o1-mini*", caps: { reasoning: true, thinkingFormat: "openai", supportedEfforts: ["low", "medium", "high"], contextWindow: 128000 } },
  { pattern: "*o1*", caps: { vision: true, reasoning: true, thinkingFormat: "openai", supportedEfforts: ["low", "medium", "high"], contextWindow: 200000, maxOutput: 100000 } },
  { pattern: "*o3*", caps: { vision: true, reasoning: true, thinkingFormat: "openai", supportedEfforts: ["low", "medium", "high"], contextWindow: 200000, maxOutput: 100000 } },
  { pattern: "*o4*", caps: { vision: true, reasoning: true, thinkingFormat: "openai", supportedEfforts: ["low", "medium", "high"], contextWindow: 200000, maxOutput: 100000 } },

  // ── xAI Grok ──
  { pattern: "*grok*image*", caps: { imageOutput: true } },
  { pattern: "*grok-code*", caps: { reasoning: true, thinkingFormat: "openai", contextWindow: 256000 } },
  { pattern: "*grok-4.7*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 500000 } },
  { pattern: "*grok-4.6*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 500000 } },
  { pattern: "*grok-4.5*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 500000, maxOutput: 64000 } },
  { pattern: "*grok-4*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 256000 } },
  { pattern: "*grok*", caps: { vision: true, reasoning: true, search: true, thinkingFormat: "openai", contextWindow: 128000 } },

  // ── DeepSeek ──
  { pattern: "*deepseek*v4.1*flash*free*", caps: { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 330000, maxOutput: 128000 } },
  { pattern: "*deepseek-v4.*", caps: { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 128000 } },
  { pattern: "*deepseek-v4*", caps: { reasoning: true, thinkingFormat: "deepseek", thinkingEffortSupported: true, contextWindow: 1000000, maxOutput: 384000 } },
  { pattern: "*reasoner*", caps: { vision: false, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 128000 } },
  { pattern: "*deepseek-r*", caps: { vision: false, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 128000 } },
  { pattern: "*deepseek-chat*", caps: { vision: false, reasoning: true, thinkingFormat: "deepseek", contextWindow: 128000 } },
  { pattern: "*deepseek*", caps: { reasoning: true, thinkingFormat: "deepseek", contextWindow: 128000 } },

  // ── Qwen ──
  { pattern: "*qwen*vl*", caps: { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 262144 } },
  { pattern: "*qwen*omni*", caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 262144, maxOutput: 65536 } },
  { pattern: "*qwen*coder*", caps: { reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000 } },
  { pattern: "*qwen*max*", caps: { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen3.5*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen3.6*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen3.7*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwen*plus*", caps: { vision: true, reasoning: true, thinkingFormat: "qwen", contextWindow: 1000000, maxOutput: 65536 } },
  { pattern: "*qwq*", caps: { reasoning: true, thinkingFormat: "qwen", thinkingCanDisable: false, contextWindow: 131072 } },
  { pattern: "*qwen*", caps: { reasoning: true, thinkingFormat: "qwen", contextWindow: 262144 } },

  // ── Moonshot / Kimi ──
  { pattern: "*kimi*k3.1*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*kimi*k3*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*k3.1*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*k3*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*kimi*coding*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 } },
  { pattern: "*kimi*k2*", caps: { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 } },
  { pattern: "*kimi*", caps: { vision: true, reasoning: true, thinkingFormat: "kimi", contextWindow: 262144 } },

  // ── Xiaomi MiMo ──
  { pattern: "*mimo*v2.6*", caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*mimo*v2.5*", caps: { vision: true, audioInput: true, videoInput: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 } },
  { pattern: "*mimo*omni*", caps: { vision: true, audioInput: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 131072 } },
  { pattern: "*mimo*", caps: { vision: true, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 131072 } },

  // ── Llama ──
  { pattern: "*llama-4*", caps: { vision: true, contextWindow: 1000000 } },
  { pattern: "*llama*", caps: { contextWindow: 128000 } },

  // ── Mistral ──
  { pattern: "*mistral-large*", caps: { vision: true, contextWindow: 256000 } },
  { pattern: "*codestral*", caps: { contextWindow: 256000 } },
  { pattern: "*mistral*", caps: { contextWindow: 128000 } },

  // ── Amazon Ergo & Nova ──
  { pattern: "*ergo-1.0*", caps: { vision: false, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 } },
  { pattern: "*ergo-1-0*", caps: { vision: false, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 } },
  { pattern: "*nova-2-pro*", caps: { vision: true, pdf: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 64000 } },
  { pattern: "*nova-2-lite*", caps: { vision: true, pdf: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 64000 } },
  { pattern: "*nova-premier*", caps: { vision: true, pdf: true, videoInput: true, reasoning: false, contextWindow: 1000000, maxOutput: 10000 } },
  { pattern: "*nova-pro*", caps: { vision: true, pdf: true, videoInput: true, reasoning: false, contextWindow: 300000, maxOutput: 10000 } },
  { pattern: "*nova-lite*", caps: { vision: true, pdf: true, videoInput: true, reasoning: false, contextWindow: 300000, maxOutput: 10000 } },
  { pattern: "*nova-micro*", caps: { vision: false, pdf: false, videoInput: false, reasoning: false, contextWindow: 128000, maxOutput: 10000 } },
];
