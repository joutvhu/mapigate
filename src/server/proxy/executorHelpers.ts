import { stripModelContextMarker, RuleEngine } from "../../core/router/ruleEngine.js";
import { stripModelEffortSuffix } from "../../core/thinking/effortResolver.js";
import { LoadBalancer } from "../../core/router/loadBalancer.js";
import { ComboRepository } from "../../storage/repositories/comboRepo.js";
import { ModelRepository } from "../../storage/repositories/modelRepo.js";
import { ProviderRepository } from "../../storage/repositories/providerRepo.js";
import { PROVIDER_REGISTRY, getRegistryProvider } from "../../shared/constants/providerRegistry.js";
import { readOriginalRequest } from "../../shared/types/originalRequest.js";
import { logger, LogSymbol } from "../../shared/logger.js";
import { normalizeModelCompareKey } from "../../shared/utils/modelUtils.js";
import { cooldownManager, outputCapMemory, proposeRequestCorrection } from "../../core/resilience/index.js";

export function tryFailover(
  providerId: string,
  account: any,
  status: number,
  cooldownMs: number,
  triedAccountIds: Set<string>,
  targetModel: string,
  reqTag: string,
  isCustom = false,
  prefixHash?: string,
  sessionId?: string,
  targetTag?: string
): boolean {
  const next = LoadBalancer.pickAccount(providerId, {
    excludeAccountIds: triedAccountIds,
    targetModel,
    targetTag,
    prefixHash,
    sessionId,
    preview: true,
  });
  if (next) {
    const suffix = isCustom ? " in custom provider" : "";
    const cooldown = cooldownManager.isAccountInCooldown(account.id) ? ` (cooldown: ${cooldownMs}ms)` : "";
    logger.line(
      reqTag,
      LogSymbol.FAILOVER,
      `Account '${account.name || account.id}' hit ${status}${suffix} · trying another account${cooldown}`
    );
    return true;
  }
  return false;
}

/**
 * Extracts a stable snapshot of messages before Token Saver/compression touches them.
 */
export function findActiveComboForModel(
  resolvedModel: string,
  combos = ComboRepository.getAllCombos()
): { combo: ReturnType<typeof ComboRepository.getAllCombos>[number]; effort?: string } | undefined {
  const isComboCandidate = !resolvedModel.includes("/") || resolvedModel.startsWith("combo/");
  if (!isComboCandidate) return undefined;

  const comboLookup = resolvedModel.startsWith("combo/") ? resolvedModel.slice(6) : resolvedModel;
  const matchByNameOrId = (lookup: string) =>
    combos.find(
      (c) =>
        c.isActive &&
        (c.name.toLowerCase() === lookup.toLowerCase() || c.id.toLowerCase() === lookup.toLowerCase())
    );

  const exact = matchByNameOrId(comboLookup);
  if (exact) return { combo: exact };

  const stripped = stripModelEffortSuffix(comboLookup);
  if (stripped.effort && stripped.model) {
    const byBase = matchByNameOrId(stripped.model);
    if (byBase) return { combo: byBase, effort: stripped.effort };
  }

  return undefined;
}

export function extractSessionIdentityMessages(messages: any[]): any[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const out = messages.slice();
  const firstUserIdx = out.findIndex((m) => m?.role === "user");
  if (firstUserIdx !== -1) {
    const firstUser = out[firstUserIdx];
    const text =
      typeof firstUser.content === "string"
        ? firstUser.content
        : Array.isArray(firstUser.content)
        ? JSON.stringify(firstUser.content)
        : String(firstUser.content ?? "");
    out[firstUserIdx] = { ...firstUser, content: text };
  }
  return out;
}

export function detectClientToolId(
  req?: { headers?: Record<string, any>; path?: string },
  clientFormat?: "openai" | "anthropic" | "responses"
): string {
  const explicitTool = String(req?.headers?.["x-client-tool"] || "").toLowerCase().trim();
  if (explicitTool) return explicitTool;

  const ua = String(req?.headers?.["user-agent"] || "").toLowerCase();
  if (ua.includes("claude-code") || ua.includes("claude_cli") || ua.includes("@anthropic-ai/claude-code")) {
    return "claude";
  }
  if (ua.includes("cursor")) return "cursor";
  if (ua.includes("cline")) return "cline";
  if (ua.includes("opencode")) return "opencode";
  if (ua.includes("codex")) return "codex";
  if (ua.includes("droid")) return "droid";
  if (ua.includes("openclaw")) return "openclaw";
  if (ua.includes("continue")) return "continue";
  if (ua.includes("roo") || ua.includes("roocode")) return "roo";
  if (ua.includes("copilot")) return "copilot";
  if (ua.includes("kiro")) return "kiro";
  if (ua.includes("antigravity")) return "antigravity";
  if (clientFormat === "anthropic" || (typeof req?.path === "string" && req.path.includes("/messages"))) {
    return "claude";
  }
  return "";
}

function extractClaudeMetadataSessionId(userId: unknown): string | undefined {
  if (typeof userId !== "string" || !userId.trim()) return undefined;
  const trimmed = userId.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed?.session_id === "string" && parsed.session_id.trim()) {
        return parsed.session_id.trim();
      }
    } catch {}
  }
  const sessionMatch = trimmed.match(/(?:^|_)session_([a-zA-Z0-9-]+)$/);
  if (sessionMatch?.[1]) {
    return sessionMatch[1];
  }
  return undefined;
}

export function extractSessionId(req?: any, body?: any): string | undefined {
  const headerSessionId =
    req?.headers?.["x-session-id"] ||
    req?.headers?.["session-id"] ||
    req?.headers?.["x-amp-thread-id"] ||
    req?.headers?.["x-claude-code-session-id"];
  if (typeof headerSessionId === "string" && headerSessionId.trim()) {
    return headerSessionId.trim();
  }

  const clientBodyId =
    body?.metadata?.["kiro:conversation_id"] ||
    body?.metadata?.["kiro:root_conversation_id"] ||
    body?.conversationState?.conversationId ||
    body?.conversationId ||
    body?.conversation_id ||
    body?.sessionId ||
    body?.session_id ||
    body?._clientSessionId ||
    body?.prompt_cache_key ||
    extractClaudeMetadataSessionId(body?.metadata?.user_id);
  if (typeof clientBodyId === "string" && clientBodyId.trim()) {
    return clientBodyId.trim();
  }

  // Fallback: the original Cloud Code PA envelope sessionId captured at the MITM
  // boundary (`mapigateOriginalRequest`, internal to the pipeline). Keys LoadBalancer
  // session stickiness for an intercepted Antigravity Desktop session. Protocol
  // correctness only — Google's Antigravity Additional Terms prohibit using Antigravity
  // OAuth/entitlements outside the official runtime.
  const originalSessionId = readOriginalRequest(body)?.envelope.sessionId;
  if (originalSessionId !== undefined) {
    const normalized = String(originalSessionId).trim();
    if (normalized) return normalized;
  }

  return undefined;
}

function isKnownProviderOrAlias(pName: string): boolean {
  if (!pName) return false;
  const pLower = pName.toLowerCase().trim();
  if (PROVIDER_REGISTRY[pLower] || getRegistryProvider(pLower)) return true;
  const dbProv = ProviderRepository.getProviderById(pLower);
  if (dbProv) return true;
  return false;
}

export function resolveTargetModelAndProvider(modelStr: string): {
  targetModel: string;
  targetEffort?: string;
  providerId?: string;
  targetTag?: string;
  is1mContext: boolean;
} {
  const { model: cleanModelStr, is1mContext } = stripModelContextMarker(modelStr);
  const effortStripped = stripModelEffortSuffix(cleanModelStr || modelStr);
  const effective = effortStripped.model || cleanModelStr || modelStr;
  let targetEffort = effortStripped.effort;
  let targetModel = effective;
  let providerId: string | undefined;
  let targetTag: string | undefined;

  if (effective.includes("/")) {
    const slash = effective.indexOf("/");
    const rawProvider = effective.slice(0, slash);
    const candidateModel = effective.slice(slash + 1);

    // Parse provider[tag] syntax, e.g. claude[pro] -> provider: claude, tag: pro
    let candidateProviderId = rawProvider;
    let candidateTag: string | undefined;
    const tagMatch = rawProvider.match(/^([^[\]]+)\[([^[\]]+)\]$/);
    if (tagMatch) {
      candidateProviderId = tagMatch[1];
      candidateTag = tagMatch[2];
    }

    // Only treat the prefix as a provider if candidateProviderId matches a known registered or DB provider
    if (isKnownProviderOrAlias(candidateProviderId)) {
      providerId = candidateProviderId;
      targetTag = candidateTag;
      targetModel = candidateModel;
    } else {
      // The slash is part of the model name itself (e.g. "coarena/gpt-6-luna", "z-ai/glm-5.3-flash")
      targetModel = effective;
      providerId = undefined;
    }
  } else {
    const rules = ModelRepository.getAllRules();
    const resolved = new RuleEngine(rules).resolveModel(effective);
    targetModel = resolved.model;
    const rawRuleProv = resolved.rule?.targetProviderId;
    if (rawRuleProv) {
      const ruleTagMatch = rawRuleProv.match(/^([^[\]]+)\[([^[\]]+)\]$/);
      if (ruleTagMatch) {
        providerId = ruleTagMatch[1];
        targetTag = ruleTagMatch[2];
      } else {
        providerId = rawRuleProv;
      }
    }
    if (!providerId && targetModel.includes("/")) {
      const slash = targetModel.indexOf("/");
      const rawProv = targetModel.slice(0, slash);
      const tagMatch = rawProv.match(/^([^[\]]+)\[([^[\]]+)\]$/);
      const candProv = tagMatch ? tagMatch[1] : rawProv;
      if (isKnownProviderOrAlias(candProv)) {
        providerId = candProv;
        if (tagMatch) targetTag = tagMatch[2];
        targetModel = targetModel.slice(slash + 1);
      }
    }
  }

  const cleanTarget = stripModelContextMarker(targetModel).model;
  if (cleanTarget) targetModel = cleanTarget;
  const targetEffortStripped = stripModelEffortSuffix(targetModel);
  if (targetEffortStripped.effort) {
    targetEffort = targetEffortStripped.effort;
    targetModel = targetEffortStripped.model;
  }
  if (!providerId) {
    const activeProviders = ProviderRepository.getAllProviders().filter((p) => p.isActive);
    const hasUsableAccount = (p: (typeof activeProviders)[number]): boolean => {
      const reg = getRegistryProvider(p.id);
      if (
        reg?.isLocal ||
        reg?.noAuth ||
        reg?.requiresApiKey === false ||
        reg?.authType === "none" ||
        p.id === "opencode" ||
        p.id === "oc"
      ) {
        return true;
      }
      if (p.customHeaders && Object.keys(p.customHeaders).length > 0) {
        return true;
      }
      try {
        return ProviderRepository.hasActiveAccount(p.id);
      } catch {
        return false;
      }
    };
    const credentialedProviders = activeProviders.filter((p) => hasUsableAccount(p));
    const uncredentialedProviders = activeProviders.filter(
      (p) => !credentialedProviders.includes(p)
    );
    const targetLower = targetModel.toLowerCase();
    const targetCompareKey = normalizeModelCompareKey(targetLower);

    const resolveFromPool = (pool: typeof activeProviders): { id: string; canonical?: string } | null => {
      if (pool.length === 0) return null;

      // 1. Exact model list match
      const exactMatch = pool.find(
        (p) => Array.isArray(p.models) && p.models.some((m) => m.toLowerCase() === targetLower)
      );
      if (exactMatch) return { id: exactMatch.id };

      // 2. Dot/dash normalized match
      const normalizedMatch = pool.find(
        (p) =>
          Array.isArray(p.models) &&
          p.models.some((m) => normalizeModelCompareKey(m) === targetCompareKey)
      );
      if (normalizedMatch) {
        const canonical = normalizedMatch.models?.find(
          (m) => normalizeModelCompareKey(m) === targetCompareKey
        );
        return { id: normalizedMatch.id, canonical };
      }

      // 3. Well-known model prefix match
      const isClaude = targetLower.startsWith("claude");
      const isOpenAi =
        targetLower.startsWith("gpt-") ||
        targetLower.startsWith("o1") ||
        targetLower.startsWith("o3") ||
        targetLower.startsWith("o4") ||
        targetLower.startsWith("chatgpt") ||
        targetLower.startsWith("text-embedding");
      const isGemini = targetLower.startsWith("gemini");
      const isDeepseek = targetLower.startsWith("deepseek");
      const isGrok = targetLower.startsWith("grok");
      const isQwen = targetLower.startsWith("qwen");

      let prefixMatch: (typeof pool)[number] | undefined;
      if (isClaude) {
        prefixMatch = pool.find(
          (p) => p.id === "claude" || p.id === "anthropic" || p.id === "bedrock"
        );
      } else if (isOpenAi) {
        prefixMatch = pool.find((p) => p.id === "openai" || p.id === "codex");
      } else if (isGemini) {
        prefixMatch = pool.find(
          (p) => p.id === "gemini" || p.id === "gemini-cli" || p.id === "antigravity"
        );
      } else if (isDeepseek) {
        prefixMatch = pool.find((p) => p.id === "deepseek");
      } else if (isGrok) {
        prefixMatch = pool.find((p) => p.id === "grok" || p.id === "grok-cli");
      } else if (isQwen) {
        prefixMatch = pool.find((p) => p.id === "alibaba" || p.id === "dashscope");
      }

      return prefixMatch ? { id: prefixMatch.id } : null;
    };

    // Run all 3 resolution stages on credentialed providers first so bare model IDs
    // (e.g. `claude-sonnet-5-5`) don't match an unconfigured seeded provider (`claude` with 0 accounts).
    const match = resolveFromPool(credentialedProviders) || resolveFromPool(uncredentialedProviders);
    if (match) {
      providerId = match.id;
      if (match.canonical) targetModel = match.canonical;
    }

    // 4. Fallback to first active provider (preferring one with credentials)
    if (!providerId) {
      providerId = credentialedProviders[0]?.id || activeProviders[0]?.id;
    }
  }

  // Canonical targetModel resolution for known provider (Strict exact first, then dot/dash canonical)
  if (providerId) {
    const prov = ProviderRepository.getProviderById(providerId);
    if (prov && Array.isArray(prov.models) && prov.models.length > 0) {
      const hasExact = prov.models.some((m) => m.toLowerCase() === targetModel.toLowerCase());
      if (!hasExact) {
        const targetCompareKey = normalizeModelCompareKey(targetModel);
        const canonical = prov.models.find((m) => normalizeModelCompareKey(m) === targetCompareKey);
        if (canonical) {
          targetModel = canonical;
        }
      }
    }
  }

  return {
    targetModel,
    ...(targetEffort ? { targetEffort } : {}),
    providerId,
    targetTag,
    is1mContext: Boolean(is1mContext),
  };
}

export async function executeSelfHealRetry(opts: {
  upstreamRes: any;
  upstreamUrl: string;
  fetchOptions: any;
  effectiveProxy: string;
  upstreamBody: any;
  context: { body: any };
  providerId: string;
  model: string;
  reqTag: string;
  signal: AbortSignal;
  executeFetch: (url: string, options: any, proxy: string) => Promise<any>;
}): Promise<{ upstreamRes: any; upstreamBody: any; cachedErrText?: string }> {
  let { upstreamRes, upstreamBody } = opts;
  let cachedErrText: string | undefined;

  if (
    upstreamRes.ok ||
    (upstreamRes.status !== 400 && upstreamRes.status !== 422) ||
    !upstreamBody ||
    typeof upstreamBody !== "object" ||
    opts.signal.aborted
  ) {
    return { upstreamRes, upstreamBody };
  }

  const usedSteps = new Set<string>();
  let pendingLearnedCap: number | undefined;

  for (
    let attempt = 0;
    attempt < 2 &&
    !upstreamRes.ok &&
    (upstreamRes.status === 400 || upstreamRes.status === 422) &&
    !opts.signal.aborted;
    attempt++
  ) {
    const errPreview =
      typeof upstreamRes.clone === "function"
        ? await upstreamRes.clone().text().catch(() => "")
        : await upstreamRes.text().catch(() => "");
    cachedErrText = errPreview;

    const correction = proposeRequestCorrection({
      providerId: opts.providerId,
      model: opts.model,
      status: upstreamRes.status,
      errorText: errPreview,
      sentBody: upstreamBody,
      usedSteps,
    });
    if (!correction) break;

    logger.warn(
      opts.reqTag,
      `SELF-HEAL (${opts.providerId}/${opts.model}): ${correction.note}, retrying...`
    );
    if (correction.learnedCap !== undefined) {
      pendingLearnedCap = correction.learnedCap;
    }

    upstreamBody = correction.body;
    opts.context.body = upstreamBody;
    opts.fetchOptions.body = JSON.stringify(upstreamBody);
    cachedErrText = undefined;
    await upstreamRes.body?.cancel().catch(() => {});
    upstreamRes = await opts.executeFetch(opts.upstreamUrl, opts.fetchOptions, opts.effectiveProxy);
  }

  if (upstreamRes.ok && pendingLearnedCap !== undefined) {
    outputCapMemory.recordCap(opts.providerId, opts.model, pendingLearnedCap);
  }

  return { upstreamRes, upstreamBody, cachedErrText };
}
