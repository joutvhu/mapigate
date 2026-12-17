import test from "node:test";
import assert from "node:assert/strict";
import { calculateKiroCreditCost } from "../src/core/usage/pricing.js";
import {
  applyKiroEventUsage,
  emptyKiroUsage,
  readKiroResponseUsage,
} from "../src/providers/runtime/kiro/usage.js";

test("kiro usage - reads metadata tokens and metering credits without mixing them", () => {
  const usage = emptyKiroUsage(12);

  applyKiroEventUsage(usage, "metadataEvent", {
    tokenUsage: {
      uncachedInputTokens: 800,
      cacheReadInputTokens: 200,
      cacheWriteInputTokens: 50,
      outputTokens: 40,
      reasoningTokens: 10,
    },
  });
  applyKiroEventUsage(usage, "meteringEvent", { usage: 1.25, unit: "credit" });
  applyKiroEventUsage(usage, "meteringEvent", { usage: 900, unit: "token" });

  assert.deepEqual(usage, {
    promptTokens: 1050,
    completionTokens: 40,
    cachedTokens: 200,
    cacheCreationTokens: 50,
    reasoningTokens: 10,
    credits: 1.25,
  });
  assert.equal(calculateKiroCreditCost(usage.credits!), 0.05);
});

test("kiro usage - preserves Responses API cache details and credit metering", () => {
  const usage = readKiroResponseUsage({
    usage: {
      input_tokens: 1000,
      input_tokens_details: { cached_tokens: 250 },
      output_tokens: 80,
      output_tokens_details: { reasoning_tokens: 30 },
    },
    metering: { usage: 0.5, unit: "credits" },
  });

  assert.equal(usage.promptTokens, 1000);
  assert.equal(usage.cachedTokens, 250);
  assert.equal(usage.completionTokens, 80);
  assert.equal(usage.reasoningTokens, 30);
  assert.equal(usage.credits, 0.5);
  assert.equal(calculateKiroCreditCost(usage.credits), 0.02);
});
