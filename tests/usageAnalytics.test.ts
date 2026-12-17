import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateCostFromTokens,
  calculateKiroCreditCost,
  getPricingForModel,
  isFreeModel,
  formatCost,
} from "../src/core/usage/pricing.js";
import { UsageRepository, PENDING_TIMEOUT_MS } from "../src/storage/repositories/usageRepo.js";
import { RequestDetailsRepository, flushRequestDetailsBuffer, getMaxRecords } from "../src/storage/repositories/requestDetailsRepo.js";
import { SettingsRepository } from "../src/storage/repositories/settingsRepo.js";
import { LogRepository } from "../src/storage/repositories/logRepo.js";

test("pricing - detects free model namespaces correctly", () => {
  assert.equal(isFreeModel("cline-free/deepseek-chat"), true);
  assert.equal(isFreeModel("free/gpt-4o"), true);
  assert.equal(isFreeModel("local/llama3"), true);
  assert.equal(isFreeModel("claude-3-7-sonnet-20250219"), false);
  assert.equal(isFreeModel("gpt-4o"), false);
});

test("pricing - resolves known and pattern-matched model pricing", () => {
  const claudePricing = getPricingForModel("anthropic", "claude-3-7-sonnet-20250219");
  assert.ok(claudePricing);
  assert.equal(claudePricing.input, 3.0);
  assert.equal(claudePricing.output, 15.0);
  assert.equal(claudePricing.cached, 0.3);

  const codexPricing = getPricingForModel("openai", "gpt-5.3-codex");
  assert.ok(codexPricing);
  assert.equal(codexPricing.input, 1.75);
  assert.equal(codexPricing.output, 14.0);

  const deepseekPricing = getPricingForModel("deepseek", "deepseek-chat");
  assert.ok(deepseekPricing);
  assert.equal(deepseekPricing.input, 0.14);
  assert.equal(deepseekPricing.output, 0.28);

  const dsV4Pro = getPricingForModel("deepseek", "deepseek-v4-pro");
  assert.ok(dsV4Pro);
  assert.equal(dsV4Pro.input, 0.66);
  assert.equal(dsV4Pro.output, 1.98);
  assert.equal(dsV4Pro.cached, 0.066);

  const qwen38 = getPricingForModel("qwen", "qwen3.8-max");
  assert.ok(qwen38);
  assert.equal(qwen38.input, 2.00);
  assert.equal(qwen38.output, 6.00);

  const qwenTurbo = getPricingForModel("qwen", "qwen-turbo");
  assert.ok(qwenTurbo);
  assert.equal(qwenTurbo.input, 0.05);
  assert.equal(qwenTurbo.output, 0.20);

  const mimoProUltra = getPricingForModel("mimo", "mimo-v2.6-pro-ultraspeed");
  assert.ok(mimoProUltra);
  assert.equal(mimoProUltra.input, 4.35);
  assert.equal(mimoProUltra.output, 8.7);
  assert.equal(mimoProUltra.cached, 0.036);
  assert.equal(mimoProUltra.reasoning, 8.7);
  assert.equal(mimoProUltra.cache_creation, 4.35);

  const mimoProUltraDash = getPricingForModel("mimo", "xiaomi/mimo-v2-6-pro-ultraspeed");
  assert.ok(mimoProUltraDash);
  assert.equal(mimoProUltraDash.input, 4.35);
  assert.equal(mimoProUltraDash.output, 8.7);
  assert.equal(mimoProUltraDash.cached, 0.036);
  assert.equal(mimoProUltraDash.reasoning, 8.7);
  assert.equal(mimoProUltraDash.cache_creation, 4.35);

  const mimoPro = getPricingForModel("mimo", "mimo-v2.6-pro");
  assert.ok(mimoPro);
  assert.equal(mimoPro.input, 0.435);
  assert.equal(mimoPro.output, 0.87);
  assert.equal(mimoPro.cached, 0.0036);

  const mimoFlash = getPricingForModel("mimo", "mimo-v2.6-flash");
  assert.ok(mimoFlash);
  assert.equal(mimoFlash.input, 0.14);
  assert.equal(mimoFlash.output, 0.28);

  const kimiK31Pro = getPricingForModel("kimi", "k3.1-pro");
  assert.ok(kimiK31Pro);
  assert.equal(kimiK31Pro.input, 2.0);
  assert.equal(kimiK31Pro.output, 10.0);
  assert.equal(kimiK31Pro.cached, 0.2);
  assert.equal(kimiK31Pro.cache_creation, 2.0);

  const kimiK31Highspeed = getPricingForModel("kimi", "k3.1-pro-highspeed");
  assert.ok(kimiK31Highspeed);
  assert.equal(kimiK31Highspeed.input, 4.0);
  assert.equal(kimiK31Highspeed.output, 20.0);
  assert.equal(kimiK31Highspeed.cached, 0.2);
  assert.equal(kimiK31Highspeed.cache_creation, 4.0);

  const kimiK3 = getPricingForModel("kimi", "k3");
  assert.ok(kimiK3);
  assert.equal(kimiK3.input, 3.0);
  assert.equal(kimiK3.output, 15.0);
  assert.equal(kimiK3.cached, 0.3);
  assert.equal(kimiK3.cache_creation, 3.0);

  const gemini4Argon = getPricingForModel("google", "gemini-4-argon");
  assert.ok(gemini4Argon);
  assert.equal(gemini4Argon.input, 4.0);
  assert.equal(gemini4Argon.output, 20.0);
  assert.equal(gemini4Argon.cached, 0.2);

  const gemini4ArgonXHigh = getPricingForModel("antigravity", "antigravity/gemini-4-argon-xhigh");
  assert.ok(gemini4ArgonXHigh);
  assert.equal(gemini4ArgonXHigh.input, 4.0);
  assert.equal(gemini4ArgonXHigh.output, 20.0);
  assert.equal(gemini4ArgonXHigh.cached, 0.2);

  const gemini4Neon = getPricingForModel("google", "gemini-4-neon");
  assert.ok(gemini4Neon);
  assert.equal(gemini4Neon.input, 3.0);
  assert.equal(gemini4Neon.output, 15.0);
  assert.equal(gemini4Neon.cached, 0.15);

  const gemini38Flash = getPricingForModel("google", "gemini-3.8-flash");
  assert.ok(gemini38Flash);
  assert.equal(gemini38Flash.input, 0.75);
  assert.equal(gemini38Flash.output, 3.75);
  assert.equal(gemini38Flash.cached, 0.075);

  const gemini36Flash = getPricingForModel("antigravity", "gemini-3.6-flash-high");
  assert.ok(gemini36Flash);
  assert.equal(gemini36Flash.input, 0.75);
  assert.equal(gemini36Flash.output, 3.75);
  assert.equal(gemini36Flash.cached, 0.075);

  const gemini35FlashLite = getPricingForModel("google", "gemini-3.5-flash-lite");
  assert.ok(gemini35FlashLite);
  assert.equal(gemini35FlashLite.input, 0.30);
  assert.equal(gemini35FlashLite.output, 2.50);
  assert.equal(gemini35FlashLite.cached, 0.03);

  const gemini31FlashLite = getPricingForModel("google", "gemini-3.1-flash-lite-preview");
  assert.ok(gemini31FlashLite);
  assert.equal(gemini31FlashLite.input, 0.25);
  assert.equal(gemini31FlashLite.output, 1.50);
  assert.equal(gemini31FlashLite.cached, 0.025);

  const gemini31Pro = getPricingForModel("google", "gemini-3.1-pro-preview-customtools");
  assert.ok(gemini31Pro);
  assert.equal(gemini31Pro.input, 2.0);
  assert.equal(gemini31Pro.output, 12.0);
  assert.equal(gemini31Pro.cached, 0.2);

  const gemini3Flash = getPricingForModel("google", "gemini-3-flash-preview");
  assert.ok(gemini3Flash);
  assert.equal(gemini3Flash.input, 0.50);
  assert.equal(gemini3Flash.output, 3.00);
  assert.equal(gemini3Flash.cached, 0.05);

  const gemini25Pro = getPricingForModel("google", "gemini-2.5-pro");
  assert.ok(gemini25Pro);
  assert.equal(gemini25Pro.input, 0.75);
  assert.equal(gemini25Pro.output, 3.75);
  assert.equal(gemini25Pro.cached, 0.075);

  const gemini25Flash = getPricingForModel("google", "gemini-2.5-flash");
  assert.ok(gemini25Flash);
  assert.equal(gemini25Flash.input, 0.30);
  assert.equal(gemini25Flash.output, 2.50);
  assert.equal(gemini25Flash.cached, 0.03);

  const gemini25FlashLite = getPricingForModel("google", "gemini-2.5-flash-lite");
  assert.ok(gemini25FlashLite);
  assert.equal(gemini25FlashLite.input, 0.10);
  assert.equal(gemini25FlashLite.output, 0.40);
  assert.equal(gemini25FlashLite.cached, 0.01);

  const sonnet55 = getPricingForModel("anthropic", "claude-sonnet-5.5");
  assert.ok(sonnet55);
  assert.equal(sonnet55.input, 2.0);
  assert.equal(sonnet55.output, 10.0);
  assert.equal(sonnet55.cached, 0.2);

  const opus55 = getPricingForModel("anthropic", "claude-opus-5.5");
  assert.ok(opus55);
  assert.equal(opus55.input, 4.0);
  assert.equal(opus55.output, 20.0);
  assert.equal(opus55.cached, 0.4);

  const fable51 = getPricingForModel("anthropic", "claude-fable-5.1");
  assert.ok(fable51);
  assert.equal(fable51.input, 10.0);
  assert.equal(fable51.output, 50.0);
  assert.equal(fable51.cached, 1.0);

  const gpt6Sol = getPricingForModel("openai", "gpt-6.1-sol");
  assert.ok(gpt6Sol);
  assert.equal(gpt6Sol.input, 2.0);
  assert.equal(gpt6Sol.output, 10.0);
  assert.equal(gpt6Sol.cached, 0.1);

  // Dynamic suffix stripping tests
  const haikuSnapshot = getPricingForModel("anthropic", "claude-3-5-haiku-20241022");
  assert.ok(haikuSnapshot);
  assert.equal(haikuSnapshot.input, 0.80);
  assert.equal(haikuSnapshot.output, 4.00);

  const sonnetBetaSnapshot = getPricingForModel("anthropic", "anthropic/claude-3-7-sonnet-20250219:beta");
  assert.ok(sonnetBetaSnapshot);
  assert.equal(sonnetBetaSnapshot.input, 3.0);
  assert.equal(sonnetBetaSnapshot.output, 15.0);

  const gpt4oSnapshot = getPricingForModel("openai", "openai/gpt-4o-2024-08-06");
  assert.ok(gpt4oSnapshot);
  assert.equal(gpt4oSnapshot.input, 2.5);

  const gemini4CarbonTier = getPricingForModel("google", "google/gemini-4-carbon-high");
  assert.ok(gemini4CarbonTier);
  assert.equal(gemini4CarbonTier.input, 4.0);
  assert.equal(gemini4CarbonTier.output, 20.0);
  assert.equal(gemini4CarbonTier.cached, 0.2);

  const gemini4HydrogenTier = getPricingForModel("antigravity", "antigravity/gemini-4-hydrogen-medium");
  assert.ok(gemini4HydrogenTier);
  assert.equal(gemini4HydrogenTier.input, 1.50);

  const volcengineR1 = getPricingForModel("volcengine", "volcengine/deepseek-r1");
  assert.ok(volcengineR1);
  assert.equal(volcengineR1.input, 0.55);

  const gpt6Terra = getPricingForModel("openai", "gpt-6.1-terra");
  assert.ok(gpt6Terra);
  assert.equal(gpt6Terra.input, 1.0);
  assert.equal(gpt6Terra.output, 5.0);
  assert.equal(gpt6Terra.cached, 0.05);

  const gpt63Astra = getPricingForModel("codex", "codex/gpt-6.3-astra-high");
  assert.ok(gpt63Astra);
  assert.equal(gpt63Astra.input, 8.0);
  assert.equal(gpt63Astra.output, 40.0);
  assert.equal(gpt63Astra.cached, 0.4);
  assert.equal(gpt63Astra.cache_creation, 10.0);

  const gpt62Astra = getPricingForModel("codex", "codex/gpt-6.2-astra-high");
  assert.ok(gpt62Astra);
  assert.equal(gpt62Astra.input, 8.0);
  assert.equal(gpt62Astra.output, 40.0);
  assert.equal(gpt62Astra.cached, 0.4);
  assert.equal(gpt62Astra.cache_creation, 10.0);

  const gpt62Sol = getPricingForModel("openai", "gpt-6.2-sol");
  assert.ok(gpt62Sol);
  assert.equal(gpt62Sol.input, 2.0);
  assert.equal(gpt62Sol.output, 10.0);
  assert.equal(gpt62Sol.cached, 0.1);
  assert.equal(gpt62Sol.cache_creation, 2.5);

  const gpt6Astra = getPricingForModel("openai", "gpt-6-astra");
  assert.ok(gpt6Astra);
  assert.equal(gpt6Astra.input, 10.0);
  assert.equal(gpt6Astra.output, 50.0);
  assert.equal(gpt6Astra.cached, 1.0);

  const gpt6Luna = getPricingForModel("openai", "gpt-6-luna");
  assert.ok(gpt6Luna);
  assert.equal(gpt6Luna.input, 0.1);
  assert.equal(gpt6Luna.output, 0.5);
  assert.equal(gpt6Luna.cached, 0.01);

  const gpt60Sol = getPricingForModel("openai", "gpt-6-sol");
  assert.ok(gpt60Sol);
  assert.equal(gpt60Sol.input, 2.0);
  assert.equal(gpt60Sol.output, 10.0);
  assert.equal(gpt60Sol.cached, 0.2);

  const gpt56Sol = getPricingForModel("openai", "gpt-5.6-sol");
  assert.ok(gpt56Sol);
  assert.equal(gpt56Sol.input, 5.0);
  assert.equal(gpt56Sol.output, 30.0);
  assert.equal(gpt56Sol.cached, 0.5);

  const gpt56SolReview = getPricingForModel("codex", "codex/gpt-5.6-sol-review");
  assert.ok(gpt56SolReview);
  assert.equal(gpt56SolReview.input, 5.0);
  assert.equal(gpt56SolReview.output, 30.0);
  assert.equal(gpt56SolReview.cached, 0.5);

  const gpt55Pro = getPricingForModel("openai", "gpt-5.5-pro");
  assert.ok(gpt55Pro);
  assert.equal(gpt55Pro.input, 30.0);
  assert.equal(gpt55Pro.output, 180.0);

  const gpt54Pro = getPricingForModel("openai", "gpt-5.4-pro");
  assert.ok(gpt54Pro);
  assert.equal(gpt54Pro.input, 30.0);
  assert.equal(gpt54Pro.output, 180.0);

  const gpt54Mini = getPricingForModel("openai", "gpt-5.4-mini");
  assert.ok(gpt54Mini);
  assert.equal(gpt54Mini.input, 0.75);
  assert.equal(gpt54Mini.output, 4.5);
  assert.equal(gpt54Mini.cached, 0.075);

  const gpt54Nano = getPricingForModel("openai", "gpt-5.4-nano");
  assert.ok(gpt54Nano);
  assert.equal(gpt54Nano.input, 0.2);
  assert.equal(gpt54Nano.output, 1.25);
  assert.equal(gpt54Nano.cached, 0.02);

  const gpt52 = getPricingForModel("openai", "gpt-5.2");
  assert.ok(gpt52);
  assert.equal(gpt52.input, 1.75);
  assert.equal(gpt52.output, 14.0);
  assert.equal(gpt52.cached, 0.175);

  const gpt52Pro = getPricingForModel("openai", "gpt-5.2-pro");
  assert.ok(gpt52Pro);
  assert.equal(gpt52Pro.input, 21.0);
  assert.equal(gpt52Pro.output, 168.0);

  const gpt51 = getPricingForModel("openai", "gpt-5.1");
  assert.ok(gpt51);
  assert.equal(gpt51.input, 1.25);
  assert.equal(gpt51.output, 10.0);
  assert.equal(gpt51.cached, 0.125);

  const gpt5 = getPricingForModel("openai", "gpt-5");
  assert.ok(gpt5);
  assert.equal(gpt5.input, 1.25);
  assert.equal(gpt5.output, 10.0);
  assert.equal(gpt5.cached, 0.125);

  const gpt5Mini = getPricingForModel("openai", "gpt-5-mini");
  assert.ok(gpt5Mini);
  assert.equal(gpt5Mini.input, 0.25);
  assert.equal(gpt5Mini.output, 2.0);
  assert.equal(gpt5Mini.cached, 0.025);

  const gpt5Nano = getPricingForModel("openai", "gpt-5-nano");
  assert.ok(gpt5Nano);
  assert.equal(gpt5Nano.input, 0.05);
  assert.equal(gpt5Nano.output, 0.4);
  assert.equal(gpt5Nano.cached, 0.005);

  const gpt5Pro = getPricingForModel("openai", "gpt-5-pro");
  assert.ok(gpt5Pro);
  assert.equal(gpt5Pro.input, 15.0);
  assert.equal(gpt5Pro.output, 120.0);

  const gpt41 = getPricingForModel("openai", "gpt-4.1");
  assert.ok(gpt41);
  assert.equal(gpt41.input, 2.0);
  assert.equal(gpt41.output, 8.0);
  assert.equal(gpt41.cached, 0.5);

  const gpt41Mini = getPricingForModel("openai", "gpt-4.1-mini");
  assert.ok(gpt41Mini);
  assert.equal(gpt41Mini.input, 0.4);
  assert.equal(gpt41Mini.output, 1.6);
  assert.equal(gpt41Mini.cached, 0.1);

  const o3Pro = getPricingForModel("openai", "o3-pro");
  assert.ok(o3Pro);
  assert.equal(o3Pro.input, 20.0);
  assert.equal(o3Pro.output, 80.0);

  const o3 = getPricingForModel("openai", "o3");
  assert.ok(o3);
  assert.equal(o3.input, 2.0);
  assert.equal(o3.output, 8.0);
  assert.equal(o3.cached, 0.5);

  const gpt6Cyber = getPricingForModel("openai", "gpt-6-cyber");
  assert.ok(gpt6Cyber);
  assert.equal(gpt6Cyber.input, 20.0);
  assert.equal(gpt6Cyber.output, 100.0);
  assert.equal(gpt6Cyber.cached, 2.0);

  const mmM3 = getPricingForModel("minimax", "MiniMax-M3");
  assert.ok(mmM3);
  assert.equal(mmM3.input, 0.30);
  assert.equal(mmM3.output, 1.20);
  assert.equal(mmM3.cached, 0.06);

  const mmFlash = getPricingForModel("minimax", "minimax-m3.1-flash");
  assert.ok(mmFlash);
  assert.equal(mmFlash.input, 0.15);
  assert.equal(mmFlash.output, 0.60);
  assert.equal(mmFlash.cached, 0.03);

  // Amazon Ergo & Nova pricing (direct, dot/dash, vendor prefix, Bedrock IDs)
  const ergo = getPricingForModel("coarena", "ergo-1-0");
  assert.ok(ergo);
  assert.equal(ergo.input, 1.0);
  assert.equal(ergo.output, 3.0);
  assert.equal(ergo.cached, 0.03);
  assert.equal(ergo.cache_creation, 1.25);

  const ergoBedrock = getPricingForModel("bedrock", "global.amazon.ergo-1.0");
  assert.ok(ergoBedrock);
  assert.equal(ergoBedrock.input, 1.0);
  assert.equal(ergoBedrock.output, 3.0);

  const nova2Pro = getPricingForModel("bedrock", "amazon.nova-2-pro-preview-20251202-v1:0");
  assert.ok(nova2Pro);
  assert.equal(nova2Pro.input, 1.25);
  assert.equal(nova2Pro.output, 10.0);
  assert.equal(nova2Pro.cached, 0.3125);

  const nova2Lite = getPricingForModel("openrouter", "amazon/nova-2-lite-v1");
  assert.ok(nova2Lite);
  assert.equal(nova2Lite.input, 0.30);
  assert.equal(nova2Lite.output, 2.50);
  assert.equal(nova2Lite.cached, 0.075);

  const novaPremier = getPricingForModel("bedrock", "amazon.nova-premier-v1:0");
  assert.ok(novaPremier);
  assert.equal(novaPremier.input, 2.50);
  assert.equal(novaPremier.output, 12.50);
  assert.equal(novaPremier.cached, 0.625);

  const novaPro = getPricingForModel("coarena", "nova-pro");
  assert.ok(novaPro);
  assert.equal(novaPro.input, 0.80);
  assert.equal(novaPro.output, 3.20);
  assert.equal(novaPro.cached, 0.20);

  const novaLite = getPricingForModel("coarena", "nova-lite");
  assert.ok(novaLite);
  assert.equal(novaLite.input, 0.06);
  assert.equal(novaLite.output, 0.24);
  assert.equal(novaLite.cached, 0.015);

  const novaMicro = getPricingForModel("openrouter", "amazon/nova-micro-v1");
  assert.ok(novaMicro);
  assert.equal(novaMicro.input, 0.035);
  assert.equal(novaMicro.output, 0.14);
  assert.equal(novaMicro.cached, 0.00875);

  // Ensure SenseNova is not matched by Amazon Nova patterns
  const senseNova = getPricingForModel("sensenova", "sensenova-6.8-flash");
  assert.ok(senseNova);
  assert.equal(senseNova.input, 1.0);
  assert.equal(senseNova.output, 4.0);

  // xAI Grok pricing
  const grok47 = getPricingForModel("grok", "grok-4.7");
  assert.ok(grok47);
  assert.equal(grok47.input, 2.00);
  assert.equal(grok47.cached, 0.50);
  assert.equal(grok47.output, 6.00);
  assert.equal(grok47.longContext?.threshold, 200_000);
  assert.equal(grok47.longContext?.input, 4.00);
  assert.equal(grok47.longContext?.cached, 1.00);
  assert.equal(grok47.longContext?.output, 12.00);

  const grok47Fast = getPricingForModel("grok-cli", "grok-4.7-fast");
  assert.ok(grok47Fast);
  assert.equal(grok47Fast.input, 4.00);
  assert.equal(grok47Fast.cached, 1.00);
  assert.equal(grok47Fast.output, 12.00);
  assert.equal(grok47Fast.longContext?.input, 6.00);
  assert.equal(grok47Fast.longContext?.cached, 1.50);
  assert.equal(grok47Fast.longContext?.output, 18.00);

  const grok46 = getPricingForModel("bedrock-xai", "us.xai.grok-4.6");
  assert.ok(grok46);
  assert.equal(grok46.input, 2.00);
  assert.equal(grok46.cached, 0.50);
  assert.equal(grok46.output, 6.00);

  const grok45 = getPricingForModel("grok-cli", "grok-4.5-high");
  assert.ok(grok45);
  assert.equal(grok45.input, 2.00);
  assert.equal(grok45.cached, 0.30);
  assert.equal(grok45.output, 6.00);

  const grok43 = getPricingForModel("bazaarlink", "grok-4-3");
  assert.ok(grok43);
  assert.equal(grok43.input, 1.25);
  assert.equal(grok43.cached, 0.20);
  assert.equal(grok43.output, 2.50);

  const grok420 = getPricingForModel("grok", "grok-4.20-0309-reasoning");
  assert.ok(grok420);
  assert.equal(grok420.input, 1.25);
  assert.equal(grok420.cached, 0.20);
  assert.equal(grok420.output, 2.50);
  assert.equal(grok420.longContext?.input, 2.50);
  assert.equal(grok420.longContext?.cached, 0.40);
  assert.equal(grok420.longContext?.output, 5.00);

  const grokBuild01 = getPricingForModel("opencode-zen", "grok-build-0.1");
  assert.ok(grokBuild01);
  assert.equal(grokBuild01.input, 1.00);
  assert.equal(grokBuild01.cached, 0.20);
  assert.equal(grokBuild01.output, 2.00);
});

test("pricing - calculates token cost accurately with caching and reasoning tiers", () => {
  // 1,000,000 prompt tokens (with 200,000 cached) and 500,000 completion tokens
  // For claude-3-7:
  // non-cached input = 800,000 * 3.0 / 1M = 2.40
  // cached = 200,000 * 0.3 / 1M = 0.06
  // completion = 500,000 * 15.0 / 1M = 7.50
  // total = 2.40 + 0.06 + 7.50 = 9.96
  const cost = calculateCostFromTokens(
    {
      promptTokens: 1_000_000,
      cachedTokens: 200_000,
      completionTokens: 500_000,
    },
    "claude-3-7-sonnet-20250219",
    "anthropic"
  );
  assert.equal(cost, 9.96);

  assert.equal(formatCost(cost), "$9.96");
  assert.equal(formatCost(0), "$0.00");
  assert.equal(formatCost(0.005), "<$0.01");
  assert.equal(formatCost(3013.5), "$3,013.50");
  assert.equal(formatCost(1234567.89), "$1,234,567.89");
  assert.equal(formatCost(1000000000.5), "$1,000,000,000.50");

  // Grok standard (< 200k) vs long-context (>= 200k)
  const grokStdCost = calculateCostFromTokens(
    { promptTokens: 100_000, cachedTokens: 20_000, completionTokens: 10_000 },
    "grok-4.7",
    "grok"
  );
  // 80k * 2.00/1M + 20k * 0.50/1M + 10k * 6.00/1M = 0.16 + 0.01 + 0.06 = 0.23
  assert.equal(grokStdCost, 0.23);

  const grokLongCost = calculateCostFromTokens(
    { promptTokens: 250_000, cachedTokens: 50_000, completionTokens: 10_000 },
    "grok-4.7",
    "grok"
  );
  // 200k * 4.00/1M + 50k * 1.00/1M + 10k * 12.00/1M = 0.80 + 0.05 + 0.12 = 0.97
  assert.equal(grokLongCost, 0.97);

  const grok47FastLongCost = calculateCostFromTokens(
    { promptTokens: 200_000, cachedTokens: 0, completionTokens: 100_000 },
    "grok-4.7-fast",
    "grok-cli"
  );
  // 200k * 6.00/1M + 100k * 18.00/1M = 1.20 + 1.80 = 3.00
  assert.equal(grok47FastLongCost, 3.0);
});

test("pricing - prices Kiro Auto below the unknown-model fallback", () => {
  for (const id of ["auto", "kiro/auto", "Auto-(Kiro-Agent)"]) {
    const pricing = getPricingForModel("kiro", id);
    assert.ok(pricing);
    assert.equal(pricing.input, 0.55);
    assert.equal(pricing.output, 2.2);
    assert.equal(pricing.cached, 0.055);
    assert.equal(pricing.cache_creation, 0.55);
  }

  // 800k fresh + 200k cached input, 100k output
  // 800k * 0.55/1M + 200k * 0.055/1M + 100k * 2.20/1M = 0.44 + 0.011 + 0.22 = 0.671
  const cost = calculateCostFromTokens(
    { promptTokens: 1_000_000, cachedTokens: 200_000, completionTokens: 100_000 },
    "auto",
    "kiro"
  );
  assert.equal(cost, 0.671);
  assert.equal(calculateKiroCreditCost(1.25), 0.05);
  assert.equal(calculateKiroCreditCost(-1), 0);
});

test("usageRepo - tracks and clears active pending requests", () => {
  const reqId = "test-pending-" + Date.now();
  UsageRepository.startPendingRequest({
    id: reqId,
    model: "claude-3-7-sonnet",
    provider: "antigravity",
    account: "Test Account",
  });

  const activeBefore = UsageRepository.getActiveRequests();
  const found = activeBefore.find((r) => r.provider === "antigravity" && r.model === "claude-3-7-sonnet");
  assert.ok(found);
  assert.ok(found.count >= 1);

  UsageRepository.endPendingRequest(reqId, false);
  const activeAfter = UsageRepository.getActiveRequests();
  const foundAfter = activeAfter.find((r) => r.provider === "antigravity" && r.model === "claude-3-7-sonnet");
  assert.equal(foundAfter, undefined);
});

test("requestDetailsRepo - writes, sanitizes headers, and queries request details", () => {
  const detailId = "test-detail-" + Date.now();
  RequestDetailsRepository.saveRequestDetail({
    id: detailId,
    timestamp: new Date().toISOString(),
    provider: "test-provider",
    model: "test-model-v1",
    connectionId: "conn-123",
    accountName: "Primary Account",
    clientTool: "claude-code",
    status: 200,
    latency: { totalMs: 145, ttftMs: 35 },
    tokens: {
      promptTokens: 1500,
      cachedTokens: 500,
      completionTokens: 300,
      tokensSavedByRtk: 250,
    },
    cost: 0.0045,
    request: {
      headers: {
        authorization: "Bearer secret-token-xyz",
        "content-type": "application/json",
      },
      body: { prompt: "Hello test" },
    },
  });

  // Force buffer flush
  flushRequestDetailsBuffer();

  const fetched = RequestDetailsRepository.getRequestDetailById(detailId);
  assert.ok(fetched);
  assert.equal(fetched.id, detailId);
  assert.equal(fetched.provider, "test-provider");
  assert.equal(fetched.model, "test-model-v1");
  // Header should be redacted
  assert.equal(fetched.request?.headers?.authorization, "[REDACTED]");
  assert.equal(fetched.request?.headers?.["content-type"], "application/json");

  // Query list with filter
  const list = RequestDetailsRepository.getRequestDetails({
    provider: "test-provider",
    pageSize: 10,
  });
  assert.ok(list.details.some((d) => d.id === detailId));
});

test("usageRepo - computes usage stats and chart buckets from saved logs", () => {
  const logId = "test-log-" + Date.now();
  LogRepository.saveLog({
    id: logId,
    timestamp: Date.now(),
    clientTool: "cursor",
    requestedModel: "gpt-4o",
    actualModel: "gpt-4o",
    providerId: "openai",
    promptTokens: 1000,
    completionTokens: 200,
    tokensSavedByRtk: 300,
    cachedTokens: 150,
    cost: 0.0035,
    apiKeyId: "key_cursor_team",
    apiKeyName: "Cursor Team Key",
    durationMs: 250,
    status: "success",
  });

  const stats = UsageRepository.getUsageStats("24h");
  assert.ok(stats.totalRequests >= 1);
  assert.ok(stats.totalPromptTokens >= 1000);
  assert.ok(stats.byProvider["openai"]);
  assert.ok(stats.byProvider["openai"].requests >= 1);
  assert.ok(stats.byApiKey?.["key_cursor_team"]);
  assert.equal(stats.byApiKey["key_cursor_team"].apiKeyName, "Cursor Team Key");
  assert.ok(stats.byApiKey["key_cursor_team"].requests >= 1);
  assert.ok(stats.byApiKey["key_cursor_team"].promptTokens >= 1000);

  const chart = UsageRepository.getChartData("24h");
  assert.equal(chart.length, 24);
  const totalChartTokens = chart.reduce((acc, c) => acc + c.tokens, 0);
  assert.ok(totalChartTokens >= 1200);
});

test("usageRepo - pending timeout threshold supports long-running reasoning models", () => {
  assert.ok(PENDING_TIMEOUT_MS >= 600_000, "Pending timeout should be at least 10 minutes (600,000ms)");
});

test("requestDetailsRepo - supports configurable retention ceiling via settings and env", () => {
  assert.ok(getMaxRecords() >= 1000, "Default max records should be at least 1000");

  SettingsRepository.setSetting("maxRequestDetails", 2500);
  assert.equal(getMaxRecords(), 2500, "Should read max records from SettingsRepository");

  // Reset to default
  SettingsRepository.setSetting("maxRequestDetails", null);
});

test("usageRepo - daily_usage_stats rollup and 90d period support", () => {
  assert.equal(SettingsRepository.getLogRetentionDays(), 10, "Default log retention should be 10 days");
  SettingsRepository.setLogRetentionDays(30);
  assert.equal(SettingsRepository.getLogRetentionDays(), 30);
  SettingsRepository.setLogRetentionDays(10);

  // Trigger backfillDailyStats
  UsageRepository.backfillDailyStats();

  const stats90d = UsageRepository.getUsageStats("90d");
  assert.ok(stats90d);
  assert.ok(typeof stats90d.totalRequests === "number");

  const chart90d = UsageRepository.getChartData("90d");
  assert.equal(chart90d.length, 90, "Chart data for 90d should have 90 buckets");
});


test("tokenExtractor - extracts Responses API without double-counting cachedTokens", async () => {
  const { extractUsageTokens } = await import("../src/core/usage/tokenExtractor.js");

  // OpenAI Responses API: input_tokens (1000) already includes cached_tokens (800)
  const responsesRes = extractUsageTokens({
    usage: {
      input_tokens: 1000,
      output_tokens: 200,
      input_tokens_details: { cached_tokens: 800 },
      output_tokens_details: { reasoning_tokens: 50 },
    },
  });
  assert.equal(responsesRes.promptTokens, 1000);
  assert.equal(responsesRes.cachedTokens, 800);
  assert.equal(responsesRes.completionTokens, 200);
  assert.equal(responsesRes.reasoningTokens, 50);

  // Anthropic Messages API: input_tokens (100) excludes cache_read (500) and cache_creation (200)
  const anthropicRes = extractUsageTokens({
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 500,
      cache_creation_input_tokens: 200,
    },
  });
  assert.equal(anthropicRes.promptTokens, 800);
  assert.equal(anthropicRes.cachedTokens, 500);
  assert.equal(anthropicRes.cacheCreationTokens, 200);
  assert.equal(anthropicRes.completionTokens, 50);
});

test("usageRepo - backfill preserves higher daily_usage_stats and deduplicates saveLog", async () => {
  const { getDatabase } = await import("../src/storage/database.js");
  const db = getDatabase();
  const uniqueSuffix = Date.now();
  const prov = `test_rollup_${uniqueSuffix}`;
  const model = `model_${uniqueSuffix}`;
  const logId = `dup-log-${uniqueSuffix}`;

  const logEntry = {
    id: logId,
    timestamp: Date.now(),
    clientTool: "cursor",
    requestedModel: model,
    actualModel: model,
    providerId: prov,
    promptTokens: 500,
    completionTokens: 100,
    tokensSavedByRtk: 50,
    cachedTokens: 0,
    cost: 0.01,
    accountId: "acc_1",
    accountName: "shared@example.com",
    durationMs: 100,
    status: "success" as const,
  };

  // Calling saveLog twice with the same ID must not double-increment daily_usage_stats
  LogRepository.saveLog(logEntry);
  LogRepository.saveLog(logEntry);

  const d = new Date(logEntry.timestamp);
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const rowAfterDup = db.get<{ requests: number; prompt_tokens: number }>(
    "SELECT requests, prompt_tokens FROM daily_usage_stats WHERE date = ? AND provider_id = ? AND actual_model = ?",
    dateStr,
    prov,
    model
  );
  assert.equal(rowAfterDup?.requests, 1);
  assert.equal(rowAfterDup?.prompt_tokens, 500);

  // Simulate an older DB where daily_usage_stats has higher totals than pruned request_logs
  db.run(
    "UPDATE daily_usage_stats SET requests = 10, prompt_tokens = 5000 WHERE date = ? AND provider_id = ? AND actual_model = ?",
    dateStr,
    prov,
    model
  );
  UsageRepository.backfillDailyStats();

  const rowAfterBackfill = db.get<{ requests: number; prompt_tokens: number }>(
    "SELECT requests, prompt_tokens FROM daily_usage_stats WHERE date = ? AND provider_id = ? AND actual_model = ?",
    dateStr,
    prov,
    model
  );
  assert.equal(rowAfterBackfill?.requests, 10);
  assert.equal(rowAfterBackfill?.prompt_tokens, 5000);

  // Two different accountIds sharing the same accountName must both appear in byAccount
  LogRepository.saveLog({
    ...logEntry,
    id: `acc2-log-${uniqueSuffix}`,
    accountId: "acc_2",
    accountName: "shared@example.com",
  });
  const stats = UsageRepository.getUsageStats("7d");
  const matchingAccountEntries = Object.values(stats.byAccount).filter(
    (b) => b.provider === prov && b.rawModel === model
  );
  assert.equal(matchingAccountEntries.length, 2);

  // Cleanup test rows
  db.run("DELETE FROM request_logs WHERE provider_id = ?", prov);
  db.run("DELETE FROM daily_usage_stats WHERE provider_id = ?", prov);
});
