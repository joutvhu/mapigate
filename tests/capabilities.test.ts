process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CAPABILITIES,
  looksLikeVisionModel,
  matchPattern,
  getCapabilitiesForModel,
  aggregateComboCapabilities,
} from "../src/core/capabilities/index.js";

test("Capabilities - Default capabilities safe floor", () => {
  assert.equal(DEFAULT_CAPABILITIES.vision, false);
  assert.equal(DEFAULT_CAPABILITIES.pdf, false);
  assert.equal(DEFAULT_CAPABILITIES.audioInput, false);
  assert.equal(DEFAULT_CAPABILITIES.tools, true);
  assert.equal(DEFAULT_CAPABILITIES.reasoning, false);
  assert.equal(DEFAULT_CAPABILITIES.contextWindow, 200000);
});

test("Capabilities - looksLikeVisionModel heuristic", () => {
  assert.equal(looksLikeVisionModel("qwen3-vl-plus"), true);
  assert.equal(looksLikeVisionModel("glm-4.6v"), true);
  assert.equal(looksLikeVisionModel("deepseek-v4-flash-vision-exp"), true);
  assert.equal(looksLikeVisionModel("llava-v1.6-34b"), true);
  assert.equal(looksLikeVisionModel("pixtral-12b"), true);
  assert.equal(looksLikeVisionModel("internvl2-8b"), true);

  // Non-vision models must not match
  assert.equal(looksLikeVisionModel("flux-schnell"), false);
  assert.equal(looksLikeVisionModel("dall-e-3"), false);
  assert.equal(looksLikeVisionModel("text-embedding-3-small"), false);
  assert.equal(looksLikeVisionModel("whisper-large-v3"), false);
  assert.equal(looksLikeVisionModel("tts-1"), false);
  assert.equal(looksLikeVisionModel("deepseek-chat"), false);
});

test("Capabilities - matchPattern wildcard matching", () => {
  assert.equal(matchPattern("*claude*sonnet*", "claude-3-7-sonnet-20250219"), true);
  assert.equal(matchPattern("*gpt-4o*", "openai/gpt-4o-mini"), true);
  assert.equal(matchPattern("*deepseek*", "deepseek-chat"), true);
  assert.equal(matchPattern("*gemini*", "google/gemini-2.0-flash"), true);
  assert.equal(matchPattern("*gpt-4o*", "gpt-3.5-turbo"), false);
});

test("Capabilities - getCapabilitiesForModel accurately classifies models", () => {
  // Acceptance Criterion: claude-3-7-sonnet as vision+thinking
  const claude37 = getCapabilitiesForModel("anthropic", "claude-3-7-sonnet");
  assert.equal(claude37.vision, true, "claude-3-7-sonnet should have vision");
  assert.equal(claude37.reasoning, true, "claude-3-7-sonnet should have thinking/reasoning");

  // Acceptance Criterion: deepseek-chat as non-vision+thinking
  const deepseekChat = getCapabilitiesForModel("deepseek", "deepseek-chat");
  assert.equal(deepseekChat.vision, false, "deepseek-chat should NOT have vision");
  assert.equal(deepseekChat.reasoning, true, "deepseek-chat should have thinking/reasoning");

  // Acceptance Criterion: gpt-4o as vision
  const gpt4o = getCapabilitiesForModel("openai", "gpt-4o");
  assert.equal(gpt4o.vision, true, "gpt-4o should have vision");

  // Other key models
  const mimo = getCapabilitiesForModel("oc", "mimo-v2.6-flash-free");
  assert.equal(mimo.vision, true);
  assert.equal(mimo.audioInput, true);
  assert.equal(mimo.reasoning, true);

  const glmFlash = getCapabilitiesForModel("z-ai", "glm-5.3-flash");
  assert.equal(glmFlash.vision, true);
  assert.equal(glmFlash.pdf, true);
  assert.equal(glmFlash.videoInput, true);

  const gemini = getCapabilitiesForModel("google", "gemini-2.0-flash");
  assert.equal(gemini.vision, true);
  assert.equal(gemini.search, true);

  // Haiku 5+ adaptive thinking with xhigh, Haiku 4.5 non-thinking 200k
  const haiku5 = getCapabilitiesForModel("claude", "claude-haiku-5-5");
  assert.equal(haiku5.thinkingFormat, "claude-adaptive");
  assert.deepEqual(haiku5.supportedEfforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(haiku5.contextWindow, 1000000);

  const haiku45 = getCapabilitiesForModel("claude", "claude-haiku-4-5-20251001");
  assert.equal(haiku45.reasoning, false);
  assert.equal(haiku45.contextWindow, 200000);
  assert.equal(haiku45.maxOutput, 64000);

  const fable5 = getCapabilitiesForModel("claude", "claude-fable-5");
  assert.equal(fable5.thinkingFormat, "claude-adaptive");
  assert.deepEqual(fable5.supportedEfforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(fable5.contextWindow, 1000000);
  assert.equal(fable5.maxOutput, 128000);

  // Kimi K3.1 Pro
  const kimiK31 = getCapabilitiesForModel("opencode-go", "kimi-k3.1-pro");
  assert.equal(kimiK31.reasoning, true);
  assert.equal(kimiK31.thinkingFormat, "kimi");
  assert.equal(kimiK31.contextWindow, 1048576);

  // OpenCode Free deepseek-v4.1-flash-free context cap
  const dsFree = getCapabilitiesForModel("opencode", "deepseek-v4.1-flash-free");
  assert.equal(dsFree.contextWindow, 330000);
  assert.equal(dsFree.maxOutput, 128000);

  // Codex gpt-6.3-astra (272k in Codex, 1050k on OpenAI API) & gpt-6.1-terra
  const astra63 = getCapabilitiesForModel("codex", "gpt-6.3-astra");
  assert.equal(astra63.contextWindow, 272000);
  assert.equal(astra63.maxOutput, 128000);
  assert.equal(astra63.vision, true);
  assert.equal(astra63.audioInput, true);
  assert.equal(astra63.reasoning, true);
  assert.deepEqual(astra63.supportedEfforts, ["low", "medium", "high", "xhigh", "max"]);

  const astra63OpenAi = getCapabilitiesForModel("openai", "gpt-6.3-astra");
  assert.equal(astra63OpenAi.contextWindow, 1050000);
  assert.equal(astra63OpenAi.maxOutput, 128000);
  assert.equal(astra63OpenAi.audioInput, true);

  const terra = getCapabilitiesForModel("codex", "gpt-6.1-terra");
  assert.equal(terra.contextWindow, 500000);
  assert.equal(terra.maxOutput, 128000);
  assert.equal(terra.reasoning, true);

  // OpenAI API GPT-6 / GPT-5.4-5.6 / GPT-4.1 context windows vs Codex overrides
  assert.equal(getCapabilitiesForModel("openai", "gpt-6.2-sol").contextWindow, 1050000);
  assert.equal(getCapabilitiesForModel("codex", "gpt-6.2-sol").contextWindow, 500000);
  assert.equal(getCapabilitiesForModel("openai", "gpt-6.2-astra").contextWindow, 1050000);
  assert.equal(getCapabilitiesForModel("codex", "gpt-6.2-astra").contextWindow, 272000);
  assert.equal(getCapabilitiesForModel("openai", "gpt-6.1-terra").contextWindow, 1050000);
  assert.equal(getCapabilitiesForModel("openai", "gpt-5.6-sol").contextWindow, 1050000);
  assert.equal(getCapabilitiesForModel("codex", "gpt-5.6-sol").contextWindow, 272000);
  assert.equal(getCapabilitiesForModel("openai", "gpt-5.5").contextWindow, 1050000);
  assert.equal(getCapabilitiesForModel("openai", "gpt-5.4").contextWindow, 1050000);
  assert.equal(getCapabilitiesForModel("openai", "gpt-5.4-mini").contextWindow, 400000);
  assert.equal(getCapabilitiesForModel("openai", "gpt-5.4-nano").contextWindow, 400000);
  assert.equal(getCapabilitiesForModel("openai", "gpt-5.2").contextWindow, 400000);
  assert.equal(getCapabilitiesForModel("openai", "gpt-4.1").contextWindow, 1047576);

  // Claude 5.5 dotted IDs parity
  const opusDotted = getCapabilitiesForModel("github", "claude-opus-5.5");
  assert.equal(opusDotted.thinkingFormat, "claude-adaptive");
  assert.equal(opusDotted.thinkingCanDisable, false);
  assert.equal(opusDotted.forcedToolChoice, false);

  const sonnetDotted = getCapabilitiesForModel("github", "claude-sonnet-5.5");
  assert.equal(sonnetDotted.thinkingFormat, "claude-adaptive");
  assert.equal(sonnetDotted.thinkingOffType, "between_tools");
  assert.equal(sonnetDotted.forcedToolChoice, false);

  const haikuDotted = getCapabilitiesForModel("github", "claude-haiku-5.5");
  assert.equal(haikuDotted.thinkingFormat, "claude-adaptive");
});

test("Capabilities - resolves model capabilities from provider metadata SSOT", () => {
  // Claude provider metadata
  const claudeFable = getCapabilitiesForModel("claude", "claude-fable-5-1");
  assert.equal(claudeFable.vision, true);
  assert.equal(claudeFable.reasoning, true);
  assert.equal(claudeFable.thinkingCanDisable, false);
  assert.equal(claudeFable.contextWindow, 1000000);

  // Kimi provider metadata
  const kimiK3 = getCapabilitiesForModel("kimi", "kimi-k3");
  assert.equal(kimiK3.vision, true);
  assert.equal(kimiK3.videoInput, true);
  assert.equal(kimiK3.reasoning, true);
  assert.equal(kimiK3.thinkingFormat, "kimi");
  assert.equal(kimiK3.contextWindow, 1048576);

  // OpenAI image generator without tools
  const gptImage = getCapabilitiesForModel("openai", "gpt-image-1");
  assert.equal(gptImage.imageOutput, true);
  assert.equal(gptImage.tools, false);

  // DeepSeek reasoning model
  const dsReasoner = getCapabilitiesForModel("deepseek", "deepseek-reasoner");
  assert.equal(dsReasoner.vision, false);
  assert.equal(dsReasoner.reasoning, true);
  assert.equal(dsReasoner.thinkingCanDisable, false);

  // Amazon Ergo & Nova models
  const ergoOpenRouter = getCapabilitiesForModel("openrouter", "amazon/ergo-1.0");
  assert.equal(ergoOpenRouter.vision, false);
  assert.equal(ergoOpenRouter.reasoning, true);
  assert.equal(ergoOpenRouter.contextWindow, 1000000);
  assert.equal(ergoOpenRouter.maxOutput, 131072);

  const nova2Lite = getCapabilitiesForModel("openrouter", "amazon/nova-2-lite-v1");
  assert.equal(nova2Lite.vision, true);
  assert.equal(nova2Lite.videoInput, true);
  assert.equal(nova2Lite.reasoning, true);
  assert.equal(nova2Lite.contextWindow, 1000000);
  assert.equal(nova2Lite.maxOutput, 64000);

  const novaMicro = getCapabilitiesForModel(null, "nova-micro");
  assert.equal(novaMicro.vision, false);
  assert.equal(novaMicro.reasoning, false);
  assert.equal(novaMicro.contextWindow, 128000);
});

test("Capabilities - aggregateComboCapabilities union and intersection", () => {
  // Combo with 1 non-vision text model and 1 vision model
  const models = ["deepseek/deepseek-chat", "openai/gpt-4o"];
  const aggregated = aggregateComboCapabilities(models);

  assert.ok(aggregated);
  // Union of vision
  assert.equal(aggregated.vision, true);
  // Tools intersection
  assert.equal(aggregated.tools, true);
  // Reasoning from primary (deepseek-chat)
  assert.equal(aggregated.reasoning, true);
  // Conservative contextWindow = min(128000, 128000) = 128000
  assert.equal(aggregated.contextWindow, 128000);

  // Non-vision only combo
  const textOnlyCombo = aggregateComboCapabilities(["deepseek/deepseek-chat", "openai/gpt-4"]);
  assert.ok(textOnlyCombo);
  assert.equal(textOnlyCombo.vision, false);

  // Empty combo returns null
  assert.equal(aggregateComboCapabilities([]), null);
});
