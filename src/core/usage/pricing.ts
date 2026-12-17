// Pricing rates for AI models in $/1M tokens
import { normalizeModelCompareKey } from "../../shared/utils/modelUtils.js";

export interface LongContextPricingRates {
  threshold: number;
  input: number;
  output: number;
  cached: number;
  reasoning?: number;
  cache_creation?: number;
}

export interface ModelPricingRates {
  input: number;
  output: number;
  cached: number;
  reasoning?: number;
  cache_creation?: number;
  longContext?: LongContextPricingRates;
}

export const ZERO_PRICING: ModelPricingRates = {
  input: 0,
  output: 0,
  cached: 0,
  reasoning: 0,
  cache_creation: 0,
};

/**
 * Regex matching common model suffixes:
 * - Dates: 20241022, 2025-02-19
 * - Tiers: xhigh, high, medium, low, extra-low, tiered
 * - Modes / Tags: thinking, reasoning, preview, latest, extended, instruct, chat, turbo, online, search, free, beta, exact, customtools, v1, v2
 */
export const MODEL_SUFFIX_REGEX =
  /[-:_.](xhigh|high|medium|low|extra-low|thinking|reasoning|free|beta|exact|preview|latest|extended|instruct|chat|turbo|online|search|tiered|customtools|v\d+|\d{8}|\d{4}-\d{2}-\d{2})$/i;

/**
 * Extracts normalized candidate model IDs for pricing lookup.
 * Automatically removes:
 * 1. Provider/vendor prefixes (e.g. "anthropic/claude-3-5-sonnet" -> "claude-3-5-sonnet")
 * 2. Bracket tags (e.g. "[1m]")
 * 3. Iterative suffixes (dates like -20241022, tiers like -high, modes like -thinking)
 * 4. Generates dot vs dash version aliases (e.g. claude-3-5-sonnet <-> claude-3.5-sonnet)
 */
export function extractModelPricingCandidates(model: string): string[] {
  if (!model) return [];

  // 1. Strip vendor prefixes
  let clean = model.includes("/") ? model.split("/").pop()! : model;
  clean = clean.trim().toLowerCase();

  // 2. Strip bracket tags like [1m], [2m]
  clean = clean.replace(/\[[^\]]+\]/g, "");

  const candidates: string[] = [];
  if (clean) candidates.push(clean);

  // 3. Iteratively strip recognized suffixes (dates, tiers, modes, tags)
  let base = clean;
  let stripping = true;
  while (stripping) {
    const match = base.match(MODEL_SUFFIX_REGEX);
    if (match && match.index !== undefined && match.index > 0) {
      base = base.slice(0, match.index);
      if (base && !candidates.includes(base)) {
        candidates.push(base);
      }
    } else {
      stripping = false;
    }
  }

  // 4. Dot vs Dash version variants (universal for any model: e.g. k3-1 <-> k3.1, 3-5 <-> 3.5, 4-5 <-> 4.5)
  const variants: string[] = [];
  for (const c of candidates) {
    // Replace dash between numbers with dot: e.g. "kimi-k3-1-pro" -> "kimi-k3.1-pro"
    const dashToDotNum = c.replace(/(\d+)-(\d+)/g, "$1.$2");
    if (dashToDotNum !== c && !candidates.includes(dashToDotNum) && !variants.includes(dashToDotNum)) {
      variants.push(dashToDotNum);
    }

    // Replace dot between numbers with dash: e.g. "kimi-k3.1-pro" -> "kimi-k3-1-pro"
    const dotToDashNum = c.replace(/(\d+)\.(\d+)/g, "$1-$2");
    if (dotToDashNum !== c && !candidates.includes(dotToDashNum) && !variants.includes(dotToDashNum)) {
      variants.push(dotToDashNum);
    }

    // Claude specific pattern variants (claude-(opus|sonnet|haiku)-X-Y)
    const dot2 = c.replace(/claude-(opus|sonnet|haiku)-(\d+)-(\d+)/g, "claude-$1-$2.$3");
    if (dot2 !== c && !candidates.includes(dot2) && !variants.includes(dot2)) variants.push(dot2);

    const dash2 = c.replace(/claude-(opus|sonnet|haiku)-(\d+)\.(\d+)/g, "claude-$1-$2-$3");
    if (dash2 !== c && !candidates.includes(dash2) && !variants.includes(dash2)) variants.push(dash2);

    // Also strip single-word brand prefixes (e.g. "kimi-k3.1-pro" -> "k3.1-pro")
    if (c.includes("-")) {
      const parts = c.split("-");
      if (parts.length > 1) {
        const withoutPrefix = parts.slice(1).join("-");
        if (withoutPrefix && !candidates.includes(withoutPrefix) && !variants.includes(withoutPrefix)) {
          variants.push(withoutPrefix);
        }
      }
    }
  }

  return [...candidates, ...variants];
}

export const FREE_MODEL_NAMESPACES = ["cline-free/", "free/", "local/"];

export function isFreeModel(model?: string): boolean {
  if (!model) return false;
  const lower = model.toLowerCase();
  return FREE_MODEL_NAMESPACES.some((ns) => lower.startsWith(ns));
}

export const MODEL_PRICING: Record<string, ModelPricingRates> = {
  // === Anthropic / Claude ===
  "claude-fable-5.2":             { input: 8.00,  output: 40.00, cached: 0.20,  reasoning: 40.00,  cache_creation: 10.00 },
  "claude-fable-5-2":             { input: 8.00,  output: 40.00, cached: 0.20,  reasoning: 40.00,  cache_creation: 10.00 },
  "claude-fable-5.1":             { input: 10.00, output: 50.00, cached: 1.00,  reasoning: 50.00,  cache_creation: 12.50 },
  "claude-fable-5":               { input: 10.00, output: 50.00, cached: 1.00,  reasoning: 50.00,  cache_creation: 12.50 },
  "claude-mythos-5.1":            { input: 10.00, output: 50.00, cached: 1.00,  reasoning: 50.00,  cache_creation: 12.50 },
  "claude-mythos-5":              { input: 10.00, output: 50.00, cached: 1.00,  reasoning: 50.00,  cache_creation: 12.50 },
  "claude-opus-5.5":              { input: 4.00,  output: 20.00, cached: 0.40,  reasoning: 20.00,  cache_creation: 5.00  },
  "claude-opus-5":                { input: 5.00,  output: 25.00, cached: 0.50,  reasoning: 25.00,  cache_creation: 6.25  },
  "claude-opus-4-6":              { input: 5.00,  output: 25.00, cached: 0.50,  reasoning: 25.00,  cache_creation: 6.25  },
  "claude-opus-4.5":              { input: 5.00,  output: 25.00, cached: 0.50,  reasoning: 25.00,  cache_creation: 6.25  },
  "claude-opus-4.1":              { input: 15.00, output: 75.00, cached: 1.50,  reasoning: 75.00,  cache_creation: 18.75 },
  "claude-opus-4":                { input: 15.00, output: 25.00, cached: 7.50,  reasoning: 112.50, cache_creation: 15.00 },
  "claude-sonnet-5.5":            { input: 2.00,  output: 10.00, cached: 0.20,  reasoning: 10.00,  cache_creation: 2.50  },
  "claude-sonnet-5":              { input: 2.00,  output: 10.00, cached: 0.20,  reasoning: 10.00,  cache_creation: 2.50  },
  "claude-sonnet-4-6":            { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.75  },
  "claude-sonnet-4.5":            { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.75  },
  "claude-sonnet-4":              { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.75  },
  "claude-haiku-5.5":             { input: 0.10,  output: 0.50,  cached: 0.01,  reasoning: 0.50,   cache_creation: 0.125 },
  "claude-haiku-4.5":             { input: 1.00,  output: 5.00,  cached: 0.10,  reasoning: 5.00,   cache_creation: 1.25  },
  "claude-3.7-sonnet":            { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.75  },
  "claude-3-7-sonnet":            { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.75  },
  "claude-3.5-sonnet":            { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.75  },
  "claude-3-5-sonnet":            { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.75  },
  "claude-3.5-haiku":             { input: 0.80,  output: 4.00,  cached: 0.08,  reasoning: 4.00,   cache_creation: 1.00  },
  "claude-3-5-haiku":             { input: 0.80,  output: 4.00,  cached: 0.08,  reasoning: 4.00,   cache_creation: 1.00  },
  "claude-3-opus":                { input: 15.00, output: 75.00, cached: 1.50,  reasoning: 75.00,  cache_creation: 18.75 },
  "claude-3-haiku":               { input: 0.25,  output: 1.25,  cached: 0.025, reasoning: 1.25,   cache_creation: 0.3125 },

  // === OpenAI / GPT (per https://developers.openai.com/api/docs/pricing) ===
  "gpt-6.3-astra":                { input: 8.00,  output: 40.00,  cached: 0.40,  reasoning: 40.00,  cache_creation: 10.00  },
  "gpt-6.2-astra":                { input: 8.00,  output: 40.00,  cached: 0.40,  reasoning: 40.00,  cache_creation: 10.00  },
  "gpt-6.2-astra-law":            { input: 8.00,  output: 40.00,  cached: 0.40,  reasoning: 40.00,  cache_creation: 10.00  },
  "gpt-6.2-astra-healthcare":     { input: 8.00,  output: 40.00,  cached: 0.40,  reasoning: 40.00,  cache_creation: 10.00  },
  "gpt-6.2-sol":                  { input: 2.00,  output: 10.00,  cached: 0.10,  reasoning: 10.00,  cache_creation: 2.50   },
  "gpt-6.2-sol-healthcare":       { input: 2.00,  output: 10.00,  cached: 0.10,  reasoning: 10.00,  cache_creation: 2.50   },
  "gpt-6.1-sol":                  { input: 2.00,  output: 10.00,  cached: 0.10,  reasoning: 10.00,  cache_creation: 2.50   },
  "gpt-6.1-sol-healthcare":       { input: 2.00,  output: 10.00,  cached: 0.10,  reasoning: 10.00,  cache_creation: 2.00   },
  "gpt-6.1-terra":                { input: 1.00,  output: 5.00,   cached: 0.05,  reasoning: 5.00,   cache_creation: 1.25   },
  "gpt-6-astra":                  { input: 10.00, output: 50.00,  cached: 1.00,  reasoning: 50.00,  cache_creation: 12.50  },
  "gpt-6-astra-law":              { input: 10.00, output: 50.00,  cached: 1.00,  reasoning: 50.00,  cache_creation: 10.00  },
  "gpt-6-astra-healthcare":       { input: 10.00, output: 50.00,  cached: 1.00,  reasoning: 50.00,  cache_creation: 10.00  },
  "gpt-6-sol":                    { input: 2.00,  output: 10.00,  cached: 0.20,  reasoning: 10.00,  cache_creation: 2.50   },
  "gpt-6-luna":                   { input: 0.10,  output: 0.50,   cached: 0.01,  reasoning: 0.50,   cache_creation: 0.125  },
  "gpt-6-cyber":                  { input: 20.00, output: 100.00, cached: 2.00,  reasoning: 100.00, cache_creation: 25.00  },
  "gpt-6-rosalind":               { input: 10.00, output: 50.00,  cached: 1.00,  reasoning: 50.00,  cache_creation: 12.50  },
  "gpt-rosalind-research":        { input: 5.00,  output: 25.00,  cached: 0.50,  reasoning: 25.00,  cache_creation: 5.00   },
  "gpt-rosalind-discovery":       { input: 5.00,  output: 25.00,  cached: 0.50,  reasoning: 25.00,  cache_creation: 5.00   },
  "gpt-5.6-sol":                  { input: 5.00,  output: 30.00,  cached: 0.50,  reasoning: 30.00,  cache_creation: 6.25   },
  "gpt-5.6-terra":                { input: 2.00,  output: 12.00,  cached: 0.20,  reasoning: 12.00,  cache_creation: 2.50   },
  "gpt-5.6-luna":                 { input: 0.20,  output: 1.20,   cached: 0.02,  reasoning: 1.20,   cache_creation: 0.25   },
  "gpt-5.6-cyber":                { input: 12.50, output: 75.00,  cached: 1.25,  reasoning: 75.00,  cache_creation: 15.625 },
  "gpt-5.6":                      { input: 2.50,  output: 15.00,  cached: 0.25,  reasoning: 15.00,  cache_creation: 2.50   },
  "gpt-5.5":                      { input: 5.00,  output: 30.00,  cached: 0.50,  reasoning: 30.00,  cache_creation: 5.00   },
  "gpt-5.5-pro":                  { input: 30.00, output: 180.00, cached: 0,     reasoning: 180.00, cache_creation: 30.00  },
  "gpt-5.5-cyber-preview":        { input: 12.50, output: 75.00,  cached: 1.25,  reasoning: 75.00,  cache_creation: 12.50  },
  "gpt-5.4":                      { input: 2.50,  output: 15.00,  cached: 0.25,  reasoning: 15.00,  cache_creation: 2.50   },
  "gpt-5.4-pro":                  { input: 30.00, output: 180.00, cached: 0,     reasoning: 180.00, cache_creation: 30.00  },
  "gpt-5.4-mini":                 { input: 0.75,  output: 4.50,   cached: 0.075, reasoning: 4.50,   cache_creation: 0.75   },
  "gpt-5.4-nano":                 { input: 0.20,  output: 1.25,   cached: 0.02,  reasoning: 1.25,   cache_creation: 0.20   },
  "gpt-5.3-codex":                { input: 1.75,  output: 14.00,  cached: 0.175, reasoning: 14.00,  cache_creation: 1.75   },
  "gpt-5.3-codex-spark":          { input: 3.00,  output: 12.00,  cached: 0.30,  reasoning: 12.00,  cache_creation: 3.00   },
  "gpt-5.2":                      { input: 1.75,  output: 14.00,  cached: 0.175, reasoning: 14.00,  cache_creation: 1.75   },
  "gpt-5.2-pro":                  { input: 21.00, output: 168.00, cached: 0,     reasoning: 168.00, cache_creation: 21.00  },
  "gpt-5.2-codex":                { input: 1.75,  output: 14.00,  cached: 0.175, reasoning: 14.00,  cache_creation: 1.75   },
  "gpt-5.1":                      { input: 1.25,  output: 10.00,  cached: 0.125, reasoning: 10.00,  cache_creation: 1.25   },
  "gpt-5.1-codex":                { input: 1.25,  output: 10.00,  cached: 0.125, reasoning: 10.00,  cache_creation: 1.25   },
  "gpt-5.1-codex-mini":           { input: 1.50,  output: 6.00,   cached: 0.75,  reasoning: 9.00,   cache_creation: 1.50   },
  "gpt-5":                        { input: 1.25,  output: 10.00,  cached: 0.125, reasoning: 10.00,  cache_creation: 1.25   },
  "gpt-5-mini":                   { input: 0.25,  output: 2.00,   cached: 0.025, reasoning: 2.00,   cache_creation: 0.25   },
  "gpt-5-nano":                   { input: 0.05,  output: 0.40,   cached: 0.005, reasoning: 0.40,   cache_creation: 0.05   },
  "gpt-5-pro":                    { input: 15.00, output: 120.00, cached: 0,     reasoning: 120.00, cache_creation: 15.00  },
  "gpt-5-codex":                  { input: 1.25,  output: 10.00,  cached: 0.125, reasoning: 10.00,  cache_creation: 1.25   },
  "gpt-5-search-api":             { input: 1.25,  output: 10.00,  cached: 0.125, reasoning: 10.00,  cache_creation: 1.25   },
  "gpt-4.1":                      { input: 2.00,  output: 8.00,   cached: 0.50,  reasoning: 8.00,   cache_creation: 2.00   },
  "gpt-4.1-mini":                 { input: 0.40,  output: 1.60,   cached: 0.10,  reasoning: 1.60,   cache_creation: 0.40   },
  "gpt-4.1-nano":                 { input: 0.10,  output: 0.40,   cached: 0.025, reasoning: 0.40,   cache_creation: 0.10   },
  "gpt-4o":                       { input: 2.50,  output: 10.00,  cached: 1.25,  reasoning: 15.00,  cache_creation: 2.50   },
  "gpt-4o-mini":                  { input: 0.15,  output: 0.60,   cached: 0.075, reasoning: 0.90,   cache_creation: 0.15   },
  "o1":                           { input: 15.00, output: 60.00,  cached: 7.50,  reasoning: 90.00,  cache_creation: 15.00  },
  "o1-mini":                      { input: 3.00,  output: 12.00,  cached: 1.50,  reasoning: 18.00,  cache_creation: 3.00   },
  "o3":                           { input: 2.00,  output: 8.00,   cached: 0.50,  reasoning: 8.00,   cache_creation: 2.00   },
  "o3-pro":                       { input: 20.00, output: 80.00,  cached: 0,     reasoning: 80.00,  cache_creation: 20.00  },
  "o3-mini":                      { input: 1.10,  output: 4.40,   cached: 0.55,  reasoning: 4.40,   cache_creation: 1.10   },
  "o4-mini":                      { input: 1.10,  output: 4.40,   cached: 0.275, reasoning: 4.40,   cache_creation: 1.10   },
  "chat-latest":                  { input: 5.00,  output: 30.00,  cached: 0.50,  reasoning: 30.00,  cache_creation: 5.00   },
  "text-embedding-3-small":       { input: 0.02,  output: 0,      cached: 0,     reasoning: 0,      cache_creation: 0      },
  "text-embedding-3-large":       { input: 0.13,  output: 0,      cached: 0,     reasoning: 0,      cache_creation: 0      },
  "text-embedding-ada-002":       { input: 0.10,  output: 0,      cached: 0,     reasoning: 0,      cache_creation: 0      },
  "omni-moderation-latest":       { input: 0,     output: 0,      cached: 0,     reasoning: 0,      cache_creation: 0      },

  // === Google / Gemini (effective Dec 1, 2026 per https://aistudio.google.com/docs/pricing) ===
  "gemini-2.5-pro":               { input: 0.75,  output: 3.75,  cached: 0.075, reasoning: 3.75,   cache_creation: 0.75  }, // Auto-routes to gemini-3.8-flash starting Dec 1, 2026
  "gemini-2.5-flash":             { input: 0.30,  output: 2.50,  cached: 0.03,  reasoning: 2.50,   cache_creation: 0.30  }, // Auto-routes to gemini-3.5-flash-lite starting Dec 1, 2026
  "gemini-2.5-flash-lite":        { input: 0.10,  output: 0.40,  cached: 0.01,  reasoning: 0.40,   cache_creation: 0.10  },
  "gemini-3-flash":               { input: 0.50,  output: 3.00,  cached: 0.05,  reasoning: 3.00,   cache_creation: 0.50  },
  "gemini-3-pro":                 { input: 2.00,  output: 12.00, cached: 0.20,  reasoning: 12.00,  cache_creation: 2.00  },
  "gemini-3-pro-image":           { input: 2.00,  output: 12.00, cached: 0.20,  reasoning: 12.00,  cache_creation: 2.00  },
  "gemini-3.1-pro":               { input: 2.00,  output: 12.00, cached: 0.20,  reasoning: 12.00,  cache_creation: 2.00  },
  "gemini-3.1-flash-lite":        { input: 0.25,  output: 1.50,  cached: 0.025, reasoning: 1.50,   cache_creation: 0.25  },
  "gemini-3.1-flash-image":       { input: 0.50,  output: 3.00,  cached: 0.05,  reasoning: 3.00,   cache_creation: 0.50  },
  "gemini-3.5-flash-lite":        { input: 0.30,  output: 2.50,  cached: 0.03,  reasoning: 2.50,   cache_creation: 0.30  },
  "gemini-3.6-flash":             { input: 0.75,  output: 3.75,  cached: 0.075, reasoning: 3.75,   cache_creation: 0.75  }, // $0.75/$3.75 through Dec 31, 2026 ($1.50/$7.50 starting Jan 1, 2027)
  "gemini-3.7-flash":             { input: 0.75,  output: 3.75,  cached: 0.075, reasoning: 3.75,   cache_creation: 0.75  },
  "gemini-3.8-flash":             { input: 0.75,  output: 3.75,  cached: 0.075, reasoning: 3.75,   cache_creation: 0.75  }, // $0.75/$3.75 through Dec 31, 2026 ($1.50/$7.50 starting Jan 1, 2027)
  "gemini-4-argon":               { input: 4.00,  output: 20.00, cached: 0.20,  reasoning: 20.00,  cache_creation: 4.00  }, // Starting Dec 1, 2026 (was $2.00/$10.00/$0.10)
  "gemini-4-carbon":              { input: 4.00,  output: 20.00, cached: 0.20,  reasoning: 20.00,  cache_creation: 4.00  }, // Starting Dec 1, 2026 (was $2.00/$10.00/$0.10)
  "gemini-4-hydrogen":            { input: 1.50,  output: 7.50,  cached: 0.075, reasoning: 7.50,   cache_creation: 1.50  },
  "gemini-4-neon":                { input: 3.00,  output: 15.00, cached: 0.15,  reasoning: 15.00,  cache_creation: 3.00  },
  "gemini-embedding-2":           { input: 0.20,  output: 0,     cached: 0,     reasoning: 0,      cache_creation: 0     },
  "gemini-embedding-001":         { input: 0.15,  output: 0,     cached: 0,     reasoning: 0,      cache_creation: 0     },

  // === Kiro Auto ===
  // Estimated credit-equivalent rate. Kiro does not publish a token price for Auto;
  // a reported metering credit count is converted separately and overrides this rate.
  "auto":                            { input: 0.55, output: 2.20, cached: 0.055, reasoning: 2.20, cache_creation: 0.55 },

  // === DeepSeek ===
  "deepseek-chat":                { input: 0.14,  output: 0.28,  cached: 0.014, reasoning: 0.28,   cache_creation: 0.14  },
  "deepseek-reasoner":            { input: 0.55,  output: 2.19,  cached: 0.14,  reasoning: 2.19,   cache_creation: 0.55  },
  "deepseek-r1":                  { input: 0.55,  output: 2.19,  cached: 0.14,  reasoning: 2.19,   cache_creation: 0.55  },
  "deepseek-v3":                  { input: 0.14,  output: 0.28,  cached: 0.014, reasoning: 0.28,   cache_creation: 0.14  },
  "deepseek-v4.1-flash":          { input: 0.14,  output: 0.28,  cached: 0.014, reasoning: 0.28,   cache_creation: 0.14  },
  "deepseek-v4-pro":              { input: 0.66,  output: 1.98,  cached: 0.066, reasoning: 1.98,   cache_creation: 0.66  },

  // === Qwen ===
  "qwen-turbo":                   { input: 0.05,  output: 0.20,  cached: 0.01,  reasoning: 0.20,   cache_creation: 0.05  },
  "qwen-2.5-coder-32b":           { input: 0.07,  output: 0.20,  cached: 0.01,  reasoning: 0.20,   cache_creation: 0.07  },
  "qwen-2.5-coder-7b":            { input: 0.03,  output: 0.10,  cached: 0.005, reasoning: 0.10,   cache_creation: 0.03  },
  "qwen-coder-plus":              { input: 0.40,  output: 1.20,  cached: 0.10,  reasoning: 1.20,   cache_creation: 0.40  },
  "qwen-plus":                    { input: 0.40,  output: 1.20,  cached: 0.10,  reasoning: 1.20,   cache_creation: 0.40  },
  "qwen3.7-plus":                 { input: 0.40,  output: 1.60,  cached: 0.10,  reasoning: 1.60,   cache_creation: 0.40  },
  "qwen-max":                     { input: 1.60,  output: 6.40,  cached: 0.40,  reasoning: 6.40,   cache_creation: 1.60  },
  "qwen3.8-max":                  { input: 2.00,  output: 6.00,  cached: 0.40,  reasoning: 6.00,   cache_creation: 2.00  },

  // === Xiaomi MiMo (per https://mimo.mi.com/docs/en-US/price/pay-as-you-go) ===
  "mimo-v2.6-pro-ultraspeed":     { input: 4.35,  output: 8.7,   cached: 0.036,  reasoning: 8.7,   cache_creation: 4.35  },
  "mimo-v2.6-pro":                { input: 0.435, output: 0.87,  cached: 0.0036, reasoning: 0.87,  cache_creation: 0.435 },
  "mimo-v2.6-flash":              { input: 0.14,  output: 0.28,  cached: 0.0028, reasoning: 0.28,  cache_creation: 0.14  },
  "mimo-v2.5":                    { input: 0.14,  output: 0.28,  cached: 0.0028, reasoning: 0.28,  cache_creation: 0.14  },
  "mimo-v2":                      { input: 0.14,  output: 0.28,  cached: 0.0028, reasoning: 0.28,  cache_creation: 0.14  },

  // === Kimi (Moonshot AI / Kimi for Coding) ===
  "k3.1-pro":                     { input: 2.00,  output: 10.00, cached: 0.20,  reasoning: 10.00,  cache_creation: 2.00  },
  "kimi-k3.1-pro":                { input: 2.00,  output: 10.00, cached: 0.20,  reasoning: 10.00,  cache_creation: 2.00  },
  "k3.1-pro-highspeed":           { input: 4.00,  output: 20.00, cached: 0.20,  reasoning: 20.00,  cache_creation: 4.00  },
  "kimi-k3.1-pro-highspeed":      { input: 4.00,  output: 20.00, cached: 0.20,  reasoning: 20.00,  cache_creation: 4.00  },
  "k3":                           { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.00  },
  "kimi-k3":                      { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.00  },
  "kimi-for-coding":              { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.00  },
  "kimi-for-coding-highspeed":    { input: 4.00,  output: 20.00, cached: 0.20,  reasoning: 20.00,  cache_creation: 4.00  },
  "kimi-k2.7-code":               { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.00  },
  "kimi-k2.6":                    { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.00  },
  "kimi-k2.5":                    { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.00  },

  // === MiniMax ===
  "minimax-m3":                   { input: 0.30,  output: 1.20,  cached: 0.06,  reasoning: 1.20,   cache_creation: 0.30  },
  "minimax-m3.1-flash":           { input: 0.15,  output: 0.60,  cached: 0.03,  reasoning: 0.60,   cache_creation: 0.15  },
  "minimax-m2.7":                 { input: 0.30,  output: 1.20,  cached: 0.06,  reasoning: 1.20,   cache_creation: 0.30  },
  "minimax-m2.5":                 { input: 0.30,  output: 1.20,  cached: 0.06,  reasoning: 1.20,   cache_creation: 0.30  },
  "minimax-m2.1":                 { input: 0.20,  output: 1.10,  cached: 0.04,  reasoning: 1.10,   cache_creation: 0.20  },
  "minimax-text-01":              { input: 0.20,  output: 1.10,  cached: 0.04,  reasoning: 1.10,   cache_creation: 0.20  },

  // === Amazon (Ergo & Nova) ===
  "ergo-1.0":                     { input: 1.00,  output: 3.00,  cached: 0.03,    reasoning: 3.00,  cache_creation: 1.25 },
  "nova-2-pro":                   { input: 1.25,  output: 10.00, cached: 0.3125,  reasoning: 10.00, cache_creation: 0    },
  "nova-2-lite":                  { input: 0.30,  output: 2.50,  cached: 0.075,   reasoning: 2.50,  cache_creation: 0    },
  "nova-premier":                 { input: 2.50,  output: 12.50, cached: 0.625,   reasoning: 12.50, cache_creation: 0    },
  "nova-pro":                     { input: 0.80,  output: 3.20,  cached: 0.20,    reasoning: 3.20,  cache_creation: 0    },
  "nova-lite":                    { input: 0.06,  output: 0.24,  cached: 0.015,   reasoning: 0.24,  cache_creation: 0    },
  "nova-micro":                   { input: 0.035, output: 0.14,  cached: 0.00875, reasoning: 0.14,  cache_creation: 0    },

  // === xAI / Grok (long-context kicks in at 200k+ prompt tokens; us.api.x.ai/v1 = 1.1x; priority = 2x) ===
  // Media API (non-token): Image 2.0 ($0.01/input img, from $0.04/gen img); Video 1.5 ($0.01/input img, from $0.08/s); Video 1.5 Lite ($0.01/input img, from $0.02/s)
  "grok-4.7":                     { input: 2.00, output: 6.00,  cached: 0.50, reasoning: 6.00,  cache_creation: 2.00, longContext: { threshold: 200_000, input: 4.00, output: 12.00, cached: 1.00, reasoning: 12.00, cache_creation: 4.00 } },
  "grok-4.7-fast":                { input: 4.00, output: 12.00, cached: 1.00, reasoning: 12.00, cache_creation: 4.00, longContext: { threshold: 200_000, input: 6.00, output: 18.00, cached: 1.50, reasoning: 18.00, cache_creation: 6.00 } },
  "grok-4.6":                     { input: 2.00, output: 6.00,  cached: 0.50, reasoning: 6.00,  cache_creation: 2.00, longContext: { threshold: 200_000, input: 4.00, output: 12.00, cached: 1.00, reasoning: 12.00, cache_creation: 4.00 } },
  "grok-4.5":                     { input: 2.00, output: 6.00,  cached: 0.30, reasoning: 6.00,  cache_creation: 2.00, longContext: { threshold: 200_000, input: 4.00, output: 12.00, cached: 0.60, reasoning: 12.00, cache_creation: 4.00 } },
  "grok-4.3":                     { input: 1.25, output: 2.50,  cached: 0.20, reasoning: 2.50,  cache_creation: 1.25, longContext: { threshold: 200_000, input: 2.50, output: 5.00,  cached: 0.40, reasoning: 5.00,  cache_creation: 2.50 } },
  "grok-4.20":                    { input: 1.25, output: 2.50,  cached: 0.20, reasoning: 2.50,  cache_creation: 1.25, longContext: { threshold: 200_000, input: 2.50, output: 5.00,  cached: 0.40, reasoning: 5.00,  cache_creation: 2.50 } },
  "grok-build-0.1":               { input: 1.00, output: 2.00,  cached: 0.20, reasoning: 2.00,  cache_creation: 1.00 },
  "grok-build":                   { input: 1.00, output: 2.00,  cached: 0.20, reasoning: 2.00,  cache_creation: 1.00 },
};

export const PATTERN_PRICING: Array<{ pattern: RegExp; pricing: ModelPricingRates }> = [
  { pattern: /grok-4[.-]7.*fast/i,         pricing: { input: 4.00, output: 12.00, cached: 1.00, reasoning: 12.00, cache_creation: 4.00, longContext: { threshold: 200_000, input: 6.00, output: 18.00, cached: 1.50, reasoning: 18.00, cache_creation: 6.00 } } },
  { pattern: /grok-4[.-]7/i,               pricing: { input: 2.00, output: 6.00,  cached: 0.50, reasoning: 6.00,  cache_creation: 2.00, longContext: { threshold: 200_000, input: 4.00, output: 12.00, cached: 1.00, reasoning: 12.00, cache_creation: 4.00 } } },
  { pattern: /grok-4[.-]6/i,               pricing: { input: 2.00, output: 6.00,  cached: 0.50, reasoning: 6.00,  cache_creation: 2.00, longContext: { threshold: 200_000, input: 4.00, output: 12.00, cached: 1.00, reasoning: 12.00, cache_creation: 4.00 } } },
  { pattern: /grok-4[.-]5/i,               pricing: { input: 2.00, output: 6.00,  cached: 0.30, reasoning: 6.00,  cache_creation: 2.00, longContext: { threshold: 200_000, input: 4.00, output: 12.00, cached: 0.60, reasoning: 12.00, cache_creation: 4.00 } } },
  { pattern: /grok-4[.-](3|20)/i,          pricing: { input: 1.25, output: 2.50,  cached: 0.20, reasoning: 2.50,  cache_creation: 1.25, longContext: { threshold: 200_000, input: 2.50, output: 5.00,  cached: 0.40, reasoning: 5.00,  cache_creation: 2.50 } } },
  { pattern: /grok-build/i,                pricing: { input: 1.00, output: 2.00,  cached: 0.20, reasoning: 2.00,  cache_creation: 1.00 } },
  { pattern: /(?:^|[/.:-])ergo(?:[.-]1(?:[.-]0)?)?(?:$|[/.:-])/i, pricing: { input: 1.00,  output: 3.00,  cached: 0.03,    reasoning: 3.00,  cache_creation: 1.25 } },
  { pattern: /(?:^|[/.:-])nova-2[.-]pro/i,                          pricing: { input: 1.25,  output: 10.00, cached: 0.3125,  reasoning: 10.00, cache_creation: 0    } },
  { pattern: /(?:^|[/.:-])nova-2[.-]lite/i,                         pricing: { input: 0.30,  output: 2.50,  cached: 0.075,   reasoning: 2.50,  cache_creation: 0    } },
  { pattern: /(?:^|[/.:-])nova-premier/i,                           pricing: { input: 2.50,  output: 12.50, cached: 0.625,   reasoning: 12.50, cache_creation: 0    } },
  { pattern: /(?:^|[/.:-])nova-pro/i,                               pricing: { input: 0.80,  output: 3.20,  cached: 0.20,    reasoning: 3.20,  cache_creation: 0    } },
  { pattern: /(?:^|[/.:-])nova-lite/i,                              pricing: { input: 0.06,  output: 0.24,  cached: 0.015,   reasoning: 0.24,  cache_creation: 0    } },
  { pattern: /(?:^|[/.:-])nova-micro/i,                             pricing: { input: 0.035, output: 0.14,  cached: 0.00875, reasoning: 0.14,  cache_creation: 0    } },
  { pattern: /minimax.*flash/i,            pricing: { input: 0.15,  output: 0.60,  cached: 0.03,  reasoning: 0.60,   cache_creation: 0.15  } },
  { pattern: /minimax.*(m3|m2\.7|m2\.5)/i, pricing: { input: 0.30,  output: 1.20,  cached: 0.06,  reasoning: 1.20,   cache_creation: 0.30  } },
  { pattern: /minimax/i,                   pricing: { input: 0.30,  output: 1.20,  cached: 0.06,  reasoning: 1.20,   cache_creation: 0.30  } },
  { pattern: /gemini-4-(argon|carbon)/i,   pricing: { input: 4.00,  output: 20.00, cached: 0.20,  reasoning: 20.00,  cache_creation: 4.00  } },
  { pattern: /(argon|carbon)/i,            pricing: { input: 4.00,  output: 20.00, cached: 0.20,  reasoning: 20.00,  cache_creation: 4.00  } },
  { pattern: /gemini-4-neon/i,             pricing: { input: 3.00,  output: 15.00, cached: 0.15,  reasoning: 15.00,  cache_creation: 3.00  } },
  { pattern: /neon/i,                      pricing: { input: 3.00,  output: 15.00, cached: 0.15,  reasoning: 15.00,  cache_creation: 3.00  } },
  { pattern: /gemini-4-hydrogen/i,         pricing: { input: 1.50,  output: 7.50,  cached: 0.075, reasoning: 7.50,   cache_creation: 1.50  } },
  { pattern: /hydrogen/i,                  pricing: { input: 1.50,  output: 7.50,  cached: 0.075, reasoning: 7.50,   cache_creation: 1.50  } },
  { pattern: /k3[.-]1.*highspeed/i,        pricing: { input: 4.00,  output: 20.00, cached: 0.20,  reasoning: 20.00,  cache_creation: 4.00  } },
  { pattern: /kimi.*highspeed/i,           pricing: { input: 4.00,  output: 20.00, cached: 0.20,  reasoning: 20.00,  cache_creation: 4.00  } },
  { pattern: /k3[.-]1/i,                   pricing: { input: 2.00,  output: 10.00, cached: 0.20,  reasoning: 10.00,  cache_creation: 2.00  } },
  { pattern: /kimi.*k3[.-]1/i,             pricing: { input: 2.00,  output: 10.00, cached: 0.20,  reasoning: 10.00,  cache_creation: 2.00  } },
  { pattern: /kimi.*k3/i,                  pricing: { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.00  } },
  { pattern: /^k3$/i,                      pricing: { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.00  } },
  { pattern: /kimi/i,                      pricing: { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.00  } },
  { pattern: /moonshot/i,                  pricing: { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.00  } },
  { pattern: /mimo.*ultraspeed/i,          pricing: { input: 4.35,  output: 8.7,   cached: 0.036,  reasoning: 8.7,  cache_creation: 4.35  } },
  { pattern: /mimo.*pro/i,                 pricing: { input: 0.435, output: 0.87,  cached: 0.0036, reasoning: 0.87, cache_creation: 0.435 } },
  { pattern: /mimo/i,                      pricing: { input: 0.14,  output: 0.28,  cached: 0.0028, reasoning: 0.28,  cache_creation: 0.14  } },
  { pattern: /claude-.*(fable|mythos)/i,   pricing: { input: 10.00, output: 50.00, cached: 1.00,  reasoning: 50.00,  cache_creation: 12.50 } },
  { pattern: /claude-.*opus-5[.-]5/i,      pricing: { input: 4.00,  output: 20.00, cached: 0.40,  reasoning: 20.00,  cache_creation: 5.00  } },
  { pattern: /claude-.*opus/i,             pricing: { input: 5.00,  output: 25.00, cached: 0.50,  reasoning: 25.00,  cache_creation: 6.25  } },
  { pattern: /claude-.*sonnet-5/i,         pricing: { input: 2.00,  output: 10.00, cached: 0.20,  reasoning: 10.00,  cache_creation: 2.50  } },
  { pattern: /claude-.*sonnet/i,           pricing: { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.75  } },
  { pattern: /claude-.*haiku-5[.-]5/i,     pricing: { input: 0.10, output: 0.50, cached: 0.01,  reasoning: 0.50,   cache_creation: 0.125 } },
  { pattern: /claude-.*haiku/i,            pricing: { input: 0.80,  output: 4.00,  cached: 0.08,  reasoning: 4.00,   cache_creation: 1.00  } },
  { pattern: /claude/i,                    pricing: { input: 3.00,  output: 15.00, cached: 0.30,  reasoning: 15.00,  cache_creation: 3.75  } },
  { pattern: /gemini-3[.-](8|7|6)-flash/i, pricing: { input: 0.75,  output: 3.75,  cached: 0.075, reasoning: 3.75,   cache_creation: 0.75  } },
  { pattern: /gemini-3[.-]5-flash-lite/i,  pricing: { input: 0.30,  output: 2.50,  cached: 0.03,  reasoning: 2.50,   cache_creation: 0.30  } },
  { pattern: /gemini-3[.-]1-flash-lite/i,  pricing: { input: 0.25,  output: 1.50,  cached: 0.025, reasoning: 1.50,   cache_creation: 0.25  } },
  { pattern: /gemini-3[.-]1-flash-image/i, pricing: { input: 0.50, output: 3.00,  cached: 0.05,  reasoning: 3.00,   cache_creation: 0.50  } },
  { pattern: /gemini-3[.-]1-pro/i,         pricing: { input: 2.00,  output: 12.00, cached: 0.20,  reasoning: 12.00,  cache_creation: 2.00  } },
  { pattern: /gemini-3-flash/i,            pricing: { input: 0.50,  output: 3.00,  cached: 0.05,  reasoning: 3.00,   cache_creation: 0.50  } },
  { pattern: /gemini-2[.-]5-pro/i,         pricing: { input: 0.75,  output: 3.75,  cached: 0.075, reasoning: 3.75,   cache_creation: 0.75  } },
  { pattern: /gemini-2[.-]5-flash-lite/i,  pricing: { input: 0.10, output: 0.40,  cached: 0.01,  reasoning: 0.40,   cache_creation: 0.10  } },
  { pattern: /gemini-2[.-]5-flash/i,       pricing: { input: 0.30,  output: 2.50,  cached: 0.03,  reasoning: 2.50,   cache_creation: 0.30  } },
  { pattern: /gemini-embedding-2/i,        pricing: { input: 0.20,  output: 0,     cached: 0,     reasoning: 0,      cache_creation: 0     } },
  { pattern: /gemini-embedding/i,          pricing: { input: 0.15,  output: 0,     cached: 0,     reasoning: 0,      cache_creation: 0     } },
  { pattern: /gemini-.*flash/i,            pricing: { input: 0.30,  output: 2.50,  cached: 0.03,  reasoning: 2.50,   cache_creation: 0.30  } },
  { pattern: /gemini-.*pro/i,              pricing: { input: 2.00,  output: 12.00, cached: 0.20,  reasoning: 12.00,  cache_creation: 2.00  } },
  { pattern: /gemini/i,                    pricing: { input: 0.50,  output: 3.00,  cached: 0.05,  reasoning: 3.00,   cache_creation: 0.50  } },
  { pattern: /deepseek.*v4.*pro/i,         pricing: { input: 0.66,  output: 1.98,  cached: 0.066, reasoning: 1.98,   cache_creation: 0.66  } },
  { pattern: /deepseek.*v4/i,              pricing: { input: 0.14,  output: 0.28,  cached: 0.014, reasoning: 0.28,   cache_creation: 0.14  } },
  { pattern: /deepseek.*reason/i,          pricing: { input: 0.55,  output: 2.19,  cached: 0.14,  reasoning: 2.19,   cache_creation: 0.55  } },
  { pattern: /deepseek/i,                  pricing: { input: 0.14,  output: 0.28,  cached: 0.014, reasoning: 0.28,   cache_creation: 0.14  } },
  { pattern: /gpt-6[.-]3.*astra/i,         pricing: { input: 8.00,  output: 40.00,  cached: 0.40,  reasoning: 40.00,  cache_creation: 10.00  } },
  { pattern: /gpt-6[.-]2.*astra/i,         pricing: { input: 8.00,  output: 40.00,  cached: 0.40,  reasoning: 40.00,  cache_creation: 10.00  } },
  { pattern: /gpt-6[.-]2.*sol/i,           pricing: { input: 2.00,  output: 10.00,  cached: 0.10,  reasoning: 10.00,  cache_creation: 2.50   } },
  { pattern: /gpt-6.*cyber/i,              pricing: { input: 20.00, output: 100.00, cached: 2.00,  reasoning: 100.00, cache_creation: 25.00  } },
  { pattern: /gpt-6.*(astra|rosalind)/i,   pricing: { input: 10.00, output: 50.00, cached: 1.00, reasoning: 50.00, cache_creation: 12.50 } },
  { pattern: /gpt-6[.-]1.*sol/i,           pricing: { input: 2.00,  output: 10.00,  cached: 0.10,  reasoning: 10.00,  cache_creation: 2.50   } },
  { pattern: /gpt-6.*terra/i,              pricing: { input: 1.00,  output: 5.00,   cached: 0.05,  reasoning: 5.00,   cache_creation: 1.25   } },
  { pattern: /gpt-6.*luna/i,               pricing: { input: 0.10,  output: 0.50,   cached: 0.01,  reasoning: 0.50,   cache_creation: 0.125  } },
  { pattern: /gpt-6.*sol/i,                pricing: { input: 2.00,  output: 10.00,  cached: 0.20,  reasoning: 10.00,  cache_creation: 2.50   } },
  { pattern: /gpt-6/i,                     pricing: { input: 2.00,  output: 10.00,  cached: 0.10,  reasoning: 10.00,  cache_creation: 2.50   } },
  { pattern: /gpt-5[.-]6.*cyber/i,         pricing: { input: 12.50, output: 75.00,  cached: 1.25,  reasoning: 75.00,  cache_creation: 15.625 } },
  { pattern: /gpt-5[.-]6.*luna/i,          pricing: { input: 0.20,  output: 1.20,   cached: 0.02,  reasoning: 1.20,   cache_creation: 0.25   } },
  { pattern: /gpt-5[.-]6.*terra/i,         pricing: { input: 2.00,  output: 12.00,  cached: 0.20,  reasoning: 12.00,  cache_creation: 2.50   } },
  { pattern: /gpt-5[.-]6.*sol/i,           pricing: { input: 5.00,  output: 30.00,  cached: 0.50,  reasoning: 30.00,  cache_creation: 6.25   } },
  { pattern: /gpt-5[.-]5.*cyber/i,         pricing: { input: 12.50, output: 75.00,  cached: 1.25,  reasoning: 75.00,  cache_creation: 12.50  } },
  { pattern: /gpt-5[.-]5.*pro/i,           pricing: { input: 30.00, output: 180.00, cached: 0,     reasoning: 180.00, cache_creation: 30.00  } },
  { pattern: /gpt-5[.-]5/i,                pricing: { input: 5.00,  output: 30.00,  cached: 0.50,  reasoning: 30.00,  cache_creation: 5.00   } },
  { pattern: /gpt-5[.-]4.*pro/i,           pricing: { input: 30.00, output: 180.00, cached: 0,     reasoning: 180.00, cache_creation: 30.00  } },
  { pattern: /gpt-5[.-]4.*mini/i,          pricing: { input: 0.75,  output: 4.50,   cached: 0.075, reasoning: 4.50,   cache_creation: 0.75   } },
  { pattern: /gpt-5[.-]4.*nano/i,          pricing: { input: 0.20,  output: 1.25,   cached: 0.02,  reasoning: 1.25,   cache_creation: 0.20   } },
  { pattern: /gpt-5[.-]4/i,                pricing: { input: 2.50,  output: 15.00,  cached: 0.25,  reasoning: 15.00,  cache_creation: 2.50   } },
  { pattern: /gpt-5[.-]2.*pro/i,           pricing: { input: 21.00, output: 168.00, cached: 0,     reasoning: 168.00, cache_creation: 21.00  } },
  { pattern: /gpt-5[.-](2|3)/i,            pricing: { input: 1.75,  output: 14.00,  cached: 0.175, reasoning: 14.00,  cache_creation: 1.75   } },
  { pattern: /gpt-5.*pro/i,                pricing: { input: 15.00, output: 120.00, cached: 0,     reasoning: 120.00, cache_creation: 15.00  } },
  { pattern: /gpt-5.*mini/i,               pricing: { input: 0.25,  output: 2.00,   cached: 0.025, reasoning: 2.00,   cache_creation: 0.25   } },
  { pattern: /gpt-5.*nano/i,               pricing: { input: 0.05,  output: 0.40,   cached: 0.005, reasoning: 0.40,   cache_creation: 0.05   } },
  { pattern: /gpt-5/i,                     pricing: { input: 1.25,  output: 10.00,  cached: 0.125, reasoning: 10.00,  cache_creation: 1.25   } },
  { pattern: /gpt-4[.-]1.*mini/i,          pricing: { input: 0.40,  output: 1.60,   cached: 0.10,  reasoning: 1.60,   cache_creation: 0.40   } },
  { pattern: /gpt-4[.-]1.*nano/i,          pricing: { input: 0.10,  output: 0.40,   cached: 0.025, reasoning: 0.40,   cache_creation: 0.10   } },
  { pattern: /gpt-4[.-]1/i,                pricing: { input: 2.00,  output: 8.00,   cached: 0.50,  reasoning: 8.00,   cache_creation: 2.00   } },
  { pattern: /gpt-4o.*mini/i,              pricing: { input: 0.15,  output: 0.60,   cached: 0.075, reasoning: 0.90,   cache_creation: 0.15   } },
  { pattern: /gpt-4o/i,                    pricing: { input: 2.50,  output: 10.00,  cached: 1.25,  reasoning: 15.00,  cache_creation: 2.50   } },
  { pattern: /gpt-4/i,                     pricing: { input: 2.50,  output: 10.00,  cached: 1.25,  reasoning: 15.00,  cache_creation: 2.50   } },
  { pattern: /gpt-rosalind/i,              pricing: { input: 5.00,  output: 25.00,  cached: 0.50,  reasoning: 25.00,  cache_creation: 5.00   } },
  { pattern: /codex/i,                     pricing: { input: 1.75,  output: 14.00,  cached: 0.175, reasoning: 14.00,  cache_creation: 1.75   } },
  { pattern: /(?:^|[\/-])o1.*mini/i,       pricing: { input: 3.00,  output: 12.00,  cached: 1.50,  reasoning: 18.00,  cache_creation: 3.00   } },
  { pattern: /(?:^|[\/-])o1/i,             pricing: { input: 15.00, output: 60.00,  cached: 7.50,  reasoning: 90.00,  cache_creation: 15.00  } },
  { pattern: /(?:^|[\/-])o3.*pro/i,        pricing: { input: 20.00, output: 80.00,  cached: 0,     reasoning: 80.00,  cache_creation: 20.00  } },
  { pattern: /(?:^|[\/-])o3.*mini/i,       pricing: { input: 1.10,  output: 4.40,   cached: 0.55,  reasoning: 4.40,   cache_creation: 1.10   } },
  { pattern: /(?:^|[\/-])o3/i,             pricing: { input: 2.00,  output: 8.00,   cached: 0.50,  reasoning: 8.00,   cache_creation: 2.00   } },
  { pattern: /(?:^|[\/-])o4.*mini/i,       pricing: { input: 1.10,  output: 4.40,   cached: 0.275, reasoning: 4.40,   cache_creation: 1.10   } },
  { pattern: /qwen.*turbo/i,               pricing: { input: 0.05,  output: 0.20,  cached: 0.01,  reasoning: 0.20,   cache_creation: 0.05  } },
  { pattern: /qwen.*(3[.-]8|3)-max/i,      pricing: { input: 2.00,  output: 6.00,  cached: 0.40,  reasoning: 6.00,   cache_creation: 2.00  } },
  { pattern: /qwen.*max/i,                 pricing: { input: 1.60,  output: 6.40,  cached: 0.40,  reasoning: 6.40,   cache_creation: 1.60  } },
  { pattern: /qwen.*plus/i,                pricing: { input: 0.40,  output: 1.20,  cached: 0.10,  reasoning: 1.20,   cache_creation: 0.40  } },
  { pattern: /qwen.*coder.*7b/i,           pricing: { input: 0.03,  output: 0.10,  cached: 0.005, reasoning: 0.10,   cache_creation: 0.03  } },
  { pattern: /qwen/i,                      pricing: { input: 0.40,  output: 1.20,  cached: 0.10,  reasoning: 1.20,   cache_creation: 0.40  } },
  { pattern: /(?:^|[/.:_-])auto(?:$|[/.:_-])/i, pricing: { input: 0.55, output: 2.20, cached: 0.055, reasoning: 2.20, cache_creation: 0.55 } },
];

// Normalized index of model pricing for fast O(1) dot/dash lookups
const NORMALIZED_MODEL_PRICING = new Map<string, ModelPricingRates>();
for (const [key, rates] of Object.entries(MODEL_PRICING)) {
  const normKey = normalizeModelCompareKey(key);
  if (!NORMALIZED_MODEL_PRICING.has(normKey)) {
    NORMALIZED_MODEL_PRICING.set(normKey, rates);
  }
}

export function getPricingForModel(provider?: string, model?: string): ModelPricingRates | null {
  if (!model) return null;
  if (isFreeModel(model)) return ZERO_PRICING;

  const candidates = extractModelPricingCandidates(model);

  // 1. Direct exact match in MODEL_PRICING (O(1))
  for (const cand of candidates) {
    if (MODEL_PRICING[cand]) return MODEL_PRICING[cand];
  }

  // Also check original raw model
  if (MODEL_PRICING[model]) return MODEL_PRICING[model];

  // 2. Normalized dot/dash comparison with MODEL_PRICING keys (O(1))
  for (const cand of candidates) {
    const rates = NORMALIZED_MODEL_PRICING.get(normalizeModelCompareKey(cand));
    if (rates) return rates;
  }

  // 3. Pattern matching across original model and stripped candidates
  for (const { pattern, pricing } of PATTERN_PRICING) {
    if (pattern.test(model)) return pricing;
    for (const cand of candidates) {
      if (pattern.test(cand)) {
        return pricing;
      }
    }
  }

  // Default fallback for unknown model: reasonable standard rate
  return { input: 1.00, output: 4.00, cached: 0.20, cache_creation: 1.00 };
}

export const KIRO_ADD_ON_USD_PER_CREDIT = 0.04;

export function calculateKiroCreditCost(credits: number, usdPerCredit = KIRO_ADD_ON_USD_PER_CREDIT): number {
  if (!Number.isFinite(credits) || credits < 0 || !Number.isFinite(usdPerCredit) || usdPerCredit < 0) return 0;
  return Number((credits * usdPerCredit).toFixed(6));
}

export function calculateCostFromTokens(
  tokens: {
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
    cacheCreationTokens?: number;
    reasoningTokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    cached_tokens?: number;
    cache_creation_input_tokens?: number;
    reasoning_tokens?: number;
  },
  model?: string,
  provider?: string
): number {
  if (!tokens) return 0;
  const pricing = getPricingForModel(provider, model);
  if (!pricing) return 0;

  const inputTokens = tokens.promptTokens ?? tokens.prompt_tokens ?? 0;
  const cachedTokens = tokens.cachedTokens ?? tokens.cached_tokens ?? 0;
  const cacheCreationTokens = tokens.cacheCreationTokens ?? tokens.cache_creation_input_tokens ?? 0;
  const outputTokens = tokens.completionTokens ?? tokens.completion_tokens ?? 0;
  const reasoningTokens = tokens.reasoningTokens ?? tokens.reasoning_tokens ?? 0;

  // promptTokens is cache-inclusive; subtract cached and cacheCreation tokens to avoid double billing
  const nonCachedInput = Math.max(0, inputTokens - cachedTokens - cacheCreationTokens);
  const activeRates =
    pricing.longContext && inputTokens >= pricing.longContext.threshold
      ? pricing.longContext
      : pricing;

  let cost = 0;
  cost += nonCachedInput * (activeRates.input / 1_000_000);
  if (cachedTokens > 0) {
    cost += cachedTokens * (activeRates.cached / 1_000_000);
  }
  if (cacheCreationTokens > 0) {
    cost += cacheCreationTokens * ((activeRates.cache_creation ?? activeRates.input) / 1_000_000);
  }
  const nonReasoningOutput = activeRates.reasoning
    ? Math.max(0, outputTokens - reasoningTokens)
    : outputTokens;
  cost += nonReasoningOutput * (activeRates.output / 1_000_000);
  if (reasoningTokens > 0 && activeRates.reasoning) {
    cost += reasoningTokens * (activeRates.reasoning / 1_000_000);
  }

  return Number(cost.toFixed(6));
}

export function formatCost(cost: number): string {
  if (!cost || isNaN(cost) || cost < 0) return "$0.00";
  if (cost < 0.01 && cost > 0) return "<$0.01";
  return `$${cost.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
