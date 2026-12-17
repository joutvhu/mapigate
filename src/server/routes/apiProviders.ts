import { Router } from "express";
import { ProviderRepository } from "../../storage/repositories/providerRepo.js";
import { PROVIDER_REGISTRY, getRegistryProvider } from "../../providers/core/metadataRegistry.js";
import { ProviderRegistry } from "../../providers/core/registry.js";
import {
  COMMUNITY_PROVIDERS_CATALOG,
  getCommunityCatalogProvider,
} from "../../providers/catalog/index.js";
import { scanProviderModels } from "../../core/scanner/modelScanner.js";
import { testProviderConnection, testMultipleConnections } from "../../core/scanner/connectionTester.js";
import { maskSensitivePsd } from "../../shared/utils/security.js";
import { AccountModelRepository } from "../../storage/repositories/accountModelRepo.js";
import { cooldownManager } from "../../core/resilience/index.js";
import { QuotaService } from "../../core/usage/quotaService.js";
import crypto from "node:crypto";

export const providerRouter = Router();

// GET community providers catalog (P3 on-demand catalog)
providerRouter.get("/community-catalog", (req, res) => {
  const query = String(req.query.q || "").toLowerCase().trim();
  const category = String(req.query.category || "").toLowerCase().trim();

  let list = COMMUNITY_PROVIDERS_CATALOG;
  if (category && category !== "all") {
    list = list.filter((p) => p.category.toLowerCase() === category);
  }
  if (query) {
    list = list.filter(
      (p) =>
        p.id.toLowerCase().includes(query) ||
        p.name.toLowerCase().includes(query) ||
        p.baseUrl.toLowerCase().includes(query) ||
        p.models?.some((m) => m.id.toLowerCase().includes(query) || m.name?.toLowerCase().includes(query))
    );
  }

  res.json({
    total: list.length,
    catalog: list,
  });
});

// POST import community provider into active SQLite database
providerRouter.post("/community-catalog/import", (req, res) => {
  const { id, apiKey, accountName, customBaseUrl } = req.body || {};
  if (!id) {
    res.status(400).json({ error: "Provider id is required for import." });
    return;
  }

  const catalogItem = getCommunityCatalogProvider(id);
  if (!catalogItem) {
    res.status(404).json({ error: `Community provider "${id}" not found in catalog.` });
    return;
  }

  const baseUrl = (customBaseUrl || catalogItem.baseUrl || "").trim();
  if (!baseUrl) {
    res.status(400).json({
      error: `Provider "${catalogItem.name}" requires a valid Base URL. Please specify customBaseUrl.`,
    });
    return;
  }

  const now = Date.now();
  const provider = {
    id: catalogItem.id,
    name: catalogItem.name,
    baseUrl,
    format: catalogItem.format || "openai",
    isActive: true,
    priority: 10,
    models: (catalogItem.models || []).map((m: any) => (typeof m === "string" ? m : m.id)),
    customHeaders: {},
    thinkingMode: "auto",
    strategy: null,
    stickyLimit: 1,
    createdAt: now,
    updatedAt: now,
  };

  ProviderRepository.saveProvider(provider);

  let accountId: string | undefined;
  if (apiKey && typeof apiKey === "string" && apiKey.trim()) {
    accountId = `acc_${crypto.randomUUID().slice(0, 8)}`;
    ProviderRepository.addAccount({
      id: accountId,
      providerId: provider.id,
      name: accountName?.trim() || "Default Account",
      rawApiKey: apiKey.trim(),
    });
  }

  res.json({
    success: true,
    provider,
    accountId,
  });
});

// GET all registry providers
providerRouter.get("/registry", (_req, res) => {
  const filtered = Object.fromEntries(
    Object.entries(PROVIDER_REGISTRY).filter(([id, p]) => id !== "combo" && p.category !== "composite")
  );
  res.json(filtered);
});

// GET single provider registry info
providerRouter.get("/registry/:id", (req, res) => {
  const item = getRegistryProvider(req.params.id);
  if (!item) {
    res.status(404).json({ error: "Provider not found in registry" });
    return;
  }
  res.json(item);
});

// POST validate provider credentials
providerRouter.post("/validate", async (req, res) => {
  try {
    const { provider: providerId, apiKey, providerSpecificData } = req.body || {};
    const pId = String(providerId || "").toLowerCase();

    if (!pId) {
      res.status(400).json({ valid: false, error: "Provider is required" });
      return;
    }

  const reg = getRegistryProvider(pId);
  const isNoAuthOrNoKey =
    pId === "opencode" ||
    pId === "oc" ||
    Boolean(reg?.noAuth) ||
    reg?.requiresApiKey === false ||
    reg?.authType === "none";

  // Ollama local check
  if (pId === "ollama-local" || (pId.includes("ollama") && !apiKey)) {
    const rawHost = (providerSpecificData?.baseUrl || "http://127.0.0.1:11434").trim().replace(/\/+$/, "");
    const host = rawHost.replace(/\/(api\/chat|api\/tags|v1)$/, "");
    try {
      const probeRes = await fetch(`${host}/api/tags`, {
        signal: AbortSignal.timeout(4000),
      });
      if (probeRes.ok || probeRes.status === 200) {
        res.json({ valid: true });
      } else {
        res.json({
          valid: false,
          error: `Ollama at ${host} returned HTTP ${probeRes.status}: ${probeRes.statusText}`,
        });
      }
      return;
    } catch (err: any) {
      const detail = err?.cause?.message || err?.cause?.code || err?.message || "Connection failed";
      res.json({ valid: false, error: `Could not connect to Ollama at ${host}: ${detail}` });
      return;
    }
  }

  // Local or zero-key provider probe (LM Studio, Jan, Local Device, etc.)
  if (reg?.isLocal || pId === "lm-studio" || pId === "jan" || pId === "local-device") {
    const dbProv = ProviderRepository.getProviderById(pId);
    const host = (
      providerSpecificData?.baseUrl ||
      dbProv?.baseUrl ||
      reg?.defaultBaseUrl ||
      reg?.baseUrl ||
      (pId === "lm-studio" ? "http://localhost:1234/v1" : pId === "jan" ? "http://localhost:1337/v1" : "")
    ).replace(/\/+$/, "");

    if (!host) {
      res.json({ valid: true });
      return;
    }

    try {
      const probeUrl = host.endsWith("/v1") ? `${host}/models` : `${host}/v1/models`;
      const probeRes = await fetch(probeUrl, {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(4000),
      });
      res.json({ valid: probeRes.ok || probeRes.status === 200 || probeRes.status === 404 });
      return;
    } catch (err: any) {
      res.json({ valid: false, error: `Could not connect to ${reg?.name || pId} at ${host}: ${err.message}` });
      return;
    }
  }

  if (isNoAuthOrNoKey) {
    res.json({ valid: true });
    return;
  }

  // Cloudflare AI check
  if (pId === "cloudflare-ai" || pId === "cloudflare") {
    const accountId = providerSpecificData?.accountId;
    if (!accountId) {
      res.json({ valid: false, error: "Cloudflare Account ID is required" });
      return;
    }
    if (!apiKey) {
      res.json({ valid: false, error: "API Token is required" });
      return;
    }
    try {
      const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
      const cfRes = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "@cf/meta/llama-3.1-8b-instruct",
          messages: [{ role: "user", content: "test" }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(6000),
      });
      const isValid = cfRes.status !== 401 && cfRes.status !== 403;
      res.json({ valid: isValid, error: isValid ? undefined : "Invalid Cloudflare token or Account ID" });
      return;
    } catch (err: any) {
      res.json({ valid: false, error: err.message });
      return;
    }
  }

  // Azure OpenAI check
  if (pId === "azure") {
    const endpoint = (providerSpecificData?.azureEndpoint || "").replace(/\/+$/, "");
    const deployment = providerSpecificData?.deployment || "gpt-4";
    const apiVersion = providerSpecificData?.apiVersion || "2024-10-01-preview";
    const organization = providerSpecificData?.organization;

    if (!endpoint || !deployment) {
      res.json({ valid: false, error: "Endpoint and Deployment name are required for Azure" });
      return;
    }

    try {
      const url = `${endpoint}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;
      const headers: Record<string, string> = {
        "api-key": apiKey || "",
        "Content-Type": "application/json",
      };
      if (organization) headers["OpenAI-Organization"] = organization;

      const azureRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          messages: [{ role: "user", content: "test" }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(6000),
      });

      const isValid = azureRes.status !== 401 && azureRes.status !== 403;
      res.json({ valid: isValid, error: isValid ? undefined : "Invalid Azure credentials" });
      return;
    } catch (err: any) {
      res.json({ valid: false, error: err.message });
      return;
    }
  }

  // AWS Bedrock check
  if (pId === "bedrock" || pId.includes("bedrock")) {
    if (providerSpecificData?.profile) {
      res.json({ valid: true });
      return;
    }
    if (apiKey && providerSpecificData?.accessKeyId) {
      res.json({ valid: true });
      return;
    }
    res.json({ valid: false, error: "AWS Profile or Access Key ID + Secret Key required" });
    return;
  }

  // Standard API key validation
  if (!apiKey && !providerSpecificData?.profile) {
    res.json({ valid: false, error: "API key is required" });
    return;
  }

  // Provider-specific probe delegation (e.g. Alibaba Cloud with custom workspace/region)
  try {
    const provInstance = ProviderRegistry.get(pId);
    if (provInstance && typeof provInstance.probeModels === "function") {
      const regValidateUrl =
        reg?.validateUrl && (reg.validateUrl.includes("/models") || reg.validateUrl.includes("/tags"))
          ? reg.validateUrl
          : undefined;
      const effectiveBase = providerSpecificData?.baseUrl || regValidateUrl || reg?.baseUrl || "";
      const probeRes = await provInstance.probeModels({
        apiKey,
        region: providerSpecificData?.region,
        baseUrl: effectiveBase,
        providerSpecificData,
        timeoutMs: 6000,
      });
      if (probeRes?.success) {
        res.json({ valid: true });
        return;
      }
      if (probeRes?.authError || probeRes?.error) {
        res.json({ valid: false, error: probeRes.authError || probeRes.error });
        return;
      }
    }
  } catch {
    // Fall back to standard probing below
  }

  const dbProv = ProviderRepository.getProviderById(pId);
  const baseUrl = (
    providerSpecificData?.baseUrl ||
    dbProv?.baseUrl ||
    reg?.baseUrl ||
    "https://api.openai.com"
  ).replace(/\/+$/, "");
  const format = dbProv?.format || reg?.format || "openai";

  try {
    if (format === "anthropic") {
      const messagesUrl = `${baseUrl}/v1/messages`;
      const probeRes = await fetch(messagesUrl, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: reg?.models?.[0]?.id || "claude-3-haiku-20240307",
          max_tokens: 1,
          messages: [{ role: "user", content: "test" }],
        }),
        signal: AbortSignal.timeout(6000),
      });
      const isValid = probeRes.status !== 401 && probeRes.status !== 403;
      res.json({ valid: isValid, error: isValid ? undefined : "Invalid Anthropic API key" });
      return;
    }

    // Default OpenAI format probe: /models
    const probeUrl = `${baseUrl}/models`;
    const probeRes = await fetch(probeUrl, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(6000),
    });

    if (probeRes.ok || probeRes.status === 200) {
      res.json({ valid: true });
      return;
    }

    if (probeRes.status === 401 || probeRes.status === 403) {
      res.json({ valid: false, error: "Invalid API key" });
      return;
    }

    // Secondary fallback: /v1/models
    const v1Res = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    const isValid = v1Res.ok || (v1Res.status !== 401 && v1Res.status !== 403);
    res.json({ valid: isValid, error: isValid ? undefined : "Authentication failed" });
  } catch (err: any) {
    res.json({ valid: false, error: err.message || "Connection timeout or unreachable" });
  }
  } catch (err: any) {
    res.status(500).json({ valid: false, error: err?.message || "Failed to validate provider" });
  }
});

// POST ad-hoc model scanning from upstream provider API
providerRouter.post("/scan-models", async (req, res) => {
  try {
    const { providerId, baseUrl, apiKey, customHeaders, format, timeoutMs, region, providerSpecificData } = req.body || {};
    if (!providerId && !baseUrl) {
      res.status(400).json({ success: false, models: [], count: 0, error: "Either providerId or baseUrl is required." });
      return;
    }
    const regProv = providerId ? getRegistryProvider(providerId) : undefined;
    const effectiveRegion = region || regProv?.defaultRegion;
    const result = await scanProviderModels({
      providerId,
      baseUrl,
      apiKey,
      customHeaders,
      format,
      timeoutMs: timeoutMs ? Number(timeoutMs) : undefined,
      region: effectiveRegion,
      providerSpecificData,
    });
    if (!result.success) {
      if (result.noAccountsConfigured) {
        res.status(400).json(result);
        return;
      }
      const isAuth = result.error?.includes("Authentication failed");
      res.status(isAuth ? 401 : 400).json(result);
      return;
    }
    res.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, models: [], count: 0, error: msg });
  }
});

// POST scan models for a specific configured provider
providerRouter.post("/:id/scan-models", async (req, res) => {
  try {
    const providerId = req.params.id;
    const { baseUrl, apiKey, customHeaders, format, timeoutMs, region, providerSpecificData } = req.body || {};
    const dbProv = ProviderRepository.getProviderById(providerId);
    const regProv = getRegistryProvider(providerId);

    if (!dbProv && !regProv && !baseUrl) {
      res.status(404).json({ success: false, models: [], count: 0, error: `Provider "${providerId}" not found.` });
      return;
    }

    const effectiveRegion = region || regProv?.defaultRegion;

    const result = await scanProviderModels({
      providerId,
      baseUrl,
      apiKey,
      customHeaders,
      format,
      timeoutMs: timeoutMs ? Number(timeoutMs) : undefined,
      region: effectiveRegion,
      providerSpecificData,
    });

    if (!result.success) {
      if (result.noAccountsConfigured) {
        res.status(400).json(result);
        return;
      }
      const isAuth = result.error?.includes("Authentication failed");
      res.status(isAuth ? 401 : 400).json(result);
      return;
    }

    // Automatically persist discovered models to provider in SQLite so they survive reloads
    if (result.models && result.models.length > 0) {
      try {
        const prov = ProviderRepository.ensureProviderExists(providerId);
        const existingSet = new Set(Array.isArray(prov.models) ? prov.models : []);
        let hasNew = false;
        for (const m of result.models) {
          if (!existingSet.has(m.id)) {
            existingSet.add(m.id);
            hasNew = true;
          }
        }
        if (hasNew) {
          prov.models = Array.from(existingSet);
          prov.updatedAt = Date.now();
          ProviderRepository.saveProvider(prov);
        }
      } catch {
        // Fail-open
      }
    }

    res.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, models: [], count: 0, error: msg });
  }
});

// GET single provider details
providerRouter.get("/:id", (req, res) => {
  const provider = ProviderRepository.getProviderWithDefaults(req.params.id);
  if (!provider) {
    res.status(404).json({ error: "Provider not found" });
    return;
  }
  const accounts = ProviderRepository.getAllAccountsByProvider(provider.id);
  res.json({
    ...provider,
    accountsCount: accounts.length,
    accounts: accounts.map((a) => {
      const modelsSet = AccountModelRepository.getAccountModels(a.id);
      return {
        id: a.id,
        name: a.name,
        tag: a.tag || a.providerSpecificData?.tag,
        supportedModelsCount: modelsSet ? modelsSet.size : null,
        isActive: a.isActive,
        rateLimitHits: a.rateLimitHits,
        lastUsedAt: a.lastUsedAt,
        sortOrder: a.sortOrder,
        providerSpecificData: maskSensitivePsd(a.providerSpecificData),
      };
    }),
  });
});

// PUT reorder accounts
providerRouter.put("/:id/accounts/reorder", (req, res) => {
  const { accountIds } = req.body;
  if (Array.isArray(accountIds)) {
    ProviderRepository.reorderAccounts(accountIds);
  }
  res.json({ success: true });
});

// PUT update account details
providerRouter.put("/:id/accounts/:accountId", (req, res) => {
  const { accountId } = req.params;
  const { name, apiKey, isActive, providerSpecificData } = req.body || {};

  try {
    const existing = ProviderRepository.getAccountById(accountId);
    if (!existing) {
      res.status(404).json({ error: "Account not found" });
      return;
    }

    // Preserve existing secrets if UI sent back masked placeholder, delete keys explicitly set to null
    let mergedPsd = providerSpecificData;
    if (providerSpecificData && typeof providerSpecificData === "object") {
      mergedPsd = existing.providerSpecificData ? { ...existing.providerSpecificData } : {};
      for (const [k, v] of Object.entries(providerSpecificData)) {
        if (v === "••••••••" && existing.providerSpecificData?.[k]) {
          continue;
        }
        if (v === null || v === undefined) {
          delete mergedPsd[k];
          continue;
        }
        mergedPsd[k] = v;
      }
    }

    ProviderRepository.updateAccount(accountId, {
      name,
      rawApiKey: apiKey !== undefined ? apiKey : undefined,
      isActive,
      providerSpecificData: mergedPsd,
    });

    cooldownManager.markSuccess(accountId);
    (cooldownManager as any).clearAccount?.(accountId);
    QuotaService.getInstance().invalidateAccountCache(accountId);

    // If API key was explicitly updated with a new non-empty key, clear cached models so account is fresh
    if (apiKey !== undefined && apiKey !== existing.rawApiKey) {
      AccountModelRepository.clearAccountModels(accountId);
    }

    const updated = ProviderRepository.getAccountById(accountId);
    res.json({
      success: true,
      account: {
        id: updated?.id,
        name: updated?.name,
        isActive: updated?.isActive,
        providerSpecificData: maskSensitivePsd(updated?.providerSpecificData),
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to update account" });
  }
});

// PUT toggle account active status
providerRouter.put("/:id/accounts/:accountId/toggle", (req, res) => {
  ProviderRepository.toggleAccount(req.params.accountId, req.body.isActive);
  res.json({ success: true });
});

// DELETE single account
providerRouter.delete("/:id/accounts/:accountId", (req, res) => {
  const { accountId } = req.params;
  ProviderRepository.deleteAccount(accountId);
  cooldownManager.markSuccess(accountId);
  (cooldownManager as any).clearAccount?.(accountId);
  QuotaService.getInstance().invalidateAccountCache(accountId);
  res.json({ success: true });
});

// GET single account supported models
providerRouter.get("/:id/accounts/:accountId/models", (req, res) => {
  const modelsSet = AccountModelRepository.getAccountModels(req.params.accountId);
  if (!modelsSet) {
    res.json({ scanned: false, models: [] });
    return;
  }
  res.json({ scanned: true, models: Array.from(modelsSet).sort() });
});

// PUT strategy and sticky limit
providerRouter.put("/:id/strategy", (req, res) => {
  const { strategy, stickyLimit } = req.body;
  const strat = strategy || null;
  const sticky = stickyLimit != null ? Number(stickyLimit) : null;
  const reg = getRegistryProvider(req.params.id);
  const targetId = reg ? reg.id : req.params.id;
  ProviderRepository.updateProviderStrategy(targetId, strat, sticky);
  res.json({ success: true, strategy: strat, stickyLimit: sticky });
});

// PUT client profile (which real Antigravity client the provider impersonates)
providerRouter.put("/:id/client-profile", (req, res) => {
  const { clientProfile } = req.body;
  const profile = clientProfile || null;
  const reg = getRegistryProvider(req.params.id);
  const targetId = reg ? reg.id : req.params.id;
  ProviderRepository.updateProviderClientProfile(targetId, profile);
  res.json({ success: true, clientProfile: profile });
});

// GET all providers with account counts
providerRouter.get("/", (_req, res) => {
  const providers = ProviderRepository.getAllProviders().filter(
    (p) => p.id !== "combo" && (p as any).category !== "composite"
  );
  const result = providers.map((p) => {
    const accounts = ProviderRepository.getAllAccountsByProvider(p.id);
    return {
      ...p,
      accountsCount: accounts.length,
      accounts: accounts.map((a) => ({
        id: a.id,
        name: a.name,
        isActive: a.isActive,
        rateLimitHits: a.rateLimitHits,
        lastUsedAt: a.lastUsedAt,
        sortOrder: a.sortOrder,
        providerSpecificData: maskSensitivePsd(a.providerSpecificData),
      })),
    };
  });
  res.json(result);
});

// POST create or update provider
providerRouter.post("/", (req, res) => {
  const body = req.body;
  if (!body.name || !body.baseUrl) {
    res.status(400).json({ error: "Name and baseUrl are required." });
    return;
  }

  const rawId = body.id || `prov_${crypto.randomUUID().slice(0, 8)}`;
  const reg = getRegistryProvider(rawId);
  const id = reg ? reg.id : rawId;
  const now = Date.now();

  const existing = ProviderRepository.getProviderById(id);

  const provider = {
    id,
    name: body.name || existing?.name,
    baseUrl: body.baseUrl || existing?.baseUrl,
    format: body.format || existing?.format || "openai",
    isActive: body.isActive !== undefined ? Boolean(body.isActive) : (existing ? existing.isActive : true),
    priority: body.priority !== undefined && !isNaN(Number(body.priority))
      ? Number(body.priority)
      : (existing?.priority ?? 10),
    models: Array.isArray(body.models) ? body.models : (existing?.models || []),
    customHeaders: body.customHeaders !== undefined ? body.customHeaders : (existing?.customHeaders || {}),
    proxyUrl: body.proxyUrl !== undefined ? (body.proxyUrl || undefined) : existing?.proxyUrl,
    thinkingMode: body.thinkingMode || existing?.thinkingMode || "auto",
    strategy: body.strategy !== undefined ? (body.strategy || null) : (existing?.strategy || null),
    stickyLimit: body.stickyLimit !== undefined ? (body.stickyLimit != null ? Number(body.stickyLimit) : 1) : (existing?.stickyLimit ?? 1),
    clientProfile: body.clientProfile !== undefined ? (body.clientProfile || null) : (existing?.clientProfile ?? null),
    createdAt: existing?.createdAt || body.createdAt || now,
    updatedAt: now,
  };

  ProviderRepository.saveProvider(provider);
  res.json(provider);
});

// DELETE provider
providerRouter.delete("/:id", (req, res) => {
  ProviderRepository.deleteProvider(req.params.id);
  res.json({ success: true });
});

// POST add account to provider
providerRouter.post("/:id/accounts", (req, res) => {
  try {
    const { name, apiKey, providerSpecificData } = req.body;
    const providerId = req.params.id;

    const reg = getRegistryProvider(providerId);
    const isNoAuth =
      reg?.noAuth ||
      reg?.requiresApiKey === false ||
      reg?.authType === "none" ||
      providerId === "opencode" ||
      providerId === "oc";
    const isLocal =
      Boolean(reg?.isLocal) ||
      providerId === "ollama-local" ||
      providerId === "lm-studio" ||
      providerId === "jan" ||
      providerId === "local-device";
    const hasProfile = Boolean(providerSpecificData?.profile);

    if (!name && !isLocal && !isNoAuth) {
      res.status(400).json({ error: "Account name is required." });
      return;
    }

    if (!apiKey && !isLocal && !hasProfile && !isNoAuth) {
      res.status(400).json({ error: "API key or credential profile is required." });
      return;
    }

    const ensured = ProviderRepository.ensureProviderExists(providerId);
    const accountId = `acc_${crypto.randomUUID().slice(0, 8)}`;
    const defaultName = isNoAuth
      ? (providerId === "opencode" || providerId === "oc" ? "OpenCode Free" : `${reg?.name || providerId} Default`)
      : isLocal
      ? `${reg?.name || providerId} Local`
      : "Account";
    const defaultKey = (providerId === "opencode" || providerId === "oc") ? "public" : "";

    ProviderRepository.addAccount({
      id: accountId,
      providerId: ensured.id,
      name: name || defaultName,
      rawApiKey: apiKey || defaultKey,
      providerSpecificData,
    });

    res.json({ id: accountId, success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to add account" });
  }
});

// POST bulk add accounts
providerRouter.post("/:id/accounts/bulk", (req, res) => {
  try {
    const { accounts } = req.body;
    const providerId = req.params.id;

    if (!Array.isArray(accounts) || accounts.length === 0) {
      res.status(400).json({ error: "Accounts array is required." });
      return;
    }

    const ensured = ProviderRepository.ensureProviderExists(providerId);
    const planned = accounts.map((item) => ({
      id: `acc_${crypto.randomUUID().slice(0, 8)}`,
      providerId: ensured.id,
      name: item.name || "Account",
      rawApiKey: item.apiKey || "",
      providerSpecificData: item.providerSpecificData,
    }));

    ProviderRepository.bulkAddAccounts(planned);
    res.json({ success: true, count: planned.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to bulk add accounts" });
  }
});

// POST test multiple providers in bulk
providerRouter.post("/test-bulk", async (req, res) => {
  try {
    const { providerIds, timeoutMs } = req.body || {};
    if (!Array.isArray(providerIds) || providerIds.length === 0) {
      res.status(400).json({ error: "providerIds must be a non-empty array" });
      return;
    }
    const results = await testMultipleConnections(providerIds, timeoutMs ? Number(timeoutMs) : undefined);
    res.json({ success: true, results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || "Failed to test connections" });
  }
});

// POST test specific account connection
providerRouter.post("/:id/accounts/:accountId/test", async (req, res) => {
  try {
    const timeoutMs = req.body?.timeoutMs ? Number(req.body.timeoutMs) : undefined;
    const result = await testProviderConnection({
      providerId: req.params.id,
      accountId: req.params.accountId,
      timeoutMs,
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Test failed" });
  }
});

// POST test provider connection (real upstream probe)
providerRouter.post("/:id/test", async (req, res) => {
  try {
    const accountId = (req.query.accountId as string) || req.body?.accountId;
    const timeoutMs = req.body?.timeoutMs ? Number(req.body.timeoutMs) : undefined;
    const result = await testProviderConnection({
      providerId: req.params.id,
      accountId: accountId || undefined,
      timeoutMs,
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, message: err.message || "Test failed" });
  }
});
