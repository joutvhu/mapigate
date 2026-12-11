process.env.NODE_ENV = "test";

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { getDatabase } from "../src/storage/database.js";
import { getCapabilitiesForModel } from "../src/core/capabilities/index.js";
import {
  getSupportedEffortsForTarget,
  isRegistryFixedVariantModel,
  resolveTargetEffortFromContext,
} from "../src/core/thinking/effortResolver.js";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";
import { modelRouter } from "../src/server/routes/apiModels.js";
import { CodexProvider } from "../src/providers/runtime/codex/provider.js";
import { OpenAiCompatibleProvider } from "../src/providers/core/base/openAiProvider.js";
import { AzureProvider } from "../src/providers/runtime/azure/provider.js";
import { OllamaProvider } from "../src/providers/runtime/ollama/provider.js";
import { OpencodeGoProvider } from "../src/providers/catalog/opencode-go/provider.js";
import { buildOpenCodeGoResponsesPayload } from "../src/providers/catalog/opencode-go/responsesPayload.js";
import { buildKiroCreateResponsePayload } from "../src/providers/runtime/kiro/createResponseConverter.js";
import {
  stripRejectedReasoningControl,
  proposeRequestCorrection,
} from "../src/core/resilience/requestCorrector.js";
import { resolveSupportedEffortsForValue } from "../src/web/src/components/EffortSelector.js";
import type { ProviderRequestContext } from "../src/providers/core/types.js";

function makeCtx(overrides: Partial<ProviderRequestContext> = {}): ProviderRequestContext {
  return {
    requestId: "req_regression_test",
    startTime: Date.now(),
    clientFormat: "openai",
    targetFormat: "openai",
    targetModel: "gpt-4o",
    rawModel: "gpt-4o",
    body: { messages: [{ role: "user", content: "hi" }], stream: true },
    req: { headers: {}, path: "/v1/chat/completions", method: "POST" } as any,
    clientTool: "codex",
    rtkStats: { compressedTokens: 0, tokensSaved: 0 },
    ...overrides,
  };
}

async function fetchAvailableModelsFromRoute(): Promise<any[]> {
  const app = express();
  app.use("/api/models", modelRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as any;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/models/available`);
    assert.equal(res.status, 200);
    return (await res.json()) as any[];
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const ISOLATED_PROVIDERS = [
  "codex",
  "anthropic",
  "antigravity",
  "xkiro",
  "blackbox",
  "tokenrouter",
  "grok-cli",
  "deepseek",
  "opencode-zen",
  "opencode-go",
  "bluesminds",
  "alicode",
  "iflow",
  "devin",
];

let savedProviderRows: any[] = [];
let savedAccountRows: any[] = [];

before(() => {
  const db = getDatabase();
  const placeholders = ISOLATED_PROVIDERS.map(() => "?").join(", ");
  savedProviderRows = db.all(`SELECT * FROM providers WHERE id IN (${placeholders})`, ...ISOLATED_PROVIDERS);
  savedAccountRows = db.all(`SELECT * FROM provider_accounts WHERE provider_id IN (${placeholders})`, ...ISOLATED_PROVIDERS);
  db.run(`DELETE FROM provider_accounts WHERE provider_id IN (${placeholders})`, ...ISOLATED_PROVIDERS);
  db.run(`DELETE FROM providers WHERE id IN (${placeholders})`, ...ISOLATED_PROVIDERS);
});

after(() => {
  const db = getDatabase();
  const placeholders = ISOLATED_PROVIDERS.map(() => "?").join(", ");
  db.run(`DELETE FROM provider_accounts WHERE provider_id IN (${placeholders})`, ...ISOLATED_PROVIDERS);
  db.run(`DELETE FROM providers WHERE id IN (${placeholders})`, ...ISOLATED_PROVIDERS);
  for (const row of savedProviderRows) {
    const cols = Object.keys(row);
    db.run(
      `INSERT OR REPLACE INTO providers (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      ...cols.map((c) => row[c])
    );
  }
  for (const row of savedAccountRows) {
    const cols = Object.keys(row);
    db.run(
      `INSERT OR REPLACE INTO provider_accounts (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      ...cols.map((c) => row[c])
    );
  }
});

test("(a) Reported codex/gpt-6.1-terra clamps ultra -> max and supports none/minimal", () => {
  const terraCaps = getCapabilitiesForModel("codex", "gpt-6.1-terra");
  assert.equal(terraCaps.reasoning, true);
  assert.deepEqual(
    getSupportedEffortsForTarget("codex", "gpt-6.1-terra", terraCaps),
    ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
  );

  const codex = new CodexProvider();
  const providerMeta = {
    id: "codex",
    name: "OpenAI Codex",
    baseUrl: "",
    format: "openai-responses",
    thinkingMode: "auto",
  } as any;

  const ultraClamped = codex.transformRequestBody(
    makeCtx({
      targetModel: "gpt-6.1-terra",
      clientFormat: "responses",
      targetFormat: "openai-responses",
      body: {
        model: "codex/gpt-6.1-terra",
        input: "hello",
        reasoning: { effort: "ultra" },
      },
      provider: providerMeta,
    })
  );
  assert.equal(ultraClamped.model, "gpt-6.1-terra");
  assert.deepEqual(ultraClamped.reasoning, { effort: "max", summary: "auto" });

  for (const eff of ["none", "minimal"] as const) {
    const out = codex.transformRequestBody(
      makeCtx({
        targetModel: "gpt-6.1-terra",
        clientFormat: "responses",
        targetFormat: "openai-responses",
        body: {
          model: "codex/gpt-6.1-terra",
          input: "hello",
          reasoning: { effort: eff },
        },
        provider: providerMeta,
      })
    );
    assert.deepEqual(out.reasoning, { effort: eff, summary: "auto" });
  }
});

test("(b) /api/models/available & getSupportedEffortsForTarget expose accurate per-provider/per-model choices", async () => {
  // 1. claude-3-7-sonnet is budget-only -> undefined supportedEfforts
  const claude37Caps = getCapabilitiesForModel("claude", "claude-3-7-sonnet");
  assert.equal(claude37Caps.thinkingFormat, "claude-budget");
  assert.equal(getSupportedEffortsForTarget("claude", "claude-3-7-sonnet", claude37Caps), undefined);
  const anthropic37Caps = getCapabilitiesForModel("anthropic", "claude-3-7-sonnet");
  assert.equal(getSupportedEffortsForTarget("anthropic", "claude-3-7-sonnet", anthropic37Caps), undefined);

  // 2. antigravity variant bases vs fixed models
  assert.deepEqual(
    getSupportedEffortsForTarget(
      "antigravity",
      "gemini-4-neon",
      getCapabilitiesForModel("antigravity", "gemini-4-neon")
    ),
    ["low", "medium", "high", "xhigh"]
  );
  assert.deepEqual(
    getSupportedEffortsForTarget(
      "antigravity",
      "gemini-3.1-pro",
      getCapabilitiesForModel("antigravity", "gemini-3.1-pro")
    ),
    ["low", "high"]
  );
  assert.equal(
    getSupportedEffortsForTarget(
      "antigravity",
      "claude-sonnet-4-6",
      getCapabilitiesForModel("antigravity", "claude-sonnet-4-6")
    ),
    undefined
  );
  assert.equal(
    getSupportedEffortsForTarget(
      "antigravity",
      "claude-opus-4-6-thinking",
      getCapabilitiesForModel("antigravity", "claude-opus-4-6-thinking")
    ),
    undefined
  );
  assert.equal(
    getSupportedEffortsForTarget(
      "antigravity",
      "gpt-oss-120b-medium",
      getCapabilitiesForModel("antigravity", "gpt-oss-120b-medium")
    ),
    undefined
  );

  // 3. xkiro & anthropic & codex image model
  const xkO3MiniCaps = getCapabilitiesForModel("xkiro", "openai/o3-mini");
  assert.equal(xkO3MiniCaps.reasoning, true);
  assert.deepEqual(
    getSupportedEffortsForTarget("xkiro", "openai/o3-mini", xkO3MiniCaps),
    ["low", "medium", "high"]
  );

  const xkClaude37Caps = getCapabilitiesForModel("xkiro", "anthropic/claude-3-7-sonnet");
  assert.equal(xkClaude37Caps.thinkingFormat, "claude-budget");
  assert.equal(getSupportedEffortsForTarget("xkiro", "anthropic/claude-3-7-sonnet", xkClaude37Caps), undefined);

  const opus5Caps = getCapabilitiesForModel("anthropic", "claude-opus-5");
  assert.deepEqual(
    getSupportedEffortsForTarget("anthropic", "claude-opus-5", opus5Caps),
    ["low", "medium", "high", "xhigh", "max"]
  );

  const imageCaps = getCapabilitiesForModel("codex", "gpt-6-sol-image");
  assert.equal(imageCaps.imageOutput, true);
  assert.equal(imageCaps.reasoning, false);
  assert.equal(getSupportedEffortsForTarget("codex", "gpt-6-sol-image", imageCaps), undefined);

  // 4. Verify /api/models/available alignment
  const available = await fetchAvailableModelsFromRoute();
  const byValue = new Map<string, any>(available.map((m) => [m.value, m]));

  const apiTerra = byValue.get("codex/gpt-6.1-terra");
  assert.ok(apiTerra);
  assert.deepEqual(apiTerra.supportedEfforts, ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

  const apiSolImage = byValue.get("codex/gpt-6-sol-image");
  assert.ok(apiSolImage);
  assert.equal(apiSolImage.caps.reasoning, false);
  assert.equal(apiSolImage.supportedEfforts, undefined);

  const apiClaude37 = byValue.get("anthropic/claude-3-7-sonnet");
  assert.ok(apiClaude37);
  assert.equal(apiClaude37.supportedEfforts, undefined);

  const apiOpus5 = byValue.get("anthropic/claude-opus-5");
  assert.ok(apiOpus5);
  assert.deepEqual(apiOpus5.supportedEfforts, ["low", "medium", "high", "xhigh", "max"]);

  const apiAgNeon = byValue.get("antigravity/gemini-4-neon");
  assert.ok(apiAgNeon);
  assert.deepEqual(apiAgNeon.supportedEfforts, ["low", "medium", "high", "xhigh"]);

  const apiAgSonnet46 = byValue.get("antigravity/claude-sonnet-4-6");
  assert.ok(apiAgSonnet46);
  assert.equal(apiAgSonnet46.supportedEfforts, undefined);

  const apiXkO3 = byValue.get("xkiro/openai/o3-mini");
  assert.ok(apiXkO3);
  assert.deepEqual(apiXkO3.supportedEfforts, ["low", "medium", "high"]);

  const apiXkClaude37 = byValue.get("xkiro/anthropic/claude-3-7-sonnet");
  assert.ok(apiXkClaude37);
  assert.equal(apiXkClaude37.supportedEfforts, undefined);
});

test("(c) Unknown capabilities return thinkingOptions: [] and supportedEfforts: undefined without invented defaults", async () => {
  for (const id of ["blackbox", "tokenrouter", "grok-cli", "deepseek"]) {
    const prov = ProviderRepository.getProviderWithDefaults(id);
    assert.ok(prov, `Expected provider ${id} to exist in registry`);
    assert.deepEqual(prov.thinkingOptions, []);
    assert.equal(prov.thinkingMode, "auto");
  }

  // Fixed-variant model must not be overridden by providerThinkingMode
  const fixedRes = resolveTargetEffortFromContext({
    providerId: "grok-cli",
    targetModel: "grok-4.5-low",
    providerThinkingMode: "high",
  });
  assert.equal(fixedRes.effort, undefined);

  // /api/models/available must omit supportedEfforts for unverified models
  const available = await fetchAvailableModelsFromRoute();
  const byValue = new Map<string, any>(available.map((m) => [m.value, m]));

  // tokenrouter/claude-haiku-4.5 is non-reasoning
  const trHaiku = byValue.get("tokenrouter/claude-haiku-4.5");
  if (trHaiku) {
    assert.equal(trHaiku.caps.reasoning, false);
    assert.equal(trHaiku.supportedEfforts, undefined);
  }

  // EffortSelector helper respects availableModels without fabricating fallback options
  assert.equal(resolveSupportedEffortsForValue("anthropic/claude-3-7-sonnet", available), undefined);
  assert.equal(resolveSupportedEffortsForValue("codex/gpt-6-sol-image", available), undefined);
  assert.deepEqual(
    resolveSupportedEffortsForValue("codex/gpt-6.1-terra", available),
    ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
  );
  assert.equal(
    resolveSupportedEffortsForValue("custom/unverified-model", [
      { value: "custom/unverified-model", caps: { reasoning: true } },
    ]),
    undefined
  );
  assert.equal(
    resolveSupportedEffortsForValue("custom/non-reasoning", [
      { value: "custom/non-reasoning", caps: { reasoning: false }, supportedEfforts: ["high"] },
    ]),
    undefined
  );
});

test("(d) Request-path enforcement across opencode-go, kiro, azure, ollama, OpenAiCompatibleProvider, and requestCorrector", () => {
  // 1. opencode-go Responses payload clamps ultra -> max/xhigh per model & omits on non-reasoning
  const ocGoResponses = buildOpenCodeGoResponsesPayload(
    { input: "hi", reasoning: { effort: "ultra" } },
    "gpt-6-luna",
    "responses"
  );
  assert.equal(ocGoResponses.model, "gpt-6-luna");
  assert.equal(ocGoResponses.reasoning?.effort, "xhigh");

  const ocGoNonReasoning = buildOpenCodeGoResponsesPayload(
    { input: "hi", reasoning: { effort: "high" } },
    "gpt-4o",
    "responses"
  );
  assert.equal(ocGoNonReasoning.reasoning, undefined);

  // opencode-go /messages (claude format)
  const ocGo = new OpencodeGoProvider();
  const ocGoClaude46 = ocGo.transformRequestBody(
    makeCtx({
      targetModel: "claude-sonnet-4-6",
      targetFormat: "claude",
      clientFormat: "openai",
      body: { messages: [{ role: "user", content: "hi" }], reasoning_effort: "xhigh" },
      provider: { id: "opencode-go", name: "OpenCode Go", baseUrl: "", format: "openai", thinkingMode: "auto" } as any,
    })
  );
  assert.deepEqual(ocGoClaude46.output_config, { effort: "max" });
  assert.equal("reasoning_effort" in ocGoClaude46, false);

  const ocGoClaude37 = ocGo.transformRequestBody(
    makeCtx({
      targetModel: "claude-3-7-sonnet",
      targetFormat: "claude",
      clientFormat: "anthropic",
      body: {
        messages: [{ role: "user", content: "hi" }],
        output_config: { effort: "high" },
      },
      provider: { id: "opencode-go", name: "OpenCode Go", baseUrl: "", format: "openai", thinkingMode: "auto" } as any,
    })
  );
  assert.equal(ocGoClaude37.output_config, undefined);

  // 2. kiro buildKiroCreateResponsePayload clamps ultra -> max & preserves disabled -> high rule
  const kiroOpus5 = buildKiroCreateResponsePayload(
    { input: "hi", reasoning: { effort: "ultra" } },
    "claude-opus-5",
    true
  );
  assert.equal(kiroOpus5.reasoning?.effort, "max");

  const kiroDisabled = buildKiroCreateResponsePayload(
    { input: "hi", reasoning: { type: "disabled", effort: "xhigh" } },
    "claude-opus-5",
    true
  );
  assert.equal(kiroDisabled.reasoning?.effort, "high");

  const kiroNonReasoning = buildKiroCreateResponsePayload(
    { input: "hi", reasoning: { effort: "high" } },
    "claude-haiku-4-5",
    true
  );
  assert.equal(kiroNonReasoning.reasoning, undefined);

  // 3. azure & ollama clamp/strip effort and delete stray reasoning
  const azure = new AzureProvider();
  const azureO3 = azure.transformRequestBody(
    makeCtx({
      targetModel: "o3-mini",
      body: { messages: [{ role: "user", content: "hi" }], reasoning: { effort: "ultra" } },
      provider: { id: "azure", name: "Azure", baseUrl: "", format: "openai", thinkingMode: "auto" } as any,
    })
  );
  assert.equal(azureO3.reasoning_effort, "high");
  assert.equal("reasoning" in azureO3, false);

  const azureGpt4o = azure.transformRequestBody(
    makeCtx({
      targetModel: "gpt-4o",
      body: { messages: [{ role: "user", content: "hi" }], reasoning_effort: "high", reasoning: { effort: "high" } },
      provider: { id: "azure", name: "Azure", baseUrl: "", format: "openai", thinkingMode: "auto" } as any,
    })
  );
  assert.equal("reasoning_effort" in azureGpt4o, false);
  assert.equal("reasoning" in azureGpt4o, false);

  const ollama = new OllamaProvider();
  const ollamaGpt4o = ollama.transformRequestBody(
    makeCtx({
      targetModel: "gpt-4o",
      body: { messages: [{ role: "user", content: "hi" }], reasoning_effort: "high", reasoning: { effort: "high" } },
      provider: { id: "ollama", name: "Ollama", baseUrl: "", format: "openai", thinkingMode: "auto" } as any,
    })
  );
  assert.equal("reasoning_effort" in ollamaGpt4o, false);
  assert.equal("reasoning" in ollamaGpt4o, false);

  const ollamaO3 = ollama.transformRequestBody(
    makeCtx({
      targetModel: "o3-mini",
      body: { messages: [{ role: "user", content: "hi" }], reasoning: { effort: "ultra" } },
      provider: { id: "ollama", name: "Ollama", baseUrl: "", format: "openai", thinkingMode: "auto" } as any,
    })
  );
  assert.equal(ollamaO3.reasoning_effort, "high");
  assert.equal("reasoning" in ollamaO3, false);

  // 4. OpenAiCompatibleProvider deletes stray reasoning on Chat Completions
  const openAiCompat = new OpenAiCompatibleProvider({ id: "openai", name: "OpenAI", format: "openai" });
  const openAiOut = openAiCompat.transformRequestBody(
    makeCtx({
      targetModel: "o3-mini",
      targetFormat: "openai",
      body: { messages: [{ role: "user", content: "hi" }], reasoning: { effort: "high" } },
      provider: { id: "openai", name: "OpenAI", baseUrl: "", format: "openai", thinkingMode: "auto" } as any,
    })
  );
  assert.equal(openAiOut.reasoning_effort, "high");
  assert.equal("reasoning" in openAiOut, false);

  // 5. requestCorrector recovers from exact upstream 400 error with param: "reasoning.effort"
  const codexErrorBody = JSON.stringify({
    error: {
      message: "Invalid value: 'ultra'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'.",
      type: "invalid_request_error",
      param: "reasoning.effort",
      code: "invalid_value",
    },
  });
  const sentBody = {
    model: "gpt-6.1-terra",
    input: "hi",
    reasoning: { effort: "ultra", summary: "auto" },
  };
  const stripped = stripRejectedReasoningControl(400, codexErrorBody, sentBody);
  assert.ok(stripped);
  assert.equal("reasoning" in stripped, false);

  const correction = proposeRequestCorrection({
    providerId: "codex",
    model: "gpt-6.1-terra",
    status: 400,
    errorText: codexErrorBody,
    sentBody,
    usedSteps: new Set(),
  });
  assert.ok(correction);
  assert.equal(correction.step, "reasoning");
  assert.equal("reasoning" in correction.body, false);
});

test("(e) Canonical -max and -thinking models are not misclassified as fixed variants", async () => {
  // 1. Non-variant -max and -thinking models must NOT be suppressed as fixed variants
  assert.equal(isRegistryFixedVariantModel("gpt-5.1-codex-max", "opencode-zen"), false);
  assert.equal(isRegistryFixedVariantModel("qwen3.8-max", "opencode-go"), false);
  assert.equal(isRegistryFixedVariantModel("qwen3.7-max", "alicode"), false);
  assert.equal(isRegistryFixedVariantModel("qwen3-max", "iflow"), false);
  assert.equal(isRegistryFixedVariantModel("kimi-k2-thinking", "bluesminds"), false);

  // opencode-zen/gpt-5.1-codex-max clamps client "ultra" -> "xhigh" and preserves explicit "(low)"
  const codexMaxUltra = resolveTargetEffortFromContext({
    providerId: "opencode-zen",
    targetModel: "gpt-5.1-codex-max",
    body: { reasoning: { effort: "ultra" } },
  });
  assert.equal(codexMaxUltra.cleanModel, "gpt-5.1-codex-max");
  assert.equal(codexMaxUltra.effort, "xhigh");

  const codexMaxExplicit = resolveTargetEffortFromContext({
    providerId: "opencode-zen",
    targetModel: "gpt-5.1-codex-max(low)",
  });
  assert.equal(codexMaxExplicit.cleanModel, "gpt-5.1-codex-max");
  assert.equal(codexMaxExplicit.effort, "low");

  // opencode-go/qwen3.8-max honors explicit "(low)" suffix and client effort
  const qwenMaxExplicit = resolveTargetEffortFromContext({
    providerId: "opencode-go",
    targetModel: "qwen3.8-max(low)",
  });
  assert.equal(qwenMaxExplicit.cleanModel, "qwen3.8-max");
  assert.equal(qwenMaxExplicit.effort, "low");

  // bluesminds/kimi-k2-thinking strips disallowed "none" (thinkingCanDisable: false) and honors "(low)"
  const kimiDisable = resolveTargetEffortFromContext({
    providerId: "bluesminds",
    targetModel: "kimi-k2-thinking",
    body: { reasoning: { effort: "none" } },
  });
  assert.equal(kimiDisable.cleanModel, "kimi-k2-thinking");
  assert.equal(kimiDisable.effort, null);

  const kimiExplicit = resolveTargetEffortFromContext({
    providerId: "bluesminds",
    targetModel: "kimi-k2-thinking(low)",
  });
  assert.equal(kimiExplicit.cleanModel, "kimi-k2-thinking");
  assert.equal(kimiExplicit.effort, "low");

  // /api/models/available and EffortSelector expose supportedEfforts for gpt-5.1-codex-max
  const available = await fetchAvailableModelsFromRoute();
  const byValue = new Map<string, any>(available.map((m) => [m.value, m]));
  const apiCodexMax = byValue.get("opencode-zen/gpt-5.1-codex-max");
  assert.ok(apiCodexMax);
  assert.deepEqual(apiCodexMax.supportedEfforts, ["none", "minimal", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(
    resolveSupportedEffortsForValue("opencode-zen/gpt-5.1-codex-max"),
    ["none", "minimal", "low", "medium", "high", "xhigh"]
  );

  // 2. True registry-backed fixed variants (sibling suffixed models or distinct upstreamModelId base) DO suppress overrides
  assert.equal(isRegistryFixedVariantModel("grok-4.5-low", "grok-cli"), true);
  assert.equal(isRegistryFixedVariantModel("gemini-4-neon-low", "antigravity"), true);
  assert.equal(isRegistryFixedVariantModel("deepseek-v4-pro-max", "deepseek"), true);
  assert.equal(isRegistryFixedVariantModel("gpt-5.5-low", "devin"), true);

  for (const [pid, model] of [
    ["grok-cli", "grok-4.5-low"],
    ["antigravity", "gemini-4-neon-low"],
    ["deepseek", "deepseek-v4-pro-max"],
    ["devin", "gpt-5.5-low"],
  ] as const) {
    const res = resolveTargetEffortFromContext({
      providerId: pid,
      targetModel: model,
      body: { reasoning: { effort: "ultra" } },
      providerThinkingMode: "high",
    });
    assert.equal(res.effort, undefined, `Expected fixed variant ${pid}/${model} to suppress effort overrides`);
  }
});
