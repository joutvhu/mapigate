import { getDatabase } from "../database.js";
import { CryptoVault } from "../crypto/vault.js";
import type { ProviderConfig, ProviderAccount } from "../../shared/types/index.js";
import { getRegistryProvider, type RegistryModel } from "../../shared/constants/providerRegistry.js";
import type { ProviderRegion } from "../../providers/core/types.js";

function serializePsd(psd?: Record<string, any> | null): string | null {
  if (!psd) return null;
  return CryptoVault.encrypt(JSON.stringify(psd));
}

function stripRetiredTokenPlanCookie(providerId: string, psd?: Record<string, any>): Record<string, any> | undefined {
  if (!psd || (providerId !== "xiaomi-tokenplan" && providerId !== "xmtp") || !("mimoCookie" in psd)) return psd;
  const { mimoCookie: _retiredCookie, ...rest } = psd;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function deserializePsd(raw?: string | null): Record<string, any> | undefined {
  if (!raw) return undefined;
  if (raw.trim().startsWith("{")) {
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  try {
    const dec = CryptoVault.decrypt(raw);
    return dec ? JSON.parse(dec) : undefined;
  } catch {
    return undefined;
  }
}

export class ProviderRepository {
  public static getAllProviders(): ProviderConfig[] {
    const db = getDatabase();
    const rows = db.all<any>("SELECT * FROM providers ORDER BY priority ASC, created_at ASC");
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      baseUrl: r.base_url,
      format: r.format,
      isActive: Boolean(r.is_active),
      priority: r.priority,
      models: JSON.parse(r.models || "[]"),
      customHeaders: JSON.parse(r.custom_headers || "{}"),
      proxyUrl: r.proxy_url || undefined,
      thinkingMode: r.thinking_mode || "auto",
      strategy: r.strategy || null,
      stickyLimit: r.sticky_limit != null ? Number(r.sticky_limit) : 1,
      clientProfile: r.client_profile || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  public static getProviderById(id: string): ProviderConfig | undefined {
    const db = getDatabase();
    const cleanId = (id || "").trim();
    if (!cleanId) return undefined;
    const r = db.get<any>("SELECT * FROM providers WHERE id = ?", cleanId);
    if (r) {
      return {
        id: r.id,
        name: r.name,
        baseUrl: r.base_url,
        format: r.format,
        isActive: Boolean(r.is_active),
        priority: r.priority,
        models: JSON.parse(r.models || "[]"),
        customHeaders: JSON.parse(r.custom_headers || "{}"),
        proxyUrl: r.proxy_url || undefined,
        thinkingMode: r.thinking_mode || "auto",
        strategy: r.strategy || null,
        stickyLimit: r.sticky_limit != null ? Number(r.sticky_limit) : 1,
        clientProfile: r.client_profile || null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    }
    const reg = getRegistryProvider(cleanId);
    if (reg && reg.id !== cleanId) {
      return this.getProviderById(reg.id);
    }
    return undefined;
  }

  public static getDefaultHeaders(id: string, clientProfile?: string | null): Record<string, string> {
    const reg = getRegistryProvider(id);
    const profile = reg?.clientProfiles?.find((item) => item.value === clientProfile);
    return { ...(reg?.defaultHeaders || {}), ...(profile?.defaultHeaders || {}) };
  }

  public static getProviderWithDefaults(id: string): (ProviderConfig & {
    defaultHeaders: Record<string, string>;
    userCustomHeaders: Record<string, string>;
    catalogModels: RegistryModel[];
    thinkingOptions: string[];
    noAuth?: boolean;
    regions?: ProviderRegion[];
    defaultRegion?: string;
    supportedFormats?: Array<{ value: string; label: string } | string>;
    rescueInlineTools?: boolean;
    clientProfiles?: Array<{ value: string; label: string }>;
    hasProviderSpecificData?: boolean;
    category?: string;
  }) | undefined {
    const reg = getRegistryProvider(id);
    const dbConfig = this.getProviderById(id) || (reg ? this.getProviderById(reg.id) : undefined);
    if (!dbConfig && !reg) return undefined;

    const base: ProviderConfig = dbConfig || {
      id: reg!.id,
      name: reg!.name,
      baseUrl: reg!.baseUrl,
      format: reg!.format as any,
      isActive: true,
      priority: 10,
      models: reg!.models.map((m) => m.id),
      customHeaders: {},
      proxyUrl: undefined,
      thinkingMode: reg!.thinkingMode || "auto",
      strategy: null,
      stickyLimit: 1,
      clientProfile: null,
      noAuth: Boolean(reg?.noAuth),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Preserve user-configured format if set, fallback to registry or default format
    const format = base.format || reg?.format || "openai";

    const defaultHeaders = this.getDefaultHeaders(base.id, base.clientProfile);
    const userCustomHeaders = base.customHeaders || {};
    const effectiveHeaders: Record<string, string> = { ...defaultHeaders };

    // Apply user customizations:
    // - If value is empty string (""), the header is explicitly deleted/omitted from outgoing requests
    // - If value is non-empty, it overrides the default header or adds a new header
    for (const [k, v] of Object.entries(userCustomHeaders)) {
      if (v === "" || v === null || v === undefined) {
        const matchKey = Object.keys(effectiveHeaders).find(
          (mk) => mk.toLowerCase() === k.toLowerCase()
        );
        if (matchKey) {
          delete effectiveHeaders[matchKey];
        }
        delete effectiveHeaders[k];
      } else {
        const matchKey = Object.keys(effectiveHeaders).find(
          (mk) => mk.toLowerCase() === k.toLowerCase()
        );
        if (matchKey && matchKey !== k) {
          delete effectiveHeaders[matchKey];
        }
        effectiveHeaders[k] = v;
      }
    }

    const models =
      base.models && base.models.length > 0
        ? base.models
        : (reg?.models.map((m) => m.id) || []);

    return {
      ...base,
      format: format as any,
      category: reg?.category,
      noAuth: base.noAuth !== undefined ? base.noAuth : Boolean(reg?.noAuth),
      customHeaders: effectiveHeaders,
      userCustomHeaders,
      models,
      defaultHeaders,
      catalogModels: reg?.models || [],
      thinkingOptions: reg?.thinkingOptions ? [...reg.thinkingOptions] : [],
      regions: reg?.regions,
      defaultRegion: reg?.defaultRegion,
      supportedFormats: reg?.supportedFormats,
      rescueInlineTools: reg?.rescueInlineTools,
      clientProfiles: reg?.clientProfiles,
      hasProviderSpecificData: reg?.hasProviderSpecificData,
    };
  }

  public static saveProvider(provider: ProviderConfig): void {
    const db = getDatabase();
    const reg = getRegistryProvider(provider.id);
    const targetId = reg?.id || provider.id;

    db.run(
      `INSERT INTO providers (id, name, base_url, format, is_active, priority, models, custom_headers, proxy_url, thinking_mode, strategy, sticky_limit, client_profile, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         base_url = excluded.base_url,
         format = excluded.format,
         is_active = excluded.is_active,
         priority = excluded.priority,
         models = excluded.models,
         custom_headers = excluded.custom_headers,
         proxy_url = excluded.proxy_url,
         thinking_mode = excluded.thinking_mode,
         strategy = excluded.strategy,
         sticky_limit = excluded.sticky_limit,
         client_profile = excluded.client_profile,
         updated_at = excluded.updated_at`,
      targetId,
      provider.name,
      provider.baseUrl,
      provider.format,
      provider.isActive ? 1 : 0,
      provider.priority ?? 0,
      JSON.stringify(provider.models || []),
      JSON.stringify(provider.customHeaders || {}),
      provider.proxyUrl || null,
      provider.thinkingMode || "auto",
      provider.strategy || null,
      provider.stickyLimit != null ? provider.stickyLimit : 1,
      provider.clientProfile || null,
      provider.createdAt ?? Date.now(),
      provider.updatedAt ?? Date.now()
    );
  }

  public static ensureProviderExists(providerId: string, fallbackName?: string): ProviderConfig {
    const rawId = (providerId || "").trim();
    if (!rawId) {
      throw new Error("Provider ID cannot be empty");
    }

    // 1. Direct DB lookup
    const existing = this.getProviderById(rawId);
    if (existing) {
      return existing;
    }

    // 2. Registry lookup (supports exact id, aliases, case-insensitivity)
    const reg = getRegistryProvider(rawId);
    if (reg) {
      // Check if canonical registry ID already exists in DB (e.g. if rawId was an alias)
      const existingCanonical = this.getProviderById(reg.id);
      if (existingCanonical) {
        return existingCanonical;
      }

      const defaults = this.getProviderWithDefaults(reg.id);
      const now = Date.now();
      const config: ProviderConfig = {
        id: reg.id,
        name: defaults?.name || reg.name || fallbackName || reg.id,
        baseUrl: defaults?.baseUrl || reg.baseUrl || "https://api.openai.com",
        format: (defaults?.format || reg.format || "openai") as any,
        isActive: true,
        priority: defaults?.priority ?? 10,
        models: defaults?.models && defaults.models.length > 0
          ? defaults.models
          : (reg.models?.map((m) => m.id) || []),
        customHeaders: defaults?.userCustomHeaders && Object.keys(defaults.userCustomHeaders).length > 0
          ? defaults.userCustomHeaders
          : {},
        proxyUrl: defaults?.proxyUrl || undefined,
        thinkingMode: defaults?.thinkingMode || reg.thinkingMode || "auto",
        strategy: defaults?.strategy || null,
        stickyLimit: defaults?.stickyLimit != null ? defaults.stickyLimit : 1,
        clientProfile: defaults?.clientProfile || null,
        createdAt: now,
        updatedAt: now,
      };

      this.saveProvider(config);
      return config;
    }

    // 3. Fallback for custom / unregistered provider
    const now = Date.now();
    const fallbackConfig: ProviderConfig = {
      id: rawId,
      name: fallbackName || rawId,
      baseUrl: "https://api.openai.com",
      format: "openai",
      isActive: true,
      priority: 10,
      models: [],
      customHeaders: {},
      proxyUrl: undefined,
      thinkingMode: "auto",
      strategy: null,
      stickyLimit: 1,
      clientProfile: null,
      createdAt: now,
      updatedAt: now,
    };

    this.saveProvider(fallbackConfig);
    return fallbackConfig;
  }

  public static syncRegistryDefaults(): void {
    const allInDb = this.getAllProviders();
    for (const prov of allInDb) {
      const reg = getRegistryProvider(prov.id);
      if (!reg) continue;

      let changed = false;

      // Sync protocol format if registry has updated format in metadata.ts,
      // UNLESS provider supports multiple formats (supportedFormats) and user's choice is one of them!
      const isUserSupportedFormat =
        Array.isArray(reg.supportedFormats) &&
        reg.supportedFormats.some((f) => (typeof f === "string" ? f : f.value) === prov.format);

      if (reg.format && prov.format !== reg.format && !isUserSupportedFormat) {
        prov.format = reg.format as any;
        changed = true;
      }

      // Sync new models from catalog only if provider has no custom/scanned models configured
      // (Preserve user's custom and dynamically scanned model list across restarts)
      if (Array.isArray(reg.models) && reg.models.length > 0) {
        const hasExistingCustomModels = Array.isArray(prov.models) && prov.models.length > 0;
        if (!hasExistingCustomModels) {
          prov.models = reg.models.map((m) => m.id);
          changed = true;
        }
      }

      // Clean legacy seeded defaultHeaders from DB custom_headers
      // - If customHeaders matches the complete set of registry default header keys, it was a legacy auto-seeded snapshot!
      // - Otherwise, preserve user overrides (where value differs from current default) and user-added headers,
      //   while stripping only keys that are identical to current default headers.
      if (prov.customHeaders && Object.keys(prov.customHeaders).length > 0) {
        const regHeaders = reg.defaultHeaders || {};
        const regKeys = Object.keys(regHeaders);
        const customKeys = Object.keys(prov.customHeaders);

        // If DB has the exact full set of legacy seeded default keys (and none was explicitly disabled)
        // Note: Only apply full wipe if there are multiple default keys (regKeys.length > 1) and all match default keys,
        // preventing single-header providers (like Anthropic) from wiping legitimate user customizations.
        const isLegacyFullSnapshot =
          regKeys.length > 1 &&
          customKeys.length === regKeys.length &&
          customKeys.every((k) => k in regHeaders && prov.customHeaders![k] !== "");

        if (isLegacyFullSnapshot) {
          prov.customHeaders = {};
          changed = true;
        } else {
          const cleanedCustom: Record<string, string> = {};
          let strippedAny = false;
          for (const [k, v] of Object.entries(prov.customHeaders)) {
            if (v !== "" && regHeaders[k] !== undefined && regHeaders[k] === v) {
              // Value is identical to current official default, no need to store override
              strippedAny = true;
            } else {
              // User disabled header (v === ""), user override (v !== regHeaders[k]), or extra custom header: PRESERVE!
              cleanedCustom[k] = v;
            }
          }
          if (strippedAny) {
            prov.customHeaders = cleanedCustom;
            changed = true;
          }
        }
      }

      if (changed) {
        prov.updatedAt = Date.now();
        this.saveProvider(prov);
      }
    }
  }

  public static seedDefaultProviders(): void {
    const db = getDatabase();
    let isSeeded = false;
    try {
      const seededRow = db.get<{ value?: string }>(
        "SELECT value FROM settings WHERE key = 'core_providers_seeded'"
      );
      isSeeded = Boolean(seededRow?.value);
    } catch {}

    if (!isSeeded) {
      const coreProviders = [
        "claude",
        "cursor",
        "codex",
        "kiro",
        "antigravity",
        "github",
        "openai",
        "deepseek",
        "gemini",
      ];
      for (const pId of coreProviders) {
        try {
          this.ensureProviderExists(pId);
        } catch {
          // Fail-open
        }
      }
      try {
        db.run(
          "INSERT INTO settings (key, value) VALUES ('core_providers_seeded', '1') ON CONFLICT(key) DO NOTHING"
        );
      } catch {}
    }
    try {
      this.syncRegistryDefaults();
    } catch {
      // Fail-open
    }
  }

  public static updateProviderStrategy(id: string, strategy: string | null, stickyLimit: number | null): void {
    const db = getDatabase();
    const provider = this.ensureProviderExists(id);
    db.run(
      `UPDATE providers SET strategy = ?, sticky_limit = ?, updated_at = ? WHERE id = ?`,
      strategy,
      stickyLimit,
      Date.now(),
      provider.id
    );
  }

  public static updateProviderClientProfile(id: string, profile: string | null): void {
    const db = getDatabase();
    const provider = this.ensureProviderExists(id);
    db.run(
      `UPDATE providers SET client_profile = ?, updated_at = ? WHERE id = ?`,
      profile,
      Date.now(),
      provider.id
    );
  }

  public static deleteProvider(id: string): void {
    const db = getDatabase();
    db.run("DELETE FROM providers WHERE id = ?", id);
  }

  public static getAllAccounts(): (ProviderAccount & { rawApiKey: string })[] {
    const db = getDatabase();
    const rows = db.all<any>(
      "SELECT * FROM provider_accounts ORDER BY provider_id ASC, sort_order ASC, created_at ASC, rowid ASC"
    );

    return rows.map((r) => {
      const psd = stripRetiredTokenPlanCookie(r.provider_id, deserializePsd(r.provider_specific_data));
      return {
        id: r.id,
        providerId: r.provider_id,
        name: r.name,
        tag: psd?.tag || undefined,
        apiKeyEncrypted: r.api_key_encrypted,
        rawApiKey: CryptoVault.decrypt(r.api_key_encrypted),
        isActive: Boolean(r.is_active),
        rateLimitHits: r.rate_limit_hits,
        sortOrder: r.sort_order ?? 0,
        lastUsedAt: r.last_used_at,
        createdAt: r.created_at,
        providerSpecificData: psd,
        cachedQuotas: r.cached_quotas || undefined,
        quotaFetchedAt: r.quota_fetched_at || undefined,
      };
    });
  }

  public static bulkToggleAccounts(accountIds: string[], isActive: boolean): void {
    if (!accountIds || accountIds.length === 0) return;
    const db = getDatabase();
    db.exec("BEGIN TRANSACTION;");
    try {
      for (const id of accountIds) {
        db.run("UPDATE provider_accounts SET is_active = ? WHERE id = ?", isActive ? 1 : 0, id);
      }
      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {}
      throw err;
    }
  }

  public static updateCachedQuota(
    accountId: string,
    cachedQuotas: string | null,
    quotaFetchedAt: number = Date.now()
  ): void {
    const db = getDatabase();
    db.run(
      "UPDATE provider_accounts SET cached_quotas = ?, quota_fetched_at = ? WHERE id = ?",
      cachedQuotas,
      quotaFetchedAt,
      accountId
    );
  }

  public static getAllAccountsByProvider(providerId: string): (ProviderAccount & { rawApiKey: string })[] {
    const db = getDatabase();
    const reg = getRegistryProvider(providerId);
    const targetProviderId = reg?.id || providerId;
    const rows = db.all<any>(
      "SELECT * FROM provider_accounts WHERE (provider_id = ? OR provider_id = ?) ORDER BY sort_order ASC, created_at ASC, rowid ASC",
      providerId,
      targetProviderId
    );

    const isNoKey =
      Boolean(reg?.noAuth) ||
      reg?.requiresApiKey === false ||
      reg?.authType === "none" ||
      targetProviderId === "opencode" ||
      targetProviderId === "oc";

    if (rows.length === 0 && isNoKey) {
      const isOC = targetProviderId === "opencode" || targetProviderId === "oc";
      return [
        {
          id: isOC ? "acc_opencode_free" : `acc_${targetProviderId}_default`,
          providerId: targetProviderId,
          name: isOC ? "OpenCode Free (Public)" : `${reg?.name || targetProviderId} (Default)`,
          apiKeyEncrypted: "",
          rawApiKey: isOC ? "public" : "",
          isActive: true,
          rateLimitHits: 0,
          sortOrder: 0,
          lastUsedAt: 0,
          createdAt: 0,
        },
      ];
    }

    return rows.map((r) => {
      const psd = stripRetiredTokenPlanCookie(r.provider_id, deserializePsd(r.provider_specific_data));
      return {
        id: r.id,
        providerId: r.provider_id,
        name: r.name,
        tag: psd?.tag || undefined,
        apiKeyEncrypted: r.api_key_encrypted,
        rawApiKey: CryptoVault.decrypt(r.api_key_encrypted),
        isActive: Boolean(r.is_active),
        rateLimitHits: r.rate_limit_hits,
        sortOrder: r.sort_order ?? 0,
        lastUsedAt: r.last_used_at,
        createdAt: r.created_at,
        providerSpecificData: psd,
        cachedQuotas: r.cached_quotas || undefined,
        quotaFetchedAt: r.quota_fetched_at || undefined,
      };
    });
  }

  public static hasActiveAccount(providerId: string): boolean {
    const db = getDatabase();
    const reg = getRegistryProvider(providerId);
    const targetProviderId = reg?.id || providerId;
    const isNoKey =
      Boolean(reg?.noAuth) ||
      reg?.requiresApiKey === false ||
      reg?.authType === "none" ||
      targetProviderId === "opencode" ||
      targetProviderId === "oc";
    if (isNoKey) return true;

    const row = db.get<{ found: number }>(
      "SELECT 1 AS found FROM provider_accounts WHERE (provider_id = ? OR provider_id = ?) AND is_active = 1 AND (COALESCE(api_key_encrypted, '') != '' OR COALESCE(provider_specific_data, '') != '') LIMIT 1",
      providerId,
      targetProviderId
    );
    return Boolean(row?.found);
  }

  public static getAccountsByProvider(providerId: string): (ProviderAccount & { rawApiKey: string })[] {
    const db = getDatabase();
    const reg = getRegistryProvider(providerId);
    const targetProviderId = reg?.id || providerId;
    const rows = db.all<any>(
      "SELECT * FROM provider_accounts WHERE (provider_id = ? OR provider_id = ?) AND is_active = 1 ORDER BY sort_order ASC, rate_limit_hits ASC, created_at ASC, rowid ASC",
      providerId,
      targetProviderId
    );

    const isNoKey =
      Boolean(reg?.noAuth) ||
      reg?.requiresApiKey === false ||
      reg?.authType === "none" ||
      targetProviderId === "opencode" ||
      targetProviderId === "oc";

    if (rows.length === 0 && isNoKey) {
      const isOC = targetProviderId === "opencode" || targetProviderId === "oc";
      return [
        {
          id: isOC ? "acc_opencode_free" : `acc_${targetProviderId}_default`,
          providerId: targetProviderId,
          name: isOC ? "OpenCode Free (Public)" : `${reg?.name || targetProviderId} (Default)`,
          apiKeyEncrypted: "",
          rawApiKey: isOC ? "public" : "",
          isActive: true,
          rateLimitHits: 0,
          sortOrder: 0,
          lastUsedAt: 0,
          createdAt: 0,
        },
      ];
    }

    return rows.map((r) => {
      const psd = stripRetiredTokenPlanCookie(r.provider_id, deserializePsd(r.provider_specific_data));
      return {
        id: r.id,
        providerId: r.provider_id,
        name: r.name,
        tag: psd?.tag || undefined,
        apiKeyEncrypted: r.api_key_encrypted,
        rawApiKey: CryptoVault.decrypt(r.api_key_encrypted),
        isActive: Boolean(r.is_active),
        rateLimitHits: r.rate_limit_hits,
        sortOrder: r.sort_order ?? 0,
        lastUsedAt: r.last_used_at,
        createdAt: r.created_at,
        providerSpecificData: psd,
        cachedQuotas: r.cached_quotas || undefined,
        quotaFetchedAt: r.quota_fetched_at || undefined,
      };
    });
  }

  public static getAccountById(id: string): (ProviderAccount & { rawApiKey: string }) | undefined {
    const db = getDatabase();
    const r = db.get<any>("SELECT * FROM provider_accounts WHERE id = ?", id);
    if (!r) {
      if (id === "acc_opencode_free") {
        return {
          id: "acc_opencode_free",
          providerId: "opencode",
          name: "OpenCode Free (Public)",
          apiKeyEncrypted: "",
          rawApiKey: "public",
          isActive: true,
          rateLimitHits: 0,
          lastUsedAt: 0,
          createdAt: 0,
        };
      }
      if (id.startsWith("acc_") && id.endsWith("_default")) {
        const pId = id.slice(4, -8);
        const reg = getRegistryProvider(pId);
        if (reg?.noAuth || reg?.requiresApiKey === false || reg?.authType === "none") {
          return {
            id,
            providerId: reg.id || pId,
            name: `${reg.name || pId} (Default)`,
            apiKeyEncrypted: "",
            rawApiKey: "",
            isActive: true,
            rateLimitHits: 0,
            lastUsedAt: 0,
            createdAt: 0,
          };
        }
      }
      return undefined;
    }
    const psd = stripRetiredTokenPlanCookie(r.provider_id, deserializePsd(r.provider_specific_data));
    return {
      id: r.id,
      providerId: r.provider_id,
      name: r.name,
      tag: psd?.tag || undefined,
      apiKeyEncrypted: r.api_key_encrypted,
      rawApiKey: CryptoVault.decrypt(r.api_key_encrypted),
      isActive: Boolean(r.is_active),
      rateLimitHits: r.rate_limit_hits,
      sortOrder: r.sort_order ?? 0,
      lastUsedAt: r.last_used_at,
      createdAt: r.created_at,
      providerSpecificData: psd,
      cachedQuotas: r.cached_quotas || undefined,
      quotaFetchedAt: r.quota_fetched_at || undefined,
    };
  }

  public static addAccount(account: {
    id: string;
    providerId: string;
    name: string;
    tag?: string;
    rawApiKey?: string;
    providerSpecificData?: Record<string, any>;
    sortOrder?: number;
  }): void {
    const provider = this.ensureProviderExists(account.providerId);
    const db = getDatabase();
    const rawKey = account.rawApiKey || "";
    const encryptedKey = CryptoVault.encrypt(rawKey);
    const now = Date.now();
    const psd = stripRetiredTokenPlanCookie(
      provider.id,
      account.tag && !account.providerSpecificData?.tag
      ? { ...account.providerSpecificData, tag: account.tag }
      : account.providerSpecificData
    );
    const psdSerialized = serializePsd(psd);
    const maxOrderRow = db.get<any>(
      "SELECT MAX(sort_order) as max_order FROM provider_accounts WHERE provider_id = ?",
      provider.id
    );
    const nextOrder =
      maxOrderRow?.max_order !== null && maxOrderRow?.max_order !== undefined
        ? Number(maxOrderRow.max_order) + 1
        : 0;
    const sortOrder = account.sortOrder ?? nextOrder;

    db.run(
      `INSERT INTO provider_accounts (id, provider_id, name, api_key_encrypted, is_active, rate_limit_hits, sort_order, created_at, provider_specific_data)
       VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)`,
      account.id,
      provider.id,
      account.name,
      encryptedKey,
      sortOrder,
      now,
      psdSerialized
    );
  }

  public static bulkAddAccounts(
    accounts: Array<{
      id: string;
      providerId: string;
      name: string;
      rawApiKey?: string;
      providerSpecificData?: Record<string, any>;
      sortOrder?: number;
    }>
  ): void {
    if (!accounts || accounts.length === 0) return;
    const db = getDatabase();
    const now = Date.now();
    db.exec("BEGIN TRANSACTION;");
    try {
      for (let i = 0; i < accounts.length; i++) {
        const acc = accounts[i];
        const provider = this.ensureProviderExists(acc.providerId);
        const rawKey = acc.rawApiKey || "";
        const encryptedKey = CryptoVault.encrypt(rawKey);
        const psdSerialized = serializePsd(acc.providerSpecificData);
        const sortOrder = acc.sortOrder ?? i;
        db.run(
          `INSERT INTO provider_accounts (id, provider_id, name, api_key_encrypted, is_active, rate_limit_hits, sort_order, created_at, provider_specific_data)
           VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)`,
          acc.id,
          provider.id,
          acc.name,
          encryptedKey,
          sortOrder,
          now,
          psdSerialized
        );
      }
      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {}
      throw err;
    }
  }

  public static updateAccount(
    id: string,
    updates: {
      name?: string;
      rawApiKey?: string;
      isActive?: boolean;
      providerSpecificData?: Record<string, any>;
    }
  ): void {
    const db = getDatabase();
    const existing = db.get<any>("SELECT * FROM provider_accounts WHERE id = ?", id);
    if (!existing) return;

    const newEncryptedKey =
      updates.rawApiKey !== undefined && updates.rawApiKey !== "••••••••"
        ? CryptoVault.encrypt(updates.rawApiKey)
        : existing.api_key_encrypted;
    const newName = updates.name !== undefined ? updates.name : existing.name;
    const newIsActive = updates.isActive !== undefined ? (updates.isActive ? 1 : 0) : existing.is_active;
    let newPsd = existing.provider_specific_data;
    if (updates.providerSpecificData !== undefined) {
      const mergedPsd: Record<string, any> = {};
      for (const [k, v] of Object.entries(updates.providerSpecificData)) {
        if (v !== null && v !== undefined) {
          mergedPsd[k] = v;
        }
      }
      if (existing.provider_specific_data) {
        const existingPsd = deserializePsd(existing.provider_specific_data);
        if (existingPsd) {
          for (const [k, v] of Object.entries(mergedPsd)) {
            if (v === "••••••••" && existingPsd[k] !== undefined) {
              mergedPsd[k] = existingPsd[k];
            }
          }
        }
      }
      const sanitizedPsd = stripRetiredTokenPlanCookie(existing.provider_id, mergedPsd);
      newPsd = sanitizedPsd ? serializePsd(sanitizedPsd) : null;
    } else if (existing.provider_id === "xiaomi-tokenplan" || existing.provider_id === "xmtp") {
      const existingPsd = deserializePsd(existing.provider_specific_data);
      const sanitizedPsd = stripRetiredTokenPlanCookie(existing.provider_id, existingPsd);
      newPsd = sanitizedPsd ? serializePsd(sanitizedPsd) : null;
    }

    db.run(
      `UPDATE provider_accounts
       SET name = ?, api_key_encrypted = ?, is_active = ?, provider_specific_data = ?
       WHERE id = ?`,
      newName,
      newEncryptedKey,
      newIsActive,
      newPsd,
      id
    );
  }

  public static deleteAccount(id: string): void {
    const db = getDatabase();
    db.run("DELETE FROM provider_accounts WHERE id = ?", id);
  }

  public static recordAccountUsed(id: string): void {
    const db = getDatabase();
    db.run("UPDATE provider_accounts SET last_used_at = ? WHERE id = ?", Date.now(), id);
  }

  public static toggleAccount(accountId: string, isActive?: boolean): void {
    const db = getDatabase();
    if (isActive !== undefined) {
      db.run("UPDATE provider_accounts SET is_active = ? WHERE id = ?", isActive ? 1 : 0, accountId);
    } else {
      db.run("UPDATE provider_accounts SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END WHERE id = ?", accountId);
    }
  }

  public static reorderAccounts(accountIds: string[]): void {
    if (!accountIds || accountIds.length === 0) return;
    const db = getDatabase();
    db.exec("BEGIN TRANSACTION;");
    try {
      accountIds.forEach((id, index) => {
        db.run("UPDATE provider_accounts SET sort_order = ? WHERE id = ?", index, id);
      });
      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {}
      throw err;
    }
  }

  public static recordRateLimitHit(id: string): void {
    const db = getDatabase();
    db.run("UPDATE provider_accounts SET rate_limit_hits = rate_limit_hits + 1 WHERE id = ?", id);
  }

  public static resetRateLimitHits(providerId: string): void {
    const db = getDatabase();
    db.run("UPDATE provider_accounts SET rate_limit_hits = 0 WHERE provider_id = ?", providerId);
  }
}
