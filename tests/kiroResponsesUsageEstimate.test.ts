import test from "node:test";
import assert from "node:assert/strict";
import { calculateKiroCreditCost } from "../src/core/usage/pricing.js";
import {
  emptyKiroUsage,
  readKiroResponseUsage,
  resolveKiroContextWindow,
} from "../src/providers/runtime/kiro/usage.js";

// Mirrors the real captured Kiro `/v1/responses` terminal event: credits + context percentage
// live under `response.usage`, with no token counts anywhere.
function kiroTerminalResponse(pct: number, credits: number): any {
  return {
    status: "completed",
    usage: {
      "kiro:credits": { value: credits, unit: "credit", unit_plural: "credits" },
      "kiro:context_usage_percentage": pct,
    },
  };
}

test("kiro responses - parses kiro:credits from terminal payload and drives credit-based cost", () => {
  const usage = readKiroResponseUsage(kiroTerminalResponse(16.0571, 0.4074148199004974), 0, {
    contextWindow: 200000,
  });
  assert.equal(usage.credits, 0.4074148199004974);
  // Credits flow into calculateKiroCreditCost (0.04 USD/credit).
  assert.equal(calculateKiroCreditCost(usage.credits!), 0.016297);
});

test("kiro responses - derives non-zero prompt tokens from context_usage_percentage × window", () => {
  const contextWindow = resolveKiroContextWindow("auto");
  assert.ok(contextWindow && contextWindow > 0, "auto must resolve to a positive context window");

  const usage = readKiroResponseUsage(kiroTerminalResponse(16.0571, 0.4), 0, { contextWindow });
  assert.equal(usage.promptTokens, Math.round((16.0571 / 100) * contextWindow));
  assert.ok(usage.promptTokens > 0, "IN must not be 0 when context percentage is present");
});

test("kiro responses - context estimate overrides RTK baseline fallback", () => {
  // fallbackPromptTokens (RTK baseline) is 905; context% estimate should win over it.
  const usage = readKiroResponseUsage(kiroTerminalResponse(16.0571, 0.4), 905, { contextWindow: 200000 });
  assert.equal(usage.promptTokens, Math.round((16.0571 / 100) * 200000));
});

test("kiro responses - no context% and no RTK baseline does not crash and does not fabricate", () => {
  const empty = emptyKiroUsage(0);
  // Payload with neither token counts, credits, nor context percentage.
  const usage = readKiroResponseUsage({ status: "completed", usage: {} }, empty.promptTokens, {
    contextWindow: 200000,
  });
  assert.equal(usage.promptTokens, 0);
  assert.equal(usage.credits, undefined);
});

test("kiro responses - real input_tokens wins over context% estimate", () => {
  const payload = {
    status: "completed",
    usage: {
      input_tokens: 1270,
      input_tokens_details: { cached_tokens: 100 },
      output_tokens: 42,
      "kiro:context_usage_percentage": 16.0571,
      "kiro:credits": { value: 0.4, unit: "credit" },
    },
  };
  const usage = readKiroResponseUsage(payload, 0, { contextWindow: 200000 });
  assert.equal(usage.promptTokens, 1270);
  assert.equal(usage.cachedTokens, 100);
  assert.equal(usage.completionTokens, 42);
  assert.equal(usage.credits, 0.4);
});

test("kiro responses - missing context window falls back to prior RTK baseline behavior", () => {
  const usage = readKiroResponseUsage(kiroTerminalResponse(16.0571, 0.4), 905, {});
  // No resolved window -> keep RTK baseline rather than inventing a value.
  assert.equal(usage.promptTokens, 905);
  assert.equal(usage.credits, 0.4);
});
