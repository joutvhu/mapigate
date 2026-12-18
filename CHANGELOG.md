# Changelog

## [0.6.25] - 2026-12-18
### Features
#### Antigravity Client Build & Profile Selection
- **Runtime-Agnostic Client Build Identity**: Added `clientBuild.ts` (`src/providers/runtime/antigravity/clientBuild.ts`) to derive the Antigravity client build identity from real request headers instead of fabricated protocol fallbacks, reworking `executor.ts`, `provider.ts`, `schema.ts`, `metadata.ts`, and `weekly.ts` accordingly, and stripped `mapigateOriginalRequest` from outbound payloads in `singleModelExecutor.ts`.
- **Per-Provider Client-Profile Selector**: Added a `clientProfile` selector (`desktop-hub` default / `antigravity-ide`) persisted through `providerRepo.ts` and `database.ts`, surfaced in `ProviderDetailPage.tsx`, and propagated through headers, account loading, routes, and `modelScanner.ts`.
- **Simplified Model Configuration**: Trimmed the Antigravity MITM model config (`src/mitm/handlers/antigravity/config.ts`) and refreshed the default model roster.
- **Account Restriction Detection**: Detected TOS/validation violations in `executor.ts` to prevent credential refresh when an account is restricted.
#### Antigravity Envelope Preservation & Session Stickiness
- **Original Cloud Code PA Envelope Capture**: Added `originalCapture.ts` and `originalEnvelope.ts` plus shared `originalRequest.ts` types to preserve the original Cloud Code PA envelope via `mapigateOriginalRequest`.
- **Session Stickiness on Envelope sessionId**: Keyed MITM session stickiness on the original envelope `sessionId` in `interceptor.ts` and `executorHelpers.ts`.
#### Scoped Provider Routing & Quota Resilience
- **Scoped Provider Routing**: Reworked the router (`loadBalancer.ts`, `smartQuotaSelector.ts`, `sequentialSelector.ts`, `earliestResetComparator.ts`, `capacityAdapter.ts`) for scoped provider routing, extending `quotaService.ts`, `executorHelpers.ts`, `singleModelExecutor.ts`, `countTokens.ts`, and combo `state.ts`.
- **Rate Limit Body Parsing & Refresh Scheduling**: Extended `rateLimitParser.ts` and `smartQuotaSelector.ts` to parse rate-limit response bodies and schedule quota refreshes, with weekly-quota detection triggering an Antigravity Tier 2 sleep state.
- **Unified Gemini Argon Bucket**: Consolidated Gemini Argon quota into a single unified Gemini bucket across `quota.ts`, `quotaRouting.ts`, and `quotaOrder.ts`.
- **Load Balancer & Proxy Execution Helpers**: Added load-balancer and Antigravity provider runtime execution helpers (`executor.ts`, `executorHelpers.ts`, `singleModelExecutor.ts`).
#### Kiro Usage Accounting & Diagnostics
- **Credit-Based `/v1/responses` Usage**: Derived Kiro `/v1/responses` usage from real credits and context percentage (`usage.ts`, `createResponse.ts`, `createResponseStream.ts`), priced Kiro Auto from credits and cache in `pricing.ts`, and added payload trace + `IN 0` streaming diagnostics.
- **IDE & KAS Version Bump**: Bumped Kiro IDE/KAS versions and standardized `User-Agent` headers in `constants.ts`.
#### Gemini Thought Signatures
- **Extended Reasoning Signatures**: Added `thoughtSignature.ts` (`src/providers/runtime/gemini/thoughtSignature.ts`) to capture and reattach Gemini thought signatures for extended reasoning.
#### Provider Promotions & Quota Systems
- **QwenCloud Official Runtime Provider**: Promoted QwenCloud to an official runtime provider (`src/providers/runtime/qwencloud/`) with endpoints, metadata, models, and a full quota system (`quota.ts`, `quotaFetchers.ts`, `quotaParsers.ts`, `individualQuotaParser.ts`), registered via `quotaOrder.ts` and surfaced in `AddAccountModal.tsx` / `EditAccountModal.tsx`, with resilience failover (`src/core/resilience/`).
- **Xiaomi Token Plan to Runtime**: Moved `xiaomi-tokenplan` from catalog to runtime with official quota fetching (`quota.ts`, `tokenPlanParser.ts`, `tokenPlanPlatform.ts`) and live token-plan quota sync, retiring the optional platform cookie in favor of simplified fetching.
### Fixes
- **Mistral Quota Plan Display**: Simplified the Mistral quota plan name display (`src/providers/catalog/mistral/quota.ts`).

## [0.6.19] - 2026-12-14

### Features

#### Antigravity Model-Level Quota Routing
- **Per-Model Quota Tracking & Allowlist**: Updated `getAntigravityUsage` (`src/providers/runtime/antigravity/quota.ts`) to store per-model quotas under `model:<modelKey>` keys, include them in paid-tier quota results, and strip the `model:` prefix in `reconcileModelQuotasIntoWeekly`; updated `QuotaService` (`src/core/usage/quotaService.ts`) to allow `model:`-prefixed keys through Antigravity bucket filtering so per-model limits remain available to the router.
- **Exact Model Bucket Exhaustion Routing**: Added `findAntigravityModelBucket` (`src/core/router/earliestResetComparator.ts`) to normalize `antigravity/` / `ag/` prefixes and trailing parenthetical effort suffixes when matching `model:` quota buckets, and updated `getAntigravityMetrics` to evaluate exact model bucket exhaustion (with reset-time rollover checks) before falling back to 5h session and weekly buckets.
- **Routing & Quota Regression Tests**: Updated `tests/quotaTracker.test.ts` to verify `model:`-prefixed per-model quotas on paid-tier Antigravity accounts, and added tests in `tests/smartQuotaStrategy.test.ts` covering exact model quota override against shared buckets and weekly-only Antigravity account eligibility when a 5h bucket is absent.

## [0.6.18] - 2026-12-13

### Features

#### Cursor Safe-Storage Token Decryption
- **Cross-Platform Safe-Storage Decryption**: Added `cursorSafeStorage` (`src/providers/runtime/cursor/cursorSafeStorage.ts`) to decrypt `cursor-safe-storage:v1` tokens using Windows DPAPI (`Local State` master key + AES-256-GCM) and macOS Keychain / Linux `secret-tool` lookups (AES-128-CBC), integrated across the Cursor provider, executor, and routes.

#### xAI Grok Quota, gRPC-Web & Long-Context Pricing
- **Grok Quota & gRPC-Web Decoder**: Added a gRPC-Web frame decoder (`src/providers/runtime/grok/grpcFrame.ts`) to parse Grok credit usage and reset timestamps, enabled `supportsQuota` and `fetchQuota` in `GrokSubscriptionProvider` (`grok-cli`), and added Monthly and On-Demand quota tiers to `quotaOrder.ts` and Grok routes/metadata.
- **Grok Pricing & Long-Context Rates**: Added `LongContextPricingRates` support in `calculateCostFromTokens` (`src/core/usage/pricing.ts`) along with pricing entries and regex pattern rules for `grok-4.7`, `grok-4.7-fast`, `grok-4.6`, `grok-4.5`, `grok-4.3`, `grok-4.20`, `grok-build-0.1`, and `grok-build`.

#### Codex Alignment, Capabilities & Model Updates
- **Codex 26.1209.2770.0 Runtime Alignment**: Updated `CODEX_CLIENT_VERSION` to `0.177.1`, added `gpt-6.3-astra` and `gpt-daybreak-red-latest` (`372000` context), updated Codex model context definitions, and deduplicated `chatgpt-account-id` / `ChatGPT-Account-Id` headers across provider and quota calls.
- **Model Capabilities & Dictionary**: Added `GPT-6.3 Astra` to `STANDARD_MODELS`, `PATTERN_CAPABILITIES`, and `MODEL_PRICING`; added capability patterns for `gpt-5.4`, `gpt-5.5`, and `gpt-5.6` and updated context windows for `gpt-6.x` and `gpt-4.1`; and automatically enabled `reasoning` when `supportedEfforts` are inherited without an explicit thinking format.

#### Kiro Pagination, Custom Provider Names & Protocol Hardening
- **Kiro Model Pagination & Schema Reasoning**: Added `nextToken` pagination (up to 10 pages) to `KiroProvider` model discovery and extracted effort/thinking enums from `additionalModelRequestFieldsSchema` in `extractModelsFromPayload`.
- **Custom Provider Name Resolution**: Added `extractDomainFromUrl` and `resolveCustomProviderName` (`src/shared/utils/providerName.ts`) and wired custom provider display name resolution across `App`, `ProvidersTab`, and `ProviderDetailPage`.
- **Responses Error Classification & Antigravity Inline Text**: Added `classifyResponsesError` (`src/providers/core/base/responsesErrorClassifier.ts`) with structured error metadata forwarding in `formatProxyErrorResponse` and bounded Codex bootstrap buffering in `executeResponsesUpstream`; decoded inline text/JSON/XML/YAML `inlineData` parts in the Antigravity MITM converter (`inlineData.ts`).

### Fixes

#### Quota Tracking, Zed & Trae OAuth
- **Quota Capability Filtering**: Added `isQuotaSupported` filtering in `QuotaService`, removed unsupported `supportsQuota`/`fetchQuota` overrides from `GeminiProvider` (Google AI Studio), and filtered stale unsupported-provider messages from `QuotaTab`.
- **Zed Plan-Aware Probes & Empty Scan Messages**: Resolved Zed organization ID and plan from `/me` before fetching LLM tokens, surfaced plan-aware `402`/`403` and no-hosted-models errors, and updated `scanProviderModels` to report empty `0`-model scans distinctly from connection failures.
- **Trae OAuth State & Loopback Callback**: Preserved `loginTraceId` as OAuth `state` in `traeOAuthHandler.authorize`, switched `GetUserInfo` to `POST` with `Trae/1.0.0` headers, added `login_trace_id` callback fallback, and allowed `postMessage` across same-port loopback origins (`localhost`, `127.0.0.1`, `[::1]`).

#### Streaming, Schema Sanitization, Combo Fallback & RTK
- **Anthropic Empty Tool Args & Codex Schema Sanitizer**: Emitted `{}` for empty Anthropic tool call inputs on `content_block_stop` in `streamAnthropicToOpenAi`, updated `codex/schemaSanitizer.ts` to strip `uniqueItems` and regex lookarounds, and prevented `handleFallbackChat` from retrying `nonRetryable` errors or already-committed streams.
- **Token Saver (RTK) Preservation**: Exempted file-read tool results from RTK compression (`toolNames.ts`), refactored `buildOutput` to collapse consecutive `Compiling`/`Downloading` runs in-place, and hardened `gitStatus` and porcelain autodetection against NUL bytes and line-numbered read outputs.

### Chores

#### Provider Cleanup & Client Alignment
- **Deprecated Provider Removal**: Removed the deprecated `onomeo` catalog provider and updated generated provider registry chunks.
- **IDE Client Version Bumps**: Updated `KIRO_IDE_VERSION` to `1.7.25` (`KIRO_KAS_VERSION` `0.66.164`) and `ANTIGRAVITY_IDE_VERSION` to `2.40.0` (`ANTIGRAVITY_CHANGELIST` `1042482837`).

## [0.6.14] - 2026-12-11

### Features

#### Account-Specific Scanning & Ollama
- **Per-Account Model Scanning**: Updated `scanProviderModels` to probe each account using its own `providerSpecificData.baseUrl`, including when no provider-level base URL is configured. A custom scan URL that differs from configured defaults takes precedence over account-level endpoints.
- **Ollama Native Chat & Endpoint Discovery**: Added native `/api/chat` execution for Ollama Local, preserved OpenAI-compatible `/v1/chat/completions` endpoints, and normalized `/api/chat` and `/v1` URLs when discovering models through `/api/tags` and `/v1/models`.

#### Amazon Model Catalog & Pricing
- **Ergo and Nova Model Data**: Added capabilities, standard display names, and token pricing for Amazon Ergo 1.0 and Nova 2 Pro, Nova 2 Lite, Nova Premier, Nova Pro, Nova Lite, and Nova Micro. Added Ergo 1.0, Nova 2 Lite, Nova Pro, and Nova Lite to Coarena's catalog and updated free-tier model grouping.

#### Autostart & Windows Tray
- **In-Process Autostart**: Updated the direct autostart boot path to start the gateway in-process, close the settings database after reading endpoint configuration, handle occupied ports, and redirect logs on non-macOS platforms.
- **Windows Tray Startup**: Replaced startup-time C# compilation for DPI awareness with in-memory P/Invoke and deferred the autostart registry check until the tray menu opens.

### Fixes

#### Model Capabilities & Reasoning Effort
- **Target-Aware Effort Resolution**: Merged incomplete provider model metadata with capability fallbacks while preserving explicit non-reasoning declarations. Fixed effort selection for Antigravity model variants and required registry evidence before treating a model name as a fixed thinking variant.
- **Verified Effort Controls**: Updated model availability and dashboard selectors to use model-specific reasoning capabilities, avoid offering unsupported effort levels, and display `Model-defined` when a provider has no declared thinking options. Codex model metadata now includes `none` and `minimal` and no longer advertises `ultra`.
- **Provider Request Translation & Self-Healing**: Applied target-aware effort resolution to Azure, Ollama, Kiro Responses, and OpenCode Go requests; removed conflicting OpenAI reasoning fields where appropriate; and extended request correction to recognize rejected `reasoning.effort` controls.

#### Connection Validation
- **Ollama & Provider Diagnostics**: Normalized Ollama endpoint paths before connection validation and improved error messages for unsuccessful probes, including underlying connection and DNS errors.

### Chores

#### Runtime Alignment & Dependencies
- **Antigravity Client Alignment**: Updated `ANTIGRAVITY_IDE_VERSION` to `2.39.0` and `ANTIGRAVITY_CHANGELIST` to `1038497264`.
- **Dependency Maintenance**: Updated `ora` to `^10.0.0` and removed the unused direct `dotenv` dependency.

## [0.6.12] - 2026-12-05

### Features

#### Smart Quota Routing & Prompt Cache Affinity
- **Smart Quota Selector (`smart-quota`)**: Added `SmartQuotaSelector` (`src/core/router/smartQuotaSelector.ts`), integrated it into `LoadBalancer` (`src/core/router/loadBalancer.ts`) and `ProviderDetailPage`, and added cycle-aware burn-pressure scoring with `MACRO_CONSERVE_THRESHOLD_PCT` (`25%`) so short-cycle (`< 168h`) quota is only capped when weekly/monthly headroom is scarce.
- **Trial/Bonus Quotas, Cycle Reset & Family Wake-Up**: Added `filterRelevantGenericBuckets` to preserve active Free Trial and Bonus Pack quotas alongside exhausted base buckets, handled non-recurring/expired one-time buckets accurately, and scoped Antigravity/Agy local wake-up tracking by model family (`getWakeUpAccountKey`).
- **Earliest-Reset Determinism & Cache Affinity**: Extracted `getAntigravityTargetBuckets` and `getEffectiveResetAtMs` in `src/core/router/earliestResetComparator.ts` to detect cycle rollovers while preserving short-TTL prompt cache stickiness, initialized missing `resetAtSnapshot` values, replaced `lastUsedAt` tie-breakers with deterministic `sortOrder` and `id` ordering, and extended `extractConversationPrefixHash` (`src/core/caching/promptCacheAffinity.ts`) to support Responses API `instructions`, `input` arrays, and roleless `input_text`/`text` items.

#### Request Self-Healing, Streaming & Protocol Hardening
- **Self-Healing Request Correction & Output Cap Memory**: Added `requestCorrector`, `historyRecordRepair`, and `outputCapMemory` under `src/core/resilience/` to sanitize invalid `tool_use` IDs and matching `tool_result` references, repair rejected conversation history records, and learn per-model `max_tokens` caps from upstream rejections.
- **Ordered Tool Call Streaming & Chunk Emitter**: Added `OrderedToolCallBuffer` (`src/server/proxy/streaming/orderedToolCallBuffer.ts`) and `streamChunkEmitter` (`src/server/proxy/streaming/streamChunkEmitter.ts`) in `sseStreamer.ts` to buffer and emit parallel tool call deltas in deterministic index order.
- **Schema Normalization, Regex Translation & Inline Tool Rescue**: Added `schemaRegexTranslate` (`src/core/adapters/helpers/schemaRegexTranslate.ts`) to convert `\p{Cc|Cf|Zl|Zp}` Unicode property escapes in tool schemas into explicit code-point ranges, added `serverToolHistory` and `toolSchemaNormalize`, extended `toolSchemaMap` and `responsesAdapter` for OpenAI Responses flat/namespaced tool definitions, and added shared `inlineToolRescue` (`src/providers/core/base/inlineToolRescue.ts`) for `nvidia`, `xiaomi-tokenplan`, and `mimo` providers alongside `openAiProvider` and `kimi` updates.

#### Safe CLI Config Mutation & Claude Onboarding
- **JSONC-Safe Config Helpers**: Added `stripJsonCommentsAndTrailingCommas`, `readJsonForUpdate`, `atomicWriteFileSync`, and `Atomics.wait` retry backoff in `renameWithRetrySync` (`src/cli/tools/helpers.ts`), and adopted `readJsonForUpdate` across `claude`, `cline`, `droid`, `openclaw`, and `opencode` configurators.
- **Claude Timeout & Onboarding Persistence**: Added timeout and watchdog environment variables to Claude Code configurator templates and persisted `hasCompletedOnboarding` in `~/.claude.json`.

#### Kiro, Antigravity & OpenAI Pricing Updates
- **Kiro Runtime 1.6.42 Alignment**: Bumped `KIRO_IDE_VERSION` to `1.6.42` and `KIRO_KAS_VERSION` to `0.66.153`, expanded `mapKiroCreateResponseError` with `KIRO_STREAM_ERROR_TYPES`, `KIRO_FORBIDDEN_CODES`, and `KIRO_BAD_REQUEST_CODES` (mapping `INSUFFICIENT_MODEL_CAPACITY` to HTTP `429`), and tracked `activeToolIdx` in `streamKiroCreateResponse` when tool delta/completion events omit `item_id`.
- **Antigravity Runtime 2.38.0 Alignment**: Bumped `ANTIGRAVITY_IDE_VERSION` to `2.38.0` and `ANTIGRAVITY_CHANGELIST` to `1035709027` in `src/providers/runtime/antigravity/types.ts`.
- **OpenAI Model Pricing Updates**: Updated `MODEL_PRICING` in `src/core/usage/pricing.ts` to align input, output, cached, reasoning, and cache creation rates with current OpenAI pricing and added GPT-6.2, GPT-6, GPT-5.6, GPT-5.5, GPT-5.4, GPT-5.2, and Rosalind variants.

### Fixes

#### Quota Reset Evaluation & Sticky Exhaustion Checks
- **Generic Quota Reset Detection**: Computed `hasReset` against `bucket.resetAt` and `now` in `getGenericQuotaMetrics` and forwarded `now` through `SequentialSelector.isAccountExhausted` and `LoadBalancer` sticky account checks so expired quota windows recover immediately.

### Refactor

#### Proxy Self-Heal Retry Extraction
- **Shared Self-Heal Retry Helper**: Extracted `executeSelfHealRetry` into `src/server/proxy/executorHelpers.ts` and wired it into `singleModelExecutor.ts` to deduplicate `400`/`422` request correction and output-cap learning retries.

## [0.6.9] - 2026-12-01

### Features

#### Kiro Runtime Alignment, Multi-Region Endpoints & `/v1/responses`
- **IDE Alignment & TokenType Mapping**: Updated `KIRO_IDE_VERSION` to `1.6.8` and `KIRO_KAS_VERSION` to `0.66.146`, added `resolveKiroTokenType` to map auth methods (`external_idp`, `api-key`/`api_key`, `machine_token`, `IdC`/`idc`) to upstream `TokenType` headers, and added `codewhisperer:transformations` and `codewhisperer:taskassist` OAuth scopes.
- **Expanded Regions & Model Catalog**: Added Gov/ISO region support (`us-gov-east-1`, `us-gov-west-1`, `us-iso-east-1`, `us-isob-east-1`, `us-isof-south-1`, `us-isof-east-1`) with `.ic.gov` / `.sgov.gov` endpoint resolution via `buildKiroServiceEndpoint`, and expanded Kiro's catalog with `auto`, `claude-opus-4.6`, `claude-sonnet-5.5`, `claude-sonnet-4.6`, `claude-haiku-5.5`, `claude-fable-5`, `kirin-inference-glm`, `minimax-m2.1`, `kimi-k3`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6.2-sol`, `gpt-6.2-astra`, and their thinking/agentic variants.
- **Responses Converter, Streaming & Quota Probes**: Added `buildKiroReasoningField`, expanded `mapKiroCreateResponseError` error code mappings (`INVALID_MODEL_ID`, `DAILY_REQUEST_COUNT`, `OVERAGE_REQUEST_LIMIT_EXCEEDED`, `CONVERSATION_LIMIT_EXCEEDED`, `MODEL_REQUIRES_USER_OPT_IN`, `PROMPT_TOO_LONG`, `TOOL_SCHEMA_INVALID`, `TOOL_USE_RESULT_MISMATCH`, `REQUEST_BODY_INVALID`, `REQUEST_BODY_INVALID_JSON`, `INVALID_CONVERSATION_ID`, `MODEL_TEMPORARILY_UNAVAILABLE`), handled `response.function_call_arguments.done` and encrypted reasoning fallback in `createResponseStream.ts`, and added `KiroControlPlaneBearerService` probes in `probeModels` and `management-post` (`GetUsageLimits`) in `getKiroUsage`.
- **SSO Cache & Refresh Headers**: Extracted `profileArn` directly from SSO cache tokens when available and unified `User-Agent` / `x-amz-user-agent` with `KIRO_USER_AGENT` during token refresh.

#### Provider Quotas, Catalog Updates & Protocol Hardening
- **Cline & Synthetic Quota Tracking and Probes**: Added `getClineUsage` (`src/providers/runtime/cline/quota.ts`) for 5h session, 7d weekly, and monthly ClinePass limits; added `getSyntheticUsage` (`src/providers/catalog/synthetic/quota.ts`) for Subscription, Search (hourly), and Weekly quotas; and updated `SyntheticProvider.probeModels` to validate keys against `/v2/quotas` before fetching `/openai/v1/models`, alongside new Synthetic catalog models (`GLM 5.3`, `GLM 5.3 Flash`, `Kimi K3`, `DeepSeek V4.1 Flash`, `Qwen3.8 27B`, `GPT-OSS 120B`).
- **Claude OAuth Probe, CLI Version & Model Capabilities**: Added `ClaudeProvider.probeModels` with `Bearer` + `oauth-2025-04-20` headers for OAuth tokens (`sk-ant-oat*`), added `resolveClaudeCliVersion` (default `2.1.322`, configurable via `MAPIGATE_CLAUDE_CLI_VERSION`), registered `claude-fable-5.2` / `claude-fable-5-2` capabilities and pricing, and added Antigravity `claude-sonnet-5.5` / `claude-opus-5.5` capability overrides.
- **Mistral, NVIDIA & OpenCode Updates**: Added `mistral-large-4` (`1048576` context length, vision) and updated `mistral-large-latest`; expanded NVIDIA NIM models/capabilities (`nemotron-3.5-lightning-30b-a3b`, `nemotron-3.5-bolt-e4b`, `nemotron-3-nano-omni-30b-a3b-reasoning`, `poolside/laguna-xs-2.1`, `meta/llama-3.3-70b-instruct`, `deepseek-v4-flash`, `glm-5.2`) while stripping unsupported request fields (`NVIDIA_STRIP_FIELDS`); added `OpencodeGoProvider.probeModels` with deterministic `x-opencode-session` headers, `forgetOpencodeSession`, and 403/429 retry handling in `OpenCodeProvider`; and added `B`/`T` unit formatting in `UsageChart`.

#### Protocol Adapters, Model Resolution & Resilience
- **Anthropic/OpenAI Adapter & Billing Header Cleanup**: Added `stripAnthropicBillingHeader` to strip per-request billing headers from system prompts while preserving pending `cache_control` blocks, normalized `tool_result.status === "error"` into `is_error`, added `extractOpenAiContentText` and `extractMistralThinkingFromContent` for array/thinking content parts, and improved cache token accounting across `message_start` and `message_delta` in `streamAnthropicToOpenAi` and `streamState`.
- **Credential-Aware Routing & Failover**: Added `ProviderRepository.hasActiveAccount` and updated `resolveTargetModelAndProvider` to prefer active providers with usable credentials before unconfigured fallbacks; added `IProvider.handleUpstreamError`, single-model failover on unsent 5xx/401/403/404 responses, and model-scoped lockout for NVIDIA NIM `degraded` 400 errors.

### Fixes

#### Antigravity Transport, Streaming Timeouts & Fetch Error Handling
- **HTTP/1.1 Transport & Extended Stream Timeouts**: Added `DispatcherOptions` (`headersTimeoutMs`, `bodyTimeoutMs`, `allowH2`) and `resolveUpstreamAllowH2` / `resolveUpstreamHeadersTimeoutMs` across `proxyDispatcher.ts` and `dnsResolver.ts` (defaulting `allowH2` to `false` for HTTP/1.1), configured 600s+ streaming header and body timeouts in `executeAntigravity`, and moved `UND_ERR_HEADERS_TIMEOUT` from `STALE_SOCKET_ERROR_CODES` to `NON_STALE_SOCKET_ERROR_CODES` to prevent replaying slow upstream requests.
- **Structured Fetch Error Mapping & Global Proxy Fallback**: Wrapped Antigravity upstream fetch calls in `dispatchFetch` to return structured `504` timeout, `499` client abort, and `502` sanitized errors (`formatUpstreamFetchError`), fell back to global endpoint `proxyUrl` settings when no provider proxy is configured, and guarded `provider.execute` exceptions in `singleModelExecutor.ts` and `fallbackStrategy.ts`.
- **Prompt Rewrites & Schema Sanitization**: Rewrote Hermes Agent directive lines in `antigravity/schema.ts` to prevent spurious `429 RESOURCE_EXHAUSTED` rejections and stripped `~optional` from unsupported JSON Schema constraints.

#### MITM Client Abort Propagation & Timeout Handling
- **Abort Propagation & Loopback Dispatcher**: Added `createClientAbortSignal`, `getRouterDispatcher` (`headersTimeout: 0`, `bodyTimeout: 0`), and `clearRouterDispatcher` in `src/mitm/handlers/base.ts`, wired client abort cancellation into Antigravity, Copilot, and Kiro MITM interceptors, and set `server.requestTimeout = 0` in `src/server/index.ts`.

### Refactor

#### Kiro Region Normalization & Shared Probe Helpers
- **Centralized `KIRO_DEFAULT_REGION`**: Added `KIRO_DEFAULT_REGION` (`us-east-1`) in `src/providers/runtime/kiro/constants.ts`, normalized and trimmed region strings across Kiro runtime modules, and made `region` optional in `buildKiroCreateResponseUrl`.
- **Shared Probe & Token Utilities**: Extracted `unpackRawToken`, `mergeHeadersCaseInsensitive`, and `probeFetch` in `src/providers/core/base/` for shared use across provider `probeModels` and quota modules.

### Chores

#### IDE Client Version Updates
- **Antigravity IDE Version & Changelist**: Updated `ANTIGRAVITY_IDE_VERSION` to `2.37.0` and `ANTIGRAVITY_CHANGELIST` to `1033035865` in `src/providers/runtime/antigravity/types.ts`.

## [0.6.6] - 2026-11-29

### Features

#### Kiro `/v1/responses` Routing, Headers & Resilience
- **Default `/v1/responses` Endpoint & Routing**: Switched Kiro's default `baseUrl` and `Accept` header to `/v1/responses` (`text/event-stream`), routed `runtime.*.kiro.dev` endpoints directly to `/v1/responses` in `auto` mode while preserving `/generateAssistantResponse` for `external_idp` accounts, and added a 10-minute per-account GAR cooldown cache (`isKiroGarInCooldown`, `markKiroGarRateLimited`, `clearKiroGarCooldown`) on 429 `USER_REQUEST_RATE_EXCEEDED`.
- **Headers, Custom Overrides & Payload Forwarding**: Added `x-amzn-codewhisperer-optout`, `x-amzn-kiro-client-attribution`, `x-amzn-kiro-attempt`, `x-amzn-kiro-fallback`, and `KIRO_CREATE_RESPONSE_USER_AGENT` headers, stripped legacy `x-amz-*` / `x-amzn-*` headers, added case-insensitive `customHeaders` override and `User-Agent` disablement helpers in `constants.ts`, and forwarded `metadata`, `reasoning`, and `reasoning_effort` fields.
- **429 Retry-After, Auth Refresh & Tool Calls**: Added `parseKiroRetryAfterMs` with up to 3 retry attempts (skipping inline retries exceeding `5000ms`), automatic token refresh and retry on 401/403, `profileArn` persistence during token refresh, `mapKiroCreateResponseError` for in-band SSE error mapping, and inline/fallback `function_call` argument handling in `streamKiroCreateResponse`.

#### Daemon & Cross-Platform Autostart
- **Boot Wrapper & Platform Autostart Split**: Extracted Windows and Unix (macOS/Linux) autostart logic into `autostartWin.ts` and `autostartUnix.ts`, added `boot.ts` launcher wrapper with `resolveBootEntry` for startup boot logging and port checks, and wired the updated flow across CLI, Windows tray, server, and `SettingsTab`.

### Fixes

#### MITM Streaming, Router Quota & Dashboard Icons
- **MITM Drain Stall Prevention**: Updated `waitForDrainOrClose` in `src/mitm/handlers/base.ts` to resolve immediately when `res.writableEnded` is true and added `setImmediate` plus a 25ms polling fallback when Node.js uncorks and flushes buffered chunks to `TLSSocket` without emitting a `drain` event.
- **Router Weekly vs. 5h Session Quota**: Added `getBucketRemaining` and `effectiveResetRemainingMs` in `src/core/router/earliestResetComparator.ts` so Antigravity accounts remain active when the weekly bucket rounds to `0%` while the 5h session bucket still has capacity, sorting by `effectiveResetRemainingMs`.
- **Provider Metadata for Account Icons**: Passed `providerImage`, `providerName`, `providerColor`, and `providerIconBg` from `ProviderDetailPage` to `EditAccountModal` and `ProviderLimitCard`, removing hardcoded `/assets/providers/.../icon.png` fallbacks.

### Chores

#### IDE Client Version Updates
- **Antigravity IDE Version & Changelist**: Updated `ANTIGRAVITY_IDE_VERSION` to `2.36.0` and `ANTIGRAVITY_CHANGELIST` to `1031268331` in `src/providers/runtime/antigravity/types.ts`.

## [0.6.2] - 2026-11-27

### Features

#### Model-Driven Effort Resolution & Request Modifiers
- **Effort Resolver & Modifiers**: Added `effortResolver` in `src/core/thinking/` with `parseModelRequestModifiers` to parse `[1m]` context markers and `(<effort>)` suffixes in any order, target suffix parsing, priority rules, cross-provider effort clamping, and Antigravity variant matching.
- **Client Effort Propagation**: Propagated `clientEffort` through `ProviderRequestContext`, base providers (`AnthropicProvider`, `OpenAiProvider`, `responsesPayloadBuilder`), runtime executors (`Antigravity`, `Bedrock`, `Cursor`), proxy `pipeline`, `countTokens`, and `routeSimulator`.
- **Effort Selector & API Exposure**: Exposed `supportedEfforts` in `/api/models/available` and integrated `EffortSelector` across MITM, CLI tools, and Combo pickers.

#### Mapping Groups & Effort-Based Routing
- **Mapping Groups & Effort Rules**: Added `inferMappingGroupName` and extended `ToolMappingRepository` and database schema to support categorized mapping groups and effort-specific target rules, with backup service support.
- **CliToolsTab Modularization**: Extracted `CliToolsTab` into dedicated components (`AddMappingForm`, `EffortRulesEditor`, `MappingRow`, `UniversalMappingsSection`) with mapping group and effort-rule editing.

#### Provider Models, Capabilities & Client Headers
- **Claude `xhigh` Effort & Stainless Headers**: Added `xhigh` to `supportedEfforts`, registered new Claude model variants in capability constants and patterns, and added `stainlessHeaders.ts` in the Claude runtime provider.
- **Codex & GPT-6.2 Support**: Centralized `CODEX_CLIENT_VERSION` (`0.171.0`) in Codex metadata and `urlResolver`, added `gpt-6.2-sol` and `gpt-6.2-astra` models and capabilities, and updated `gpt-6.1-sol` context window to `500000`.

### Fixes

#### Provider Streaming & Responses Handling
- **Streaming Flag & Empty Responses**: Marked streaming results with `isStream` across `responsesExecution.ts`, `commandcode`, `opencode-go`, `grok-cli`, and `ollama`, and handled empty upstream responses safely.
- **Kiro Version Test Alignment**: Updated `tests/kiroSessionAndStickiness.test.ts` expectations to match `KIRO_IDE_VERSION` (`1.5.49`).

### Chores

#### IDE Client Version Updates
- **Kiro & Antigravity IDE Versions**: Updated `KIRO_IDE_VERSION` to `1.5.49` and bumped `ANTIGRAVITY_IDE_VERSION` to `2.35.2` (`ANTIGRAVITY_CHANGELIST` `1029311855`).

## [0.5.174] - 2026-11-25

### Features

#### Unified Responses API & Codex Execution
- **Shared Responses Execution & Payload Builder**: Extracted `responsesExecution.ts` and `responsesPayloadBuilder.ts` in `src/providers/core/base/`, along with `formatOpenAiResponseForClient` and `createOpenAiClientStreamWriter` in `customExecutionHelper.ts`, to handle OpenAI, Anthropic, and Responses client formats across streaming and non-streaming upstreams.
- **Codex Responses API & OAuth Refresh**: Added `responses.ts` and `responsesPayload.ts` for `CodexProvider`, defaulting to `openai-responses` format, injecting `chatgpt-account-id` headers from JSON credentials, and implementing `handleAuthRefresh` on HTTP 401 responses.
- **Reasoning Effort Mapping**: Mapped `reasoning.effort` to `reasoning_effort` in `convertResponsesApiFormat`.

#### Provider Runtime Protocols & Native Execution
- **Grok Web & OAuth Refresh**: Added `executeGrokWebCookie` in `src/providers/runtime/grok-cli/grokWeb.ts` for cookie-authenticated Grok Web chat requests and integrated Responses API execution and `handleAuthRefresh` in `GrokSubscriptionProvider`.
- **Ollama Native Chat & OpenCode Responses**: Added `executeOllamaNativeChat` in `src/providers/runtime/ollama/nativeChat.ts` for `/api/chat` endpoints and added Responses API routing and execution in `OpenCodeProvider`.
- **Perplexity Responses & Agent Support**: Added `/responses` and `/agent` endpoint detection, payload transformation, and unified Responses execution in `PerplexityProvider`.

### Fixes

#### Provider Endpoints & Quotas
- **Perplexity Agent URLs**: Overrode `buildUrl` in `PerplexityProvider` to preserve raw `/agent` and `/v1/agent` endpoint URLs without appending `/chat/completions`.
- **Antigravity Weekly Quota**: Updated the weekly quota total from `3000` to `4000` in `parseWeeklyQuotaSummary` (`src/providers/runtime/antigravity/weekly.ts`) and aligned `tests/quotaTracker.test.ts` assertions.

### Refactor

#### Web Dashboard Modals & Typechecking
- **ModelSelectModal Modularization**: Extracted `ModelSelectModal` into dedicated components (`CatalogPane`, `CatalogToolbar`, `ComboSelectorList`, `ModelOptionRow`, `ProviderSidebar`, `SelectedModelsPanel`, `VirtualModelList`), hooks (`useModelCatalog`, `useModelSelection`), and `catalogUtils`, and memoized `SortableComboModelRow` in `ComboFormModal`.
- **FreeTierComboModal Modularization**: Extracted `FreeTierComboModal` subcomponents into `src/web/src/components/freeTier/` (`BatchCombosPreviewPanel`, `FreeTierCatalogPane`, `FreeTierModelRow`, `FreeTierSidebar`, `freeTierModalUtils`), removing legacy `FreeTierComboList`, `FreeTierGroupCard`, and `FreeTierProviderCard`.
- **Shared UI Utilities & Web Typecheck**: Added `PortalDrawer` component and `clipboard` helper across web views, prevented stale device-flow polling in `CopilotAuthModal`, and included `src/web/tsconfig.json` in `npm run typecheck`.

## [0.5.170] - 2026-11-24

### Features

#### Free Tier Multi-Combo Generation & Grouping
- **Multi-Combos Mode & Grouping**: Added Single Combo and Multi-Combos mode switcher with customizable name prefix input in `FreeTierComboConfigBar`, along with `FreeTierGroupCard` and `FreeTierComboList` components for grouped provider and model candidate selection.
- **Grouping Utility & Batch Combo Creation**: Added `freeTierGrouping` utility and updated `freeTierHelper`, `useFreeTierProviders`, `FreeTierComboToolbar`, `FreeTierComboModal`, and `CombosTab` to support grouping free tier models by model, family, or role, enabling batch creation of grouped combos.

#### Kiro Client Constants & Workflow Header Forwarding
- **Centralized Kiro Client Constants**: Added `src/providers/runtime/kiro/constants.ts` as a single source of truth for Kiro IDE and KAS client versions, `KIRO_USER_AGENT`, and default headers across `executor.ts`, `metadata.ts`, `provider.ts`, and `quota.ts`.
- **Workflow & Tracing Header Forwarding**: Added `FORWARDABLE_KIRO_HEADERS` whitelist and `extractKiroForwardHeaders` helper to forward client workflow, agent, and session tracing headers upstream.

#### Antigravity & Gemini CLI Runtime Support
- **Runtime Providers & MITM Handlers**: Added MITM handlers and runtime provider implementations for Antigravity and Gemini CLI.

### Fixes

#### Antigravity Auth & Header Handling
- **403 Auth Retry & Header Cleanup**: Triggered OAuth token refresh and retry on HTTP 403 responses in addition to 401 in executor and provider, logged response body warnings on auth probe failures, and removed `X-Goog-User-Project` header from executor, provider probe, and quota requests.
- **Platform ID Resolution**: Replaced local `getPlatformId` helper with shared `getPlatformEnum` in routes.

## [0.5.168] - 2026-11-23

### Features

#### Smart Routing, Route Simulation & Model Exposure
- **Route Simulation Engine & Diagnostics**: Added `simulateModelRoute` and `resolveModelMappingDetailed` in `ToolMappingRepository` to evaluate routing paths, combo candidates, account readiness, provider recognition, and rule match origins across CLI tools and models API routes, with an interactive route simulator in the CLI tools view.
- **Model Exposure Modes**: Added configurable model exposure modes (`all`, `connected`, `mapped_only`) to filter models exposed via `/v1/models`, prioritizing global universal mappings when tool-specific mappings are missing, and importing active combos directly into global mappings.
- **Expanded User-Agent Tool Detection**: Added automatic tool identification for OpenCode, Codex, Droid, and OpenClaw clients.

#### Combos & Free Tier Management
- **Combo Detail Page & Visual Management**: Added a dedicated `ComboDetailPage` with `ComboDetailHeader`, `ComboModelRow`, and `ComboToolbar` for managing combo models, priority ordering, and routing strategies, complete with breadcrumb navigation.
- **Free Tier Combo Generator**: Added one-click Free Tier Combo creation in `CombosTab` with `freeTier` metadata across providers (Gemini, OpenRouter, OpenCode Zen/Free, Kilo Gateway, Groq, Cerebras, SambaNova, Mistral, Nvidia, Coarena, Cloudflare, Jan, LM Studio, Ollama), live connection probing, and model candidate resolution.
- **Mapping Management UI**: Added column sorting by source and target model in the global mappings table, a reset-to-default button for canonical mappings, and per-tool search filtering in MITM model mappings.

#### Protocol Adapters, Safeguards & Streaming
- **Stream Tool Call Tracking & Responses Truncation**: Added `streamToolCallTracker` to sequentially index and track parallel streamed tool calls, handled response truncation (`finish_reason: length`) by emitting `response.incomplete` in Responses API, and passed advertised context window metadata scaled by router margin.
- **Claude Auto-Mode Safeguards & Protocol Compatibility**: Added `ANTHROPIC_DEFAULT_THINKING_BUDGET` safeguards, normalized tool schemas, rescued inline tool calls (`toolCallRescue`), supported in-band error envelope detection, and added `doubledV1Middleware` to cleanly handle repeated `/v1/v1` prefixes.
- **Pre-Saver Session Identity**: Preserved the original first user turn across Token Saver compression snapshots to maintain session identity.

### Performance

#### Capability Caching & UI Responsiveness
- **Capability Lookups & Pattern Caching**: Cached resolved model capabilities by provider and model ID to prevent redundant resolution, and cached compiled regex instances for faster glob pattern matching.
- **Modal Rendering Optimization**: Precomputed search targets, memoized sortable items, deferred search inputs, and paginated model lists in `ModelSelectModal` for smoother rendering.

### Fixes

#### Providers & Web UI
- **Local & No-Auth Provider Readiness**: Generalised provider readiness checks in route simulation and model discovery to properly evaluate local and keyless providers from both registry definitions and database records.
- **Coarena Free Tier Constraints**: Restricted Coarena free tier candidate models to the 3 verified arena models.
- **ToolIcon Provider Rendering**: Passed `src` prop properly to `ToolIcon` in `FreeTierProviderCard` to ensure accurate icon rendering.

### Chores

#### Provider Client Versions & Refactoring
- **Antigravity & Kiro Version Bumps**: Updated Antigravity and Gemini CLI client version and `User-Agent` to `2.34.0`, and updated Kiro `User-Agent` / `x-amz-user-agent` to `KiroIDE 1.5.11` (`KAS 0.66.123`).
- **Network Constants Centralization**: Centralized `DEFAULT_PORT`, `DEFAULT_BASE_URL`, and `DEFAULT_V1_URL` imports from `shared/constants/network.js` across CLI tool definitions.

## [0.5.162] - 2026-11-20

### Features

#### Cursor, CLI Tools & Dashboard UI
- **Cursor Public DNS & Tunnel Setup Guidance**: Added `publicDnsLookup` in `dnsResolver.ts` for Cursor HTTP/2 connections and agent streams, expanded and pruned Cursor default models in `cursor/definition.ts`, and updated Cursor setup steps with HTTPS tunnel (`cloudflared`) and security guidance.
- **Gateway API Key Selector in CLI Tools**: Added a gateway API key selector (`apiKeySelector`) and authentication guidance in `CliToolsTab.tsx` and `apiCliTools.ts`.
- **Dashboard Modal Widths**: Widened cramped modal dialogs across dashboard components and pages (`AddAccountModal`, `EditAccountModal`, `OAuthModal`, `CopilotAuthModal`, `CursorAuthModal`, `KiroAuthModal`, `BackupCard`, `EndpointTab`, `MitmTab`, `ProviderDetailPage`, `ProvidersTab`).

### Fixes

#### Router, Tag Isolation & Combo Fallback
- **Strict Account Tag Isolation**: Enforced strict `targetTag` filtering in `loadBalancer.ts` without falling back to untagged, no-key, or no-auth accounts, propagated `targetTag` through `executorHelpers.ts` and `singleModelExecutor.ts` failover retries, persisted top-level `tag` into `providerSpecificData` in `providerRepo.ts`, and matched required account tags when computing combo availability in `apiModels.ts`.
- **Combo Fallback on 4xx Errors**: Enabled `fallbackStrategy.ts` to advance to the next combo model without cooldown on `401`, `402`, `403`, and `404` responses.

### Chores

#### Provider Client Versions
- **Antigravity & Kiro User-Agent Updates**: Updated Antigravity client version and `User-Agent` to `2.33.0` (including `gemini-cli` headers) and Kiro `User-Agent` / `x-amz-user-agent` headers to `KiroIDE 1.4.236` (`KAS 0.66.119`).

## [0.5.160] - 2026-11-19

### Features

#### Antigravity & Copilot Models
- **Antigravity Tool Calling & Multimodal Support**: Added bidirectional translation between Gemini `functionCall`/`functionResponse` and OpenAI `tool_calls`/`tool` messages, `functionDeclarations`/`toolConfig` mapping, `inlineData` base64 image conversion, and thought-part filtering in `converter.ts` with unit test coverage.
- **New Model Catalog & Dictionary Entries**: Added `gemini-4-neon` and `gemini-4-hydrogen-xhigh` (with `xhigh` tier formatted as `(Extra)` in `modelDictionary`), added `MAI-Code 2`, `MAI-Code 2 Flash`, `Claude Fable`, `Copilot Search`, `Gemini 4 Argon`, and new GPT variants to Copilot tool config, and removed deprecated Gemini 3.6/3.7 and `claude-opus-4.8-fast` entries.

### Fixes

#### MITM, Network & Protocol Translation
- **Antigravity Tool Schema Parameter Preservation**: Updated `removeUnsupportedKeywords` in `src/providers/runtime/antigravity/schema.ts` to recurse into `properties` values without stripping tool parameter names (such as `title`, `format`, `default`, or `x-*`) that collide with unsupported JSON Schema keywords, with unit test coverage.
- **Antigravity Function Response & Model Injection**: Added `snake_case` field support, `functionResponse.parts` serialization, pending tool call ID correlation, model-turn `functionResponse` extraction, streaming tool call index collision fixes, and updated `modelInjector.ts` response augmentation.
- **Windows Hosts Writer CLI Limit**: Replaced inline base64 PowerShell execution in `dnsConfig.ts` with an isolated temporary file and `Copy-Item` to avoid command-line length limits on large hosts files.
- **DNS Bypass for Model Scans & GitHub Auth**: Used `fetchWithDnsBypass` for non-local provider model candidate discovery in `BaseProvider` and for GitHub Copilot token refresh and quota checks.

## [0.5.156] - 2026-11-19

### Features

#### Observability & Logging
- **Account Context in Failure Logs & Token Refresh**: Added optional `accountName` to `ModelCallResult`, surfaced account labels in proxy pipeline failure logs and combo fallback warnings, and added descriptive error/warning logs for Antigravity, Kiro, and `singleModelExecutor` OAuth token refresh failures.

### Fixes

#### Proxy & Providers
- **Account Exhaustion & Credential Validation**: Returned the last failure result immediately and released the circuit breaker probe when no accounts remain, and fixed missing-account validation to run independently of custom headers.
- **Kiro `CreateResponse` Headers**: Added `x-amzn-kiro-origin: AI_EDITOR` and `x-amzn-kiro-profile` (when `effectiveProfileArn` is present) headers to `executeKiroCreateResponse`, with unit test coverage.

## [0.5.155] - 2026-11-19

### Features

#### Auth & CLI
- **CLI Loopback Session Token Injection**: Added automatic short-lived session token injection for CLI loopback calls when a master password is configured.
- **Custom Execution Helper**: Extracted reusable custom runtime provider execution logic into `customExecutionHelper.ts`.

### Fixes

#### Auth & Credential Refresh
- **Missing Access Token Refresh**: Prevented `tokenExtractor` from falling back to raw JSON strings when key fields are absent, allowed Antigravity and Kiro executors to resolve and proactively refresh credentials when only a refresh token is present, and hydrated credentials via `ensureFreshCredentials` in `singleModelExecutor`.

#### Providers & MITM
- **Kiro `CreateResponse` & Sonnet 5.5 Alias**: Attached effective `profileArn` to Kiro `CreateResponse` payloads and executor calls, and fixed the `claude-sonnet-5.5` alias mapping and regex pattern in Kiro MITM config.
- **Gateway, MITM & Storage Hardening**: Hardened MITM proxy handlers, root CA certificate installation, DNS configuration, cooldown/resilience handling, RTK `buildOutput` filter, streaming/token counting across Anthropic/Bedrock/Kiro runtimes, and SQLite repository queries; updated Node.js requirement check to `>= 22.5` in `mpg doctor`.

## [0.5.153] - 2026-11-17

### Features

#### Adapters & Protocol Translation
- **Responses & Anthropic Adapter Hardening**: Split `input_image` from Responses `function_call_output` into user messages after contiguous tool messages, mapped Anthropic `tool_choice` to OpenAI, added `repairPartialToolResponses` for partial parallel tool batches, and always emitted `is_error` on `tool_result` blocks in `requestOpenAiToAnthropic`.

#### Providers & Routing
- **Provider Request/Response Hardening**:
  - `opencode-go`: Dropped unsupported `temperature` for GPT models, normalized `tool_choice`, and mapped `response_format` to `text.format`.
  - `codex`: Dropped foreign encrypted reasoning items before `stripStoredItemReferences`.
  - `github`: Stripped unsupported `temperature` for `gpt-5.4+` and `gpt-6*` models.
  - `mistral` / `baidu` / `alicode`: Stripped top-level `thinking` fields and normalized Mistral chunked content arrays.
  - `cursor`: Emitted `thinking_delta` for non-composer models and handled empty turns in `cursorStreamer`.
  - `kimi`: Hoisted Claude Code deferred MCP `tool_addition` blocks.
- **Combo Zero-Content Failover**: Added `isZeroContentResponse` check to trigger combo failover on HTTP 200 responses with empty content.
- **Antigravity & Kiro 429 Resilience**: Added Hermes/OpenClaw prompt rewrites and bare 429 `RESOURCE_EXHAUSTED` system-to-user retry in Antigravity, plus Kiro `/v1/responses` fallback on 429 `USER_REQUEST_RATE_EXCEEDED` with format-aware streaming and non-streaming support.

### Fixes

#### Resilience, Token Saver & Architecture
- **Resilience & RTK Quick Wins**: Hardened TLS curve configuration in `dnsResolver`, improved RTK `grep` and `dedupLog` filters and autodetection, treated HTTP 403 as terminal in `cooldownManager`, and handled HTTP 499 in combo fallback strategy.
- **Architecture Decomposition**: Decomposed Kiro `createResponse.ts` into `createResponseConverter.ts` and `createResponseStream.ts`, and extracted `zeroContentCheck.ts` helper.

### Maintenance & Build

#### Build Pipeline
- **Server Distribution Minification**: Extracted inline build commands into `scripts/clean.mjs` and `scripts/copy-tray-assets.mjs`, and added `scripts/minify-dist.mjs` using `esbuild` to minify compiled server distribution files.

## [0.5.150] - 2026-11-17

### Features

#### Models & Routing
- **Universal Dot-Dash Model Equivalence**: Added `normalizeModelCompareKey` to unify dot and dash version matching across capabilities resolution, standard model dictionary, router rule matching, tool mappings, proxy helpers, account model repositories, and usage pricing candidate extraction.
- **Scanned Account Models in Listings**: Merged active account-scanned models into `/api/models/available` and `/v1/models` endpoints (including account-only providers with active scanned models) and updated `ModelSelectModal` to reflect scanned model availability.

#### MITM Interceptor & Security
- **Dedicated MITM System API Key**: Added persistent `getOrCreateMitmApiKey` in `SettingsRepository` for local gateway routing and connection tests, and protected system-managed keys from deletion or deactivation across storage and the `EndpointTab` / `MitmTab` UI.

#### Providers (Antigravity)
- **Claude 5.5 Max Models & Agent Update**: Added `claude-sonnet-5-5-max` and `claude-opus-5-5-max` model definitions, updated MITM tool config routing and regex rules for max thinking variants, and bumped Antigravity Hub User-Agent to `antigravity/hub/2.32.1`.

### Fixes

#### Providers & Configuration Persistence
- **Strategy Column Migration & Safe Persistence**: Added schema migration for `strategy` and `sticky_limit` columns on legacy databases, tracked detail load state in provider detail view to prevent premature overwrites, and added UI rollback on failed updates.
- **Registry Alias Resolution**: Canonicalized provider IDs from registry aliases during retrieval, creation, and strategy updates while preserving existing provider settings.
- **Zero Priority Handling**: Allowed `0` as a valid provider priority instead of falling back to default `10`.
- **Endpoint Settings & Header Preservation**: Prioritized database endpoint settings (`host`, `port`) during CLI start/restart lifecycle, preserved alternative supported provider formats and single-default-header customizations during registry sync, and tracked initial core provider seeding in settings.

#### Models & UI
- **Slash-Namespaced Model IDs**: Validated provider prefixes against known registry and database providers before splitting on `/`, preserving aggregator model paths, fixing prefix suppression in `ModelSelectModal`, and displaying actual model names in `ComboFormModal`.

### Refactoring

#### Providers
- **Google AI Studio Branding**: Renamed `Google Gemini` provider display name, runtime class, and connection error messages to `Google AI Studio`.

## [0.5.146] - 2026-11-15

### Features

#### Providers & Model Catalog (Coarena, Trae, Zed)
- **Coarena Provider & Quota Tracking**: Added Coarena catalog provider integration with branding assets and default models (`coarena/auto`, `coarena/glm-5.1`, `coarena/deepseek-v3.2`, `coarena/kimi-k2.5`, `coarena/minimax-m2.5`), implemented OpenAI-compatible model probing, and added quota tracking for daily allowance, rate limits, and concurrent requests.
- **Trae Entitlement & Quota Tracking**: Integrated Trae entitlement API to fetch account quotas, parsing Dollar Usage, Autocomplete requests, and Fast Requests quota buckets, with dollar-formatted metrics in `QuotaProgressBar`.
- **Zed Model Catalog & Plan Filtering**: Expanded static model registry with updated OpenAI, Anthropic, and Google models along with context lengths; added `getModelsForZedPlan` to filter model availability based on subscription tiers, and enhanced `normalizeZedProvider` to detect model family keywords.
- **Zed Organization Billing & Spend Quotas**: Added organization billing usage fetching to track token spend in USD, plan resolution for organization-specific subscriptions, and stored organization metadata in OAuth provider-specific data.

### Fixes

#### Models & Autocomplete
- **Model Search & Autocomplete Input**: Added tokenized and delimiter-normalized matching in `matchesModelQuery`, enabled immediate value commits on enter in `ModelAutocompleteInput` for quick-add and editable combo rows, and fixed combo ID exclusion filtering.
- **Provider Capability Resolution**: Stripped account and tag suffixes from provider identifiers before looking up capability registry entries.

## [0.5.141] - 2026-11-14

### Features

#### Providers & Model Catalog (IteraCompute & Antigravity)
- **IteraCompute Candidate URL Resolution & Catalog Expansion**: Scoped model scanner discovery strictly to `/v1/models` to prevent root 404 errors, updated provider metadata with platform documentation, and expanded model catalog with Auto model, updated context lengths, and new model IDs.
- **Antigravity Client Version & Models**: Bumped Antigravity IDE version and User-Agent to `2.31.2` (`antigravity/hub/2.31.2 darwin/arm64`), synchronized headers across `gemini-cli` and Antigravity runtime modules, and registered `gemini-4-hydrogen` across tiers and capability dictionary.

#### Usage Analytics & Pricing
- **Dynamic Model Candidate Resolution**: Implemented `extractModelPricingCandidates` to normalize model identifiers by stripping vendor prefixes, bracket tags, and suffix metadata (dates, tiers, modes), supporting dot vs dash version aliases and deduplicating `MODEL_PRICING` entries.
- **Token Extraction & Cost Calculation Normalization**: Refined token extraction for Responses API without double-counting cached tokens, and enhanced usage analytics and cost calculations.

### Fixes

#### Models & Routing
- **Combo Account Resolution & Modal Filter Defaults**: Stripped account tags from provider IDs when resolving combo account counts, added fallback to configured database providers, utilized `getProviderAccountsCount` helper, and defaulted `connectedOnly` to false in `ModelSelectModal` while preserving toggle states across cache revalidations.

#### Adapters & Protocols
- **Gemini Request Payload Sanitization**: Sanitized request payloads and stripped unsupported fields in Gemini AI Studio provider and Responses API adapter.

### Maintenance & Quality

#### Linting & Code Quality
- **ESLint Flat Configuration**: Migrated to ESLint flat config with TypeScript and React support, resolved unused variables, redundant imports, and const violations across codebase, and promoted rules to errors.

#### UI & Styling
- **OpenRouter Asset & UI Tuning**: Updated OpenRouter icon background, header button label, and removed redundant assets.

## [0.5.136] - 2026-11-11

### Features

#### Providers (CommandCode & OpenCode Go)
- **CommandCode Execution & CLI Auto-Import**: Added full CommandCode streaming execution (`converter`, `headers`, `ndjson`, `executor`) supporting OpenAI, Anthropic, and Responses formats, credential probing, and local auth auto-import from `~/.commandcode/auth.json` with generic `supportsAutoImport` UI integration in `AddAccountModal`.
- **OpenCode Go Multi-Transport & Quota**: Updated OpenCode Go endpoints to `opencode.ai/inference/go`, added `/responses` execution and `/messages` transport routing (`resolveTargetFormat`), added Rolling/Weekly/Monthly quota tracking, and added `claude-haiku-5-5` model.
- **SenseNova Catalog Expansion**: Added `sensenova-6.8-flash`, `sensenova-6.8-flash-lite`, `deepseek-flash`, `deepseek-v4-flash`, `glm-5.3`, `glm-5.2`, and `kimi-k3` models.

#### Adapters & Proxy Networking
- **Anthropic Cache Control Preservation**: Added `preserveCacheControl` support in Anthropic-to-OpenAI translation driven by `shouldPreserveCacheControl`, retaining `cache_control` blocks in system prompts and text content.
- **Stale Socket Replay & DPI-Safe TLS**: Added `UndiciAgent` direct/public DNS keep-alive pooling with Happy Eyeballs (`autoSelectFamily`), `X25519` TLS curve configuration, and automatic fresh-socket retry on stale socket errors.

### Fixes

#### Providers & Proxy Execution
- **Kiro Regional Endpoint Guard**: Constrained `q`, `runtime`, `management`, and `codewhisperer` URLs to supported service regions via `resolveKiroServiceRegion`.
- **CodeBuddy Prompt Sanitization**: Extended `sanitizePromptForCodeBuddy` to `developer` roles and structured content, executing sanitization after protocol translation.
- **OpenCode Tool Concealment**: Mapped `terminal`-matched tool names to `run_command` and updated `retargetToolChoice` to honor mapped aliases.
- **Antigravity Remote Image MIME**: Inferred remote image MIME types from URL extensions (`remoteImageMimeType`) instead of sending `image/*`.
- **Non-Streaming `stream_options` Cleanup**: Removed `stream_options` when `stream === false` and enabled fresh-socket retry on HTTP 502 account failover.

### Documentation
- **Code of Conduct**: Added Contributor Covenant Code of Conduct (`CODE_OF_CONDUCT.md`).

## [0.5.133] - 2026-11-11

### Fixes

#### Providers (Kiro Runtime)
- **Runtime Endpoints & Candidate URLs**: Updated default target endpoint to `runtime.${region}.kiro.dev` and validation URL to `management.us-east-1.kiro.dev` with regional management URL candidate fallback.
- **Profile ARN & Base URL Resolution**: Added automatic fallback to default profile ARN based on authentication method when not explicitly configured, and supported provider `baseUrl` override across executor and provider runtime.
- **User-Agent Header Alignment**: Synchronized User-Agent and `x-amz-user-agent` headers across executor, provider metadata, and quota calls to match KiroIDE 1.4.154.

#### Models & UI Sorting
- **Alphabetical Model, Provider & Combo Ordering**: Alphabetically sorted combos, providers, and models across `/api/models/available` API endpoint, Model Select Modal, Model Scanner Modal, Combos Tab, and Provider Detail Page.

## [0.5.130] - 2026-11-11

### Features

#### MITM Interceptor
- **Kiro Permission Classifier Model Support**: Added support for internal virtual model `permission-classifier` (used by Kiro's "Approve for Me" auto-permission feature) across Kiro MITM handler config, model dictionary, and routing tests.

#### Model Scanner
- **Gemini CLI Discovery & Catalog Fallback**: Added static catalog fallback in model scanner and mapped discovered model metadata directly in Gemini CLI runtime.

### Fixes

#### Adapters & Protocols
- **Developer Role & Structured System Content**: Supported `developer` role alongside `system` messages in Anthropic adapter and Antigravity executor via `extractPlainTextContent` utility, preventing developer messages from leaking into conversation contents.

## [0.5.127] - 2026-11-09

### Features

#### Anthropic & Capabilities
- **Dynamic Max Tokens Adjustment**: Dynamically resolved model context and max output token ceiling based on model capabilities, clamping Anthropic parameters to safe boundaries.

#### MITM Interceptor
- **Proxy Process Management & Port Utilities**: Added MITM proxy manager and port conflict resolution utilities for robust daemon startup and recovery.

### Fixes

#### Proxy & Streaming
- **Streaming Timeout Ceiling**: Extended upstream timeout ceiling to 30 minutes for streaming requests to prevent mid-stream aborts on long-context model generations.

#### Tool Call Rescue
- **Xiaomi MiMo Dialect Enhancements**: Improved streaming and responses tool call rescue, handling edge-case function syntax in Xiaomi MiMo output streams.

## [0.5.123] - 2026-11-08

### Features

#### MITM Interceptor
- **Configurable Remote Router Target**: Added persistent configuration for custom router target base URL and API key forwarding.
- **Dynamic Target Resolution**: Updated MITM proxy request handlers to resolve target dynamically with auth header support.
- **Remote Model Fetching & Connectivity Probes**: Added API endpoints to retrieve, update, test connectivity, and fetch remote models from external routers.
- **MITM Dashboard Controls**: Added UI settings in MITM tab to configure, test, and view router target remote status and authentication state.

### Fixes

#### OAuth Modal
- **State Stabilization & Race Condition Prevention**: Tracked callbacks, region, and effective port in refs to prevent stale closures.
- **Flow ID Tracking**: Added generation counter (`flowIdRef`) to discard obsolete responses from async flows and polling intervals.
- **Device Code Cleanup**: Cleaned up device code state upon modal close to prevent stale UI during re-initialization.

## [0.5.120] - 2026-11-07

### Features

#### Cursor & Cursor API
- **ConnectRPC & Model Probing**: Ported ConnectRPC protobuf definitions, checksum calculation, model probing, and executor from 9router.
- **Decomposed Executor**: Decomposed executor into `cursorStreamer`, resolved tool turns in `buildAgentRunFrame`, and finalized Anthropic-compatible streams.
- **Official Cloud Agents API**: Migrated `cursor-api` provider to official Cloud Agents API with execution delegation.

#### Tool Call Rescue & Streaming Adapters
- **Streaming Tool Call Rescuer**: Added streaming tool call rescuer with multi-format parsing (JSON, Markdown, Xiaomi MiMo dialect).
- **Inline Tool Rescue Gating**: Gated inline tool rescue behind provider metadata (`rescueInlineTools`).
- **Rescuer Stability**: Validated tool names, retained failed buffers, and ensured proper flushing on finish reasons.
- **Xiaomi MiMo Dialect**: Added function parsing for Xiaomi MiMo and set required Xiaomi Claude headers.

#### Usage & Analytics
- **Daily Stats Aggregation**: Added periodic daily stats aggregation with SQLite rollup tables for fast metrics.
- **Log Retention Settings**: Added configurable usage log retention settings with automatic pruning.

#### Model Scanner & Discovery
- **Auto-Persistence**: Auto-persist discovered models directly to provider configuration.
- **Models URL Support**: Added `modelsUrl` support for dynamic model discovery.
- **Capability Parsing**: Improved model capability parsing and URL resolution.

#### Providers & Smart Routing
- **Account Capability Routing**: Added account-level model capability routing and tag-based filtering.
- **Custom Protocol Formats & Base URLs**: Supported configurable protocol formats per provider and custom base URL overrides.
- **Codex Enhancements**: Added proxy origin verification, enhanced error handling, and updated model definitions.
- **Kiro & Antigravity**: Supported custom headers and updated User-Agent strings for Kiro; updated Antigravity Gemini 4 Argon quota limits.

#### Server & Web UI
- **Self-Upgrade**: Added `/api/server/upgrade` endpoint and Web Dashboard modal for seamless in-app upgrades.

### Fixes
- **Usage Stats**: Excluded zero-token and failed requests from daily stats aggregation.
- **Catalog Sync**: Preserved custom and dynamically scanned models across catalog synchronizations.
- **Adapter Stream Flush**: Ensured tool call rescuer flushes remaining tokens on finish reason and tool name validation.
- **Antigravity**: Removed invalid Gemini 4 Argon session quota bucket.

## [0.5.98] - 2026-11-05

Initial public release of **Mapigate** — an ultra-lightweight, 100% local-first AI Model API Gateway and Token Optimizer tailored for AI coding assistants (Claude Code, Cursor, Cline, OpenCode, Codex, GitHub Copilot, Kiro IDE, and Antigravity).

### Features

#### Core Gateway & Protocols
- **Unified Local Gateway (Port `20128`)**: Single-port Express gateway serving streaming AI proxy endpoints and the Vite + React Web Dashboard with `< 300ms` cold start.
- **Tri-Protocol Support**: First-class bidirectional conversion and streaming translation across:
  - OpenAI Chat Completions (`/v1/chat/completions`)
  - Anthropic Messages & Token Counting (`/v1/messages`, `/v1/messages/count_tokens`)
  - OpenAI Responses API (`/v1/responses`, `/responses`)
  - OpenAI Model Catalog (`/v1/models`, `/models`)
- **Format-Aware Streaming & Translation**: Preserves tool calls, structured outputs, tool definitions, and thinking/reasoning blocks (`thought` / `reasoning_content`) across protocol boundaries.
- **Fail-Open Token Saver Engine**: Modular context optimizer delivering 20%–40% token savings across sessions:
  - **RTK Method**: In-place compression for verbose tool outputs (`git diff`, terminal logs, search results) with strict error trace preservation.
  - **Prompt Methods**: Caveman style, Ponytail minimalist coding philosophy, and Custom Prompts.

#### Providers & Smart Routing
- **151+ Integrated Providers**:
  - **32 Runtime Providers**: Claude, OpenAI, Gemini, GitHub Copilot, Codex, Kiro, Cursor, AWS Bedrock, Azure OpenAI, MiniMax, Qwen, DeepSeek, Mistral, Moonshot, Z.ai, Grok, and more with OAuth PKCE / device flows and custom authentications.
  - **118 Catalog Providers**: Standard OpenAI/Anthropic-compatible providers (OpenRouter, Groq, Cerebras, Together, Baseten, FriendliAI, etc.) plus local runtimes (Ollama, LM Studio, Jan).
  - **Community Catalog**: Pluggable provider extensions loaded dynamically.
- **Smart Routing & Combo Engine**:
  - Multiple load balancing and failover strategies: `fallback`, `round-robin`, `fill-first`, `fusion` (multi-model synthesis), `lkgp` (last-known-good-provider), and `p2c` (power of two choices).
  - Multi-account rotation per provider with quota tracking and automatic fallback on HTTP 429 / quota exhaustion.
  - Model aliases, global model mappings, and per-tool model overrides.

#### Developer Tools & Closed-Tool Support
- **One-Click Integration for 26 Coding Assistants**: Dedicated CLI configurators and setup guides via `mpg connect` for Claude Code, Cursor, Cline, Codex, OpenCode, Roo Code, Continue, Qwen Code, Crush, Factory Droid, and more.
- **Decoupled MITM HTTPS Interceptor**: Local TLS interceptor with dynamic Root CA generation to intercept and route hardcoded requests from closed tools (GitHub Copilot, Kiro IDE, Google Antigravity).

#### Security & Architecture
- **100% Local-First & Zero Telemetry**: Completely offline-capable with zero external tracking or phone-home requests.
- **Hardware-Tied Encryption Vault**: Credentials and OAuth tokens encrypted with AES-256-GCM using keys derived from host Machine ID.
- **Non-Blocking WAL Storage**: SQLite with WAL journaling (`node:sqlite` or `better-sqlite3`).
- **Network Hardening**: DNS rebinding protection, origin validation, and configurable LAN host binding (`0.0.0.0`).

#### CLI & Management
- **CLI Suite (`mapigate` / `mpg`)**: Daemon management (`start`, `stop`, `restart`, `status`), CLI tools connector (`connect`), interactive TUI, model query, and self-updater (`upgrade`).
- **Web Dashboard**: Modern SPA with real-time analytics, provider management, combo builder, MITM control, and token savings metrics.
