import type { ModelCapabilities } from "./types.js";

/**
 * Safe floor - every resolved result is merged over this so consumers
 * never need null-checks.
 */
export const DEFAULT_CAPABILITIES: ModelCapabilities = {
  vision: false,
  pdf: false,
  audioInput: false,
  videoInput: false,
  imageOutput: false,
  audioOutput: false,
  search: false,
  tools: true,
  reasoning: false,
  thinkingFormat: null,
  thinkingCanDisable: true,
  thinkingRange: null,
  thinkingEffortSupported: false,
  contextWindow: 200000,
  maxOutput: 64000,
};

const SEP = "[-_/:.]";

// Non-vision models (generators, encoders, audio-only) that might contain vision-like terms
export const NOT_VISION = new RegExp(
  [
    `(^|${SEP})(image|img)(${SEP}|$)`,
    "stable-image", "gen[0-9]_image", "nanobanana", "imagine",
    "t2v", "i2v", "flux", "dall", "sdxl", "diffusion",
    "embed", "rerank", "guard", "moderation",
    "tts", "stt", "whisper", "voice", "speech", "audio",
  ].join("|"),
  "i"
);

// Explicit modality tokens
export const VISION_NAME = new RegExp(
  [
    `(^|${SEP})(vision|vl|vlm|multimodal|omni|visual)(${SEP}|$)`,
    `[0-9]\\.[0-9]+v(${SEP}|$)`,
    `(^|${SEP})glm-[0-9]+v(${SEP}|$)`,
    "(^|[-_/:.])(llava|pixtral|internvl|cogvlm|minicpm-v|moondream|idefics|fuyu)",
  ].join("|"),
  "i"
);

/**
 * Provider-specific capability overrides.
 */
export const PROVIDER_CAPABILITIES: Record<string, Record<string, Partial<ModelCapabilities>>> = {
  mistral: {
    "mistral-large-latest": { vision: true, contextWindow: 1048576 },
    "mistral-large-4": { vision: true, contextWindow: 1048576 },
    "mistral-large-4-0": { vision: true, contextWindow: 1048576 },
  },
  antigravity: {
    "claude-sonnet-5-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5.5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5-5-low": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5.5-low": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5-5-medium": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5.5-medium": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5-5-high": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5.5-high": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5-5-max": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-sonnet-5.5-max": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
    "claude-opus-5-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5.5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5-5-low": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5.5-low": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5-5-medium": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5.5-medium": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5-5-high": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5.5-high": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5-5-max": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
    "claude-opus-5.5-max": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  },
  nvidia: {
    "nvidia/nemotron-3.5-bolt-e4b": { tools: true, contextWindow: 128000, maxOutput: 8192 },
    "nemotron-3.5-bolt-e4b": { tools: true, contextWindow: 128000, maxOutput: 8192 },
    "nvidia/nemotron-3.5-lightning-30b-a3b": { tools: false, reasoning: true, thinkingFormat: "openai", contextWindow: 128000, maxOutput: 8192 },
    "nemotron-3.5-lightning-30b-a3b": { tools: false, reasoning: true, thinkingFormat: "openai", contextWindow: 128000, maxOutput: 8192 },
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning": { tools: false, reasoning: true, thinkingFormat: "openai", contextWindow: 128000, maxOutput: 8192 },
    "nemotron-3-nano-omni-30b-a3b-reasoning": { tools: false, reasoning: true, thinkingFormat: "openai", contextWindow: 128000, maxOutput: 8192 },
    "nvidia/nemotron-3-ultra-550b-a55b": { tools: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 8192 },
    "nemotron-3-ultra-550b-a55b": { tools: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 8192 },
    "poolside/laguna-xs-2.1": { tools: true, contextWindow: 200000, maxOutput: 32000 },
    "laguna-xs-2.1": { tools: true, contextWindow: 200000, maxOutput: 32000 },
    "meta/llama-guard-4-12b": { tools: false, contextWindow: 128000, maxOutput: 4096 },
    "llama-guard-4-12b": { tools: false, contextWindow: 128000, maxOutput: 4096 },
    "nvidia/riva-translate-4b-instruct-v2": { tools: false, contextWindow: 128000, maxOutput: 4096 },
    "riva-translate-4b-instruct-v2": { tools: false, contextWindow: 128000, maxOutput: 4096 },
    "meta/llama-3.3-70b-instruct": { tools: true, contextWindow: 128000, maxOutput: 4096 },
    "llama-3.3-70b-instruct": { tools: true, contextWindow: 128000, maxOutput: 4096 },
    "minimaxai/minimax-m2.7": { tools: false, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 200000, maxOutput: 131072 },
    "minimax-m2.7": { tools: false, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 200000, maxOutput: 131072 },
    "minimaxai/minimax-m3": { tools: false, vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 512000, maxOutput: 131072 },
    "minimax-m3": { tools: false, vision: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 512000, maxOutput: 131072 },
    "z-ai/glm-5.2": { tools: false, reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 128000 },
    "glm-5.2": { tools: false, reasoning: true, thinkingFormat: "openai", contextWindow: 200000, maxOutput: 128000 },
    "deepseek-ai/deepseek-v4-pro": { tools: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "deepseek-v4-pro": { tools: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "deepseek-ai/deepseek-v4-flash": { tools: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
    "deepseek-v4-flash": { tools: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 65536 },
  },
  "opencode-go": {
    "glm-5.3-flash": { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "openai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 },
  },
};

/**
 * Fallback exact model capabilities for models not yet declared in provider metadata.
 */
export const MODEL_CAPABILITIES: Record<string, Partial<ModelCapabilities>> = {
  // Claude flagship models
  "claude-fable-5-2": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-fable-5.2": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-fable-5-1": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },

  // Mistral Large 4
  "mistral-large-4": { vision: true, contextWindow: 1048576 },
  "mistral-large-4-0": { vision: true, contextWindow: 1048576 },
  "claude-fable-5.1": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", thinkingCanDisable: false, supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-fable-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-5.5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingCanDisable: false, forcedToolChoice: false },
  "claude-opus-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-5.5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-sonnet-5-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000, thinkingOffType: "between_tools", forcedToolChoice: false },
  "claude-haiku-5.5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-haiku-5-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-5": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.8": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-8": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.7": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-7": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "xhigh", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4.6": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-opus-4-6": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-4.6": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-sonnet-4-6": { vision: true, pdf: true, reasoning: true, search: true, thinkingFormat: "claude-adaptive", supportedEfforts: ["low", "medium", "high", "max"], contextWindow: 1000000, maxOutput: 128000 },
  "claude-haiku-4.5": { vision: true, pdf: true, reasoning: false, search: true, contextWindow: 200000, maxOutput: 64000 },
  "claude-haiku-4-5": { vision: true, pdf: true, reasoning: false, search: true, contextWindow: 200000, maxOutput: 64000 },
  "claude-3-7-sonnet": { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 200000, maxOutput: 64000 },
  "claude-3.7-sonnet": { vision: true, reasoning: true, search: true, thinkingFormat: "claude-budget", contextWindow: 200000, maxOutput: 64000 },
  "claude-3-5-sonnet": { vision: true, search: true, contextWindow: 200000, maxOutput: 8192 },
  "claude-3.5-sonnet": { vision: true, search: true, contextWindow: 200000, maxOutput: 8192 },
  "claude-3-5-haiku": { vision: true, search: true, contextWindow: 200000, maxOutput: 8192 },
  "claude-3.5-haiku": { vision: true, search: true, contextWindow: 200000, maxOutput: 8192 },
  "claude-3-opus": { vision: true, contextWindow: 200000, maxOutput: 4096 },
  "claude-3-haiku": { vision: true, contextWindow: 200000, maxOutput: 4096 },

  // GLM vision variants
  "glm-5.3-flash": { vision: true, videoInput: true, pdf: true, reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 },
  "glm-4.6v": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "zai", contextWindow: 128000, maxOutput: 32768 },
  "glm-4.5v": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "zai", contextWindow: 64000, maxOutput: 16384 },
  "glm-5.2": { reasoning: true, thinkingFormat: "zai", thinkingCanDisable: false, contextWindow: 1000000, maxOutput: 131072 },

  // DeepSeek models
  "deepseek-chat": { vision: false, reasoning: true, thinkingFormat: "deepseek", contextWindow: 128000, maxOutput: 64000 },
  "deepseek-reasoner": { vision: false, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 128000, maxOutput: 64000 },
  "deepseek-r1": { vision: false, reasoning: true, thinkingFormat: "deepseek", thinkingCanDisable: false, contextWindow: 128000, maxOutput: 64000 },
  "deepseek-v4.1-flash": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
  "deepseek-v4-1-flash": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
  "deepseek-v4-flash-vision-exp": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 },
  "deepseek-flash": { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 128000, maxOutput: 64000 },

  // Kimi
  "kimi-k3": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 1048576, maxOutput: 131072 },
  "kimi-for-coding": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 },
  "kimi-k2.7-code": { vision: true, videoInput: true, reasoning: true, thinkingFormat: "kimi", thinkingCanDisable: false, contextWindow: 262144, maxOutput: 65536 },

  // Amazon Ergo & Nova
  "ergo-1.0": { vision: false, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
  "ergo-1-0": { vision: false, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 131072 },
  "nova-2-pro": { vision: true, pdf: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 64000 },
  "nova-2-lite": { vision: true, pdf: true, videoInput: true, reasoning: true, thinkingFormat: "openai", contextWindow: 1000000, maxOutput: 64000 },
  "nova-premier": { vision: true, pdf: true, videoInput: true, reasoning: false, contextWindow: 1000000, maxOutput: 10000 },
  "nova-pro": { vision: true, pdf: true, videoInput: true, reasoning: false, contextWindow: 300000, maxOutput: 10000 },
  "nova-lite": { vision: true, pdf: true, videoInput: true, reasoning: false, contextWindow: 300000, maxOutput: 10000 },
  "nova-micro": { vision: false, pdf: false, videoInput: false, reasoning: false, contextWindow: 128000, maxOutput: 10000 },

  // OpenAI image generation
  "gpt-image-1": { imageOutput: true, tools: false },
};
