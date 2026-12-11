import { ProviderRegistry } from "../../providers/core/registry.js";
import { getRegistryProvider, type ProviderRegistryItem } from "../../shared/constants/providerRegistry.js";
import type { ScanModelsOptions, ScanModelsResult, ScannedModel } from "../../shared/types/index.js";
import { AccountModelRepository } from "../../storage/repositories/accountModelRepo.js";
import { ProviderRepository } from "../../storage/repositories/providerRepo.js";
import { ensureFreshCredentials } from "../usage/tokenHelper.js";
import { resolveCandidateUrls } from "./urlResolver.js";

export { resolveCandidateUrls } from "./urlResolver.js";

export { extractModelsFromPayload } from "./payloadExtractor.js";

function extractUrlHost(urlStr?: string): string {
  if (!urlStr) return "";
  try {
    return new URL(urlStr).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

/**
 * Scans models from an upstream provider API endpoint.
 * Probes candidate URLs with decrypted credentials and parses the response safely.
 */
export async function scanProviderModels(options: ScanModelsOptions): Promise<ScanModelsResult> {
  try {
    const { providerId, accountId, apiKey, timeoutMs = 8000, providerSpecificData } = options;
    let { baseUrl, customHeaders, format, region } = options;

    let registryItem: ProviderRegistryItem | undefined;
    if (providerId) {
      registryItem = getRegistryProvider(providerId);
      if (!region && registryItem?.defaultRegion) {
        region = registryItem.defaultRegion;
      }
    }

    let accountsToScan: {
      id: string;
      name: string;
      apiKey: string;
      region?: string;
      providerSpecificData?: Record<string, any>;
    }[] = [];

    // Resolve missing parameters from ProviderRepository if providerId is specified
    let dbProvider: any;
    let hasExplicitBaseOverride = false;
    if (providerId) {
      dbProvider = ProviderRepository.getProviderById(providerId);

      const customTargetHost = options.baseUrl ? extractUrlHost(options.baseUrl) : "";
      if (customTargetHost && !apiKey && !isLoopbackHost(customTargetHost)) {
        const knownHosts = new Set(
          [
            extractUrlHost(dbProvider?.baseUrl),
            extractUrlHost(dbProvider?.modelsUrl),
            extractUrlHost(registryItem?.baseUrl),
            extractUrlHost(registryItem?.modelsUrl),
            extractUrlHost(registryItem?.validateUrl),
          ].filter(Boolean)
        );
        if (knownHosts.size > 0 && !knownHosts.has(customTargetHost)) {
          return {
            success: false,
            models: [],
            count: 0,
            error: "Explicit API key is required when scanning a custom external baseUrl that differs from the configured provider host.",
          };
        }
      }

      const defaultKnownUrls = new Set(
        [
          dbProvider?.modelsUrl,
          registryItem?.modelsUrl,
          dbProvider?.baseUrl,
          registryItem?.baseUrl,
        ]
          .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
          .map((u) => u.trim().replace(/\/+$/, ""))
      );
      const normalizedOptionBase = options.baseUrl ? options.baseUrl.trim().replace(/\/+$/, "") : "";
      hasExplicitBaseOverride = Boolean(normalizedOptionBase && !defaultKnownUrls.has(normalizedOptionBase));

      if (!baseUrl) {
        baseUrl = dbProvider?.modelsUrl || registryItem?.modelsUrl || dbProvider?.baseUrl || registryItem?.baseUrl;
      }

      if (!format) {
        format = dbProvider?.format || registryItem?.format;
      }

      if (!customHeaders) {
        customHeaders = {
          ...(registryItem?.defaultHeaders || {}),
          ...(dbProvider?.customHeaders || {}),
        };
      } else {
        customHeaders = {
          ...(registryItem?.defaultHeaders || {}),
          ...(dbProvider?.customHeaders || {}),
          ...customHeaders,
        };
      }

      if (apiKey) {
        accountsToScan = [{
          id: "explicit",
          name: "Custom API Key",
          apiKey,
          region: region || providerSpecificData?.region,
          providerSpecificData,
        }];
      } else {
        let accounts = accountId
          ? ProviderRepository.getAllAccountsByProvider(providerId)
          : ProviderRepository.getAccountsByProvider(providerId);
        if (accounts.length === 0) {
          accounts = ProviderRepository.getAllAccountsByProvider(providerId);
        }
        if (accountId) {
          accounts = accounts.filter((a) => a.id === accountId);
        }
        if (accounts.length > 0) {
          accountsToScan = accounts.map((a) => ({
            id: a.id,
            name: a.name,
            apiKey: a.rawApiKey || "",
            region: a.providerSpecificData?.region || region,
            providerSpecificData: a.providerSpecificData || providerSpecificData,
          }));
        } else {
          const isZeroAuth =
            registryItem?.noAuth ||
            registryItem?.requiresApiKey === false ||
            registryItem?.authType === "none" ||
            Boolean(registryItem?.isLocal) ||
            providerId === "opencode" ||
            providerId === "oc" ||
            providerId === "ollama-local" ||
            providerId === "lm-studio" ||
            providerId === "jan" ||
            providerId === "local-device";
          if (isZeroAuth) {
            accountsToScan = [{
              id: "acc_zero_auth",
              name: `${registryItem?.name || providerId} (Local/Free)`,
              apiKey: "public",
              region,
              providerSpecificData,
            }];
          } else {
            return {
              success: false,
              models: [],
              count: 0,
              noAccountsConfigured: true,
              error: `No configured accounts found for "${dbProvider?.name || registryItem?.name || providerId}". Please add an API key or account in the provider accounts section first.`,
            };
          }
        }
      }
    } else {
      accountsToScan = [{
        id: "ad-hoc",
        name: "Default",
        apiKey: apiKey || "",
        region: region || providerSpecificData?.region,
        providerSpecificData,
      }];
    }

    // Refresh OAuth / token credentials if needed
    for (const acc of accountsToScan) {
      if (acc.id !== "explicit" && acc.id !== "ad-hoc" && acc.id !== "acc_opencode_free") {
        try {
          const fresh = await ensureFreshCredentials(
            acc.id,
            providerId || "",
            acc.apiKey,
            acc.providerSpecificData
          );
          if (fresh.accessToken || fresh.apiKey) {
            acc.apiKey = fresh.accessToken || fresh.apiKey || acc.apiKey;
            acc.providerSpecificData = {
              ...(acc.providerSpecificData || {}),
              ...(fresh.providerSpecificData || {}),
            };
          }
        } catch {
          // If refresh fails, continue with existing key
        }
      }
    }

    const hasAnyAccountBaseUrl = accountsToScan.some(
      (a) => typeof a.providerSpecificData?.baseUrl === "string" && a.providerSpecificData.baseUrl.trim().length > 0
    );

    if (!baseUrl && !hasAnyAccountBaseUrl) {
      return {
        success: false,
        models: [],
        count: 0,
        error: "Base URL is required to scan models.",
      };
    }

    if (baseUrl) {
      const candidateUrls = resolveCandidateUrls(baseUrl, format, providerId, registryItem, region);
      if (candidateUrls.length === 0 && !hasAnyAccountBaseUrl) {
        return {
          success: false,
          models: [],
          count: 0,
          error: "No candidate endpoint URLs could be resolved from the provided baseUrl.",
        };
      }
    }

    const modelsById = new Map<string, ScannedModel>();
    const scannedAccounts: { id: string; name: string }[] = [];
    const failedAccounts: { id: string; name: string; error?: string }[] = [];
    let discoveredEndpointUrl: string | undefined;

    const providerInstance = ProviderRegistry.get(providerId || "openai");

    // Scan using all candidate accounts delegated to provider instance
    for (const account of accountsToScan) {
      const accountRegion = account.region || account.providerSpecificData?.region || region;
      const accountBaseUrl =
        !hasExplicitBaseOverride && typeof account.providerSpecificData?.baseUrl === "string"
          ? account.providerSpecificData.baseUrl.trim()
          : "";
      const effectiveBaseUrl = accountBaseUrl || baseUrl;
      const effectivePsd =
        hasExplicitBaseOverride && account.providerSpecificData
          ? { ...account.providerSpecificData, baseUrl: undefined }
          : account.providerSpecificData;
      const effectiveAccount =
        hasExplicitBaseOverride && account.providerSpecificData
          ? { ...account, providerSpecificData: effectivePsd }
          : account;

      const probeRes = await providerInstance.probeModels?.({
        account: effectiveAccount,
        apiKey: account.apiKey,
        baseUrl: effectiveBaseUrl,
        customHeaders,
        format,
        timeoutMs,
        region: accountRegion,
        providerSpecificData: effectivePsd,
      });

      if (probeRes?.success) {
        if (!discoveredEndpointUrl && probeRes.endpointUrl) {
          discoveredEndpointUrl = probeRes.endpointUrl;
        }
        const accountModelIds: string[] = [];
        for (const m of probeRes.models || []) {
          if (!modelsById.has(m.id)) {
            modelsById.set(m.id, m);
          }
          accountModelIds.push(m.id);
        }
        // Persist account-specific supported models if not an ad-hoc explicit key
        if (account.id && account.id !== "explicit" && !account.id.startsWith("acc_virtual") && accountModelIds.length > 0) {
          AccountModelRepository.setAccountModels(account.id, accountModelIds);
        }
        scannedAccounts.push({ id: account.id, name: account.name });
      } else {
        failedAccounts.push({
          id: account.id,
          name: account.name,
          error: probeRes?.authError || probeRes?.error || "Failed to scan account",
        });
      }
    }

    if (scannedAccounts.length > 0 && modelsById.size > 0) {
      return {
        success: true,
        endpointUrl: discoveredEndpointUrl,
        models: Array.from(modelsById.values()),
        count: modelsById.size,
        scannedAccounts,
        failedAccounts: failedAccounts.length > 0 ? failedAccounts : undefined,
      };
    }

    // Graceful fallback to static catalog models for Kiro / Amazon Q / Gemini CLI if available
    if (
      modelsById.size === 0 &&
      (providerId === "kiro" ||
        providerId === "amazon-q" ||
        providerId === "gemini-cli" ||
        registryItem?.id === "kiro" ||
        registryItem?.id === "amazon-q" ||
        registryItem?.id === "gemini-cli") &&
      registryItem?.models?.length
    ) {
      for (const m of registryItem.models) {
        modelsById.set(m.id, {
          id: m.id,
          name: m.name || m.id,
          contextLength: m.contextLength,
          capabilities: {
            vision: Boolean(m.capabilities?.includes("vision")),
            reasoning: Boolean(m.capabilities?.includes("reasoning")),
            audio: Boolean(m.capabilities?.includes("audio")),
          },
          raw: m,
        });
      }
      return {
        success: true,
        endpointUrl: discoveredEndpointUrl || baseUrl,
        models: Array.from(modelsById.values()),
        count: modelsById.size,
        scannedAccounts:
          scannedAccounts.length > 0
            ? scannedAccounts
            : accountsToScan.map((a) => ({ id: a.id, name: a.name })),
        failedAccounts: failedAccounts.length > 0 ? failedAccounts : undefined,
      };
    }

    const fallbackEmptyMessage =
      scannedAccounts.length > 0 && failedAccounts.length === 0
        ? "Connected to provider, but no available models were returned for the configured account(s)."
        : "Could not discover models from any candidate endpoints.";

    return {
      success: false,
      models: [],
      count: 0,
      failedAccounts: failedAccounts.length > 0 ? failedAccounts : undefined,
      error: failedAccounts[0]?.error || fallbackEmptyMessage,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      models: [],
      count: 0,
      error: `Model scanner error: ${msg}`,
    };
  }
}
