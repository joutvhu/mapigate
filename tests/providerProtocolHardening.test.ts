import test from "node:test";
import assert from "node:assert/strict";

import {
  createStreamTrackingState,
  extractTokensFromChunk,
} from "../src/server/proxy/streaming/streamState.js";
import { createAnthropicToOpenAiState } from "../src/core/adapters/anthropic/types.js";
import { anthropicChunkToOpenAiEvent } from "../src/core/adapters/anthropic/streamAnthropicToOpenAi.js";
import { openAiChunkToAnthropicEvent } from "../src/core/adapters/anthropic/streamOpenAiToAnthropic.js";
import { openAiResponseToAnthropic } from "../src/core/adapters/anthropic/responseConverters.js";
import { translateAnthropicToOpenAi } from "../src/core/adapters/anthropic/requestAnthropicToOpenAi.js";
import { translateOpenAiToAnthropic } from "../src/core/adapters/anthropic/requestOpenAiToAnthropic.js";
import {
  applyAntigravityPromptRewrites,
  cleanJSONSchemaForAntigravity,
} from "../src/providers/runtime/antigravity/schema.js";
import { isModelScopedError } from "../src/core/resilience/modelLockout.js";
import { NvidiaProvider } from "../src/providers/catalog/nvidia/provider.js";
import { getCapabilitiesForModel } from "../src/core/capabilities/index.js";
import { getClineUsage, getClineAccessToken } from "../src/providers/runtime/cline/quota.js";
import { getSyntheticUsage } from "../src/providers/catalog/synthetic/quota.js";
import { OpenCodeProvider, buildOpenCodeHeaders } from "../src/providers/runtime/opencode/provider.js";
import {
  forgetOpencodeSession,
  getStableSessionId,
} from "../src/providers/runtime/opencode/sessions.js";
import { OPENCODE_SESSION_RE } from "../src/providers/runtime/opencode/types.js";
import { metadata as claudeMetadata } from "../src/providers/runtime/claude/metadata.js";
import { resolveClaudeCliVersion } from "../src/providers/runtime/claude/stainlessHeaders.js";
import { unpackRawToken } from "../src/providers/core/base/tokenExtractor.js";
import { resolveTargetModelAndProvider } from "../src/server/proxy/executorHelpers.js";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";

test("streamState handles message_delta cache accounting, placeholder zero cache, and RTK initialPromptTokens", () => {
  // Case 1: message_start pre-cache total (1000) -> message_delta non-cached (200) + cache_read (800)
  const state1 = createStreamTrackingState();
  extractTokensFromChunk({ type: "message_start", message: { usage: { input_tokens: 1000 } } }, state1);
  extractTokensFromChunk(
    {
      type: "message_delta",
      usage: { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 50 },
    },
    state1
  );
  assert.equal(state1.promptTokens, 1000);
  assert.equal(state1.cachedTokens, 800);
  assert.equal(state1.completionTokens, 50);

  // Case 2: RTK sets initialPromptTokens=300, upstream sends usage only in message_delta
  const state2 = createStreamTrackingState(300);
  extractTokensFromChunk(
    { type: "message_delta", usage: { input_tokens: 1234, output_tokens: 42 } },
    state2
  );
  assert.equal(state2.promptTokens, 1234);
  assert.equal(state2.completionTokens, 42);

  // Case 3: message_start sends placeholder cache_read_input_tokens: 0, real cache arrives in message_delta
  const state3 = createStreamTrackingState();
  extractTokensFromChunk(
    {
      type: "message_start",
      message: { usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    },
    state3
  );
  extractTokensFromChunk(
    {
      type: "message_delta",
      usage: { input_tokens: 100, cache_read_input_tokens: 800, output_tokens: 25 },
    },
    state3
  );
  assert.equal(state3.promptTokens, 900);
  assert.equal(state3.cachedTokens, 800);
  assert.ok(state3.cachedTokens <= state3.promptTokens);

  // Case 4: Mistral array delta.content capture in streamState
  const state4 = createStreamTrackingState();
  extractTokensFromChunk(
    {
      choices: [
        {
          delta: {
            content: [
              { type: "thinking", thinking: "reason" },
              { type: "text", text: "answer" },
            ],
          },
        },
      ],
    },
    state4
  );
  assert.equal(state4.capturedReasoningText, "reason");
  assert.equal(state4.capturedResponseText, "answer");
});

test("streamAnthropicToOpenAi applies message_delta cache fields even with placeholder zero cache", () => {
  const state = createAnthropicToOpenAiState();

  anthropicChunkToOpenAiEvent(
    {
      type: "message_start",
      message: { usage: { input_tokens: 100, cache_read_input_tokens: 0 } },
    },
    "req_cache_1",
    state
  );

  const events = anthropicChunkToOpenAiEvent(
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 400,
        output_tokens: 25,
      },
    },
    "req_cache_1",
    state
  );

  const payload = JSON.parse(events[0].replace(/^data:\s*/, "").trim());
  assert.equal(payload.usage.prompt_tokens, 500);
  assert.equal(payload.usage.completion_tokens, 25);
  assert.equal(payload.usage.prompt_tokens_details.cached_tokens, 400);
});

test("Mistral array delta.content and message.content emit thinking and text blocks", () => {
  const events = openAiChunkToAnthropicEvent(
    {
      choices: [
        {
          delta: {
            content: [
              { type: "thinking", thinking: [{ type: "text", text: "step 1" }] },
              { type: "text", text: "hello " },
              { type: "text", text: "world" },
            ],
          },
        },
      ],
    },
    "msg_mistral_1"
  );

  const joined = events.join("\n");
  assert.match(joined, /"type":"thinking_delta","thinking":"step 1"/);
  assert.match(joined, /"type":"text_delta","text":"hello world"/);

  const nonStream = openAiResponseToAnthropic({
    model: "mistral-large-4",
    choices: [
      {
        finish_reason: "stop",
        message: {
          content: [
            { type: "thinking", thinking: "reasoned" },
            { type: "text", text: "final answer" },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });

  assert.deepEqual(nonStream.content, [
    { type: "thinking", thinking: "reasoned" },
    { type: "text", text: "final answer" },
  ]);
});

test("Anthropic translators strip multi-element billing headers, preserve cache_control, and normalize nested tool_result", () => {
  // Billing-only block with cache_control carries cache_control to next non-empty block (no empty text block)
  const openAiOut = translateAnthropicToOpenAi(
    {
      model: "gpt-5",
      system: [
        {
          type: "text",
          text: "x-anthropic-billing-header: cc_version=2.1.322.abc; cch=12345;\n\n",
          cache_control: { type: "ephemeral" },
        },
        {
          type: "text",
          text: "You are helpful.",
        },
      ],
      messages: [{ role: "user", content: "hi" }],
    },
    { preserveCacheControl: true }
  );

  assert.equal(openAiOut.messages[0].content.length, 1);
  assert.equal(openAiOut.messages[0].content[0].text, "You are helpful.");
  assert.deepEqual(openAiOut.messages[0].content[0].cache_control, { type: "ephemeral" });

  // OpenAI -> Anthropic: billing header in element 2 of system array + nested tool_result in user message
  const claudeOut = translateOpenAiToAnthropic({
    model: "claude-sonnet-5-5",
    messages: [
      {
        role: "system",
        content: [
          { type: "text", text: "System rule." },
          { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.322.abc; cch=99999;" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_nested", status: "error", content: "failed" },
        ],
      },
      {
        role: "assistant",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "call_1", status: "error", content: "boom" },
    ],
  });

  assert.equal(claudeOut.system, "System rule.");
  const nestedUser = claudeOut.messages[0];
  assert.equal(nestedUser.content[0].is_error, true);
  assert.equal("status" in nestedUser.content[0], false);
  const toolRoleMsg = claudeOut.messages[2];
  assert.equal(toolRoleMsg.content[0].is_error, true);
});

test("Antigravity schema strips ~optional and prompt rewrites keep identity text untouched", () => {
  const cleaned = cleanJSONSchemaForAntigravity({
    type: "object",
    properties: {
      foo: { type: "string", "~optional": true, optional: true },
    },
  });
  assert.equal("~optional" in cleaned.properties.foo, false);
  assert.equal("optional" in cleaned.properties.foo, false);

  const prompt = [
    "You are Hermes Agent, built by Nous Research. Be direct: verify everything.",
    "<!-- End Hermes runtime environment -->",
    "# Google model operational directives",
    "Keep this user instruction intact.",
  ].join("\n");
  const rewritten = applyAntigravityPromptRewrites(prompt);
  assert.equal(rewritten, prompt, "identity/branding text must pass through untouched");
  assert.ok(rewritten.includes("Keep this user instruction intact."));

  const withBilling = "x-anthropic-billing-header: sk-ant-example\nKeep this user instruction intact.";
  const stripped = applyAntigravityPromptRewrites(withBilling);
  assert.equal(stripped.includes("x-anthropic-billing-header"), false);
  assert.ok(stripped.includes("Keep this user instruction intact."));
});

test("NVIDIA model-scoped degraded lockout and request field stripping", () => {
  assert.equal(isModelScopedError(400, "Model cluster is degraded", "nvidia"), true);
  assert.equal(isModelScopedError(400, "Model cluster is degraded", "openai"), false);

  const nvidia = new NvidiaProvider();
  const transformed = nvidia.transformRequestBody({
    targetModel: "nvidia/nemotron-3-ultra-550b-a55b",
    body: {
      model: "nvidia/nemotron-3-ultra-550b-a55b",
      client_metadata: { foo: 1 },
      prompt_cache_key: "k1",
      service_tier: "auto",
      anthropic_beta: "beta",
      thinking_budget: 1000,
      user_id: "u1",
      custom_field: "x",
      messages: [{ role: "assistant", reasoning: "thought" }],
    },
  } as any);

  for (const key of [
    "client_metadata",
    "prompt_cache_key",
    "service_tier",
    "anthropic_beta",
    "thinking_budget",
    "user_id",
    "custom_field",
  ]) {
    assert.equal(key in transformed, false);
  }
  assert.equal(transformed.messages[0].reasoning_content, "thought");
  assert.equal("reasoning" in transformed.messages[0], false);
});

test("Capabilities and Claude metadata include mistral-large-4, unprefixed nvidia, fable-5-2 + 5-1, and ag claude-5-5 effort cap", () => {
  // Without provider prefix
  const mistral = getCapabilitiesForModel(null, "mistral-large-4");
  assert.equal(mistral.contextWindow, 1048576);
  assert.equal(mistral.vision, true);

  // Unprefixed nvidia id
  const nemotron = getCapabilitiesForModel("nvidia", "nemotron-3-ultra-550b-a55b");
  assert.equal(nemotron.contextWindow, 1000000);
  assert.equal(nemotron.tools, true);

  // Dated claude-fable-5-2 variant
  const fable52 = getCapabilitiesForModel("claude", "claude-fable-5-2-20260501");
  assert.equal(fable52.contextWindow, 1000000);
  assert.equal(fable52.thinkingFormat, "claude-adaptive");
  assert.equal(fable52.thinkingCanDisable, false);

  // Both claude-fable-5-2 and claude-fable-5-1 remain in claudeMetadata.models
  const claudeModelIds = claudeMetadata.models.map((m) => m.id);
  assert.ok(claudeModelIds.includes("claude-fable-5-2"));
  assert.ok(claudeModelIds.includes("claude-fable-5-1"));

  // Dot + tier variant on Antigravity removes xhigh
  const agSonnet55 = getCapabilitiesForModel("antigravity", "claude-sonnet-5.5-high");
  assert.deepEqual(agSonnet55.supportedEfforts, ["low", "medium", "high", "max"]);
});

test("ClinePass and Synthetic quota parsers handle happy paths and error/invalid edge cases", async () => {
  assert.equal(getClineAccessToken("Bearer eyJTest.payload.sig"), "workos:eyJTest.payload.sig");
  assert.equal(unpackRawToken('{"accessToken":""}'), "");
  assert.equal(unpackRawToken("{broken-json}"), "");

  const clineQuota = await getClineUsage("eyJTest.payload.sig", {
    fetchFn: (async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            limits: [
              { type: "five_hour", percentUsed: 25, resetsAt: "2026-12-01T00:00:00Z" },
              { type: "weekly", percentUsed: "bad-value", resetsAt: "2026-12-07T00:00:00Z" },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as any,
  });
  assert.equal(clineQuota.quotas?.["Session (5h)"]?.remainingPercentage, 75);
  assert.equal(clineQuota.quotas?.["Weekly (7d)"], undefined);

  const cline401 = await getClineUsage("clp_bad", {
    fetchFn: (async () => new Response("unauthorized", { status: 401 })) as any,
  });
  assert.match(cline401.message || "", /expired/i);

  const synQuota = await getSyntheticUsage("syn_test_key", {
    fetchFn: (async () =>
      new Response(
        JSON.stringify({
          subscription: { limit: 0, requests: 0 },
          search: { hourly: { limit: 250, requests: 50, renewsAt: "2026-12-01T01:00:00Z" } },
          planWeeklyLimit: { nextRegenAt: "2026-12-07T00:00:00Z", percentRemaining: "N/A" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as any,
  });
  assert.equal(synQuota.quotas?.["Subscription"], undefined);
  assert.equal(synQuota.quotas?.["Search (hourly)"]?.used, 50);
  assert.equal(synQuota.quotas?.["Weekly"], undefined);
});

test("OpenCode headers isolate sessions, handle handleUpstreamError eviction, and never leak acc_opencode_free", async () => {
  const headers = buildOpenCodeHeaders({}, "acc_opencode_free");
  assert.match(headers["x-opencode-session"], OPENCODE_SESSION_RE);
  assert.notEqual(headers["x-opencode-session"], "acc_opencode_free");

  const provider = new OpenCodeProvider();
  const reqA: any = { headers: { "x-session-id": "conv-A" } };
  const reqB: any = { headers: { "x-session-id": "conv-B" } };
  const ctxA: any = {
    req: reqA,
    targetModel: "deepseek-v4.1-flash-free",
    clientTool: "claude",
    body: {},
    account: { id: "acc_opencode_free" },
  };
  const ctxB: any = {
    req: reqB,
    targetModel: "deepseek-v4.1-flash-free",
    clientTool: "cursor",
    body: {},
    account: { id: "acc_opencode_free" },
  };

  const hdrsA1 = await provider.buildHeaders(ctxA);
  const hdrsB1 = await provider.buildHeaders(ctxB);
  assert.notEqual(hdrsA1["x-opencode-session"], hdrsB1["x-opencode-session"]);

  // 403 evicts reqA's session so next buildHeaders mints a new one, while reqB stays intact
  const shouldRetry = await provider.handleUpstreamError(ctxA, 403, "Forbidden");
  assert.equal(shouldRetry, true);
  const hdrsA2 = await provider.buildHeaders(ctxA);
  const hdrsB2 = await provider.buildHeaders(ctxB);
  assert.notEqual(hdrsA2["x-opencode-session"], hdrsA1["x-opencode-session"]);
  assert.equal(hdrsB2["x-opencode-session"], hdrsB1["x-opencode-session"]);

  const s1 = getStableSessionId("acc_test_forget");
  assert.equal(forgetOpencodeSession(s1), true);
  const s2 = getStableSessionId("acc_test_forget");
  assert.notEqual(s2, s1);
});

test("resolveTargetModelAndProvider prefers credentialed anthropic over empty claude and never routes bare claude-* to minimax", () => {
  const origGetAllProviders = ProviderRepository.getAllProviders;
  const origHasActiveAccount = ProviderRepository.hasActiveAccount;

  try {
    (ProviderRepository as any).getAllProviders = () => [
      { id: "claude", name: "Claude Code", format: "claude", isActive: true, models: ["claude-sonnet-5-5"] },
      { id: "minimax", name: "MiniMax", format: "claude", isActive: true, models: ["minimax-m3"] },
      { id: "anthropic", name: "Anthropic", format: "claude", isActive: true, models: ["claude-sonnet-4-6"] },
    ];
    (ProviderRepository as any).hasActiveAccount = (pId: string) =>
      pId === "anthropic" || pId === "minimax";

    // Bare claude-sonnet-5-5 is in empty `claude` models list, NOT in `anthropic` models list,
    // yet must route to credentialed `anthropic` rather than empty `claude` or `minimax`!
    const res1 = resolveTargetModelAndProvider("claude-sonnet-5-5");
    assert.equal(res1.providerId, "anthropic");

    // If neither `claude` nor `anthropic` has an account, bare claude-sonnet-4-5 must NOT go to `minimax`
    (ProviderRepository as any).hasActiveAccount = (pId: string) => pId === "minimax";
    const res2 = resolveTargetModelAndProvider("claude-sonnet-4-5");
    assert.equal(res2.providerId, "claude");
  } finally {
    (ProviderRepository as any).getAllProviders = origGetAllProviders;
    (ProviderRepository as any).hasActiveAccount = origHasActiveAccount;
  }
});

test("resolveClaudeCliVersion respects valid MAPIGATE_CLAUDE_CLI_VERSION and ignores invalid values", () => {
  const prev = process.env.MAPIGATE_CLAUDE_CLI_VERSION;
  try {
    process.env.MAPIGATE_CLAUDE_CLI_VERSION = "2.9.999";
    assert.equal(resolveClaudeCliVersion(), "2.9.999");

    process.env.MAPIGATE_CLAUDE_CLI_VERSION = "invalid-ver";
    assert.equal(resolveClaudeCliVersion(), "2.1.322");
  } finally {
    if (prev === undefined) delete process.env.MAPIGATE_CLAUDE_CLI_VERSION;
    else process.env.MAPIGATE_CLAUDE_CLI_VERSION = prev;
  }
});
