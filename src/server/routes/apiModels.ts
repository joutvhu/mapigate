import { Router } from "express";
import { ModelRepository } from "../../storage/repositories/modelRepo.js";
import { ProviderRepository } from "../../storage/repositories/providerRepo.js";
import { AccountModelRepository } from "../../storage/repositories/accountModelRepo.js";
import { ComboRepository } from "../../storage/repositories/comboRepo.js";
import { SettingsRepository } from "../../storage/repositories/settingsRepo.js";
import { ToolMappingRepository } from "../../storage/repositories/toolMappingRepo.js";
import { PROVIDER_REGISTRY, getRegistryProvider } from "../../shared/constants/providerRegistry.js";
import { getCapabilitiesForModel, aggregateComboCapabilities } from "../../core/capabilities/index.js";
import { getSupportedEffortsForTarget, isRegistryFixedVariantModel } from "../../core/thinking/effortResolver.js";
import crypto from "node:crypto";

export const modelRouter = Router();

/** Safety factor for advertising usable context window (1.25x buffer) */
export const CONTEXT_WINDOW_SAFETY_FACTOR = 1.25;

/**
 * Returns the advertised usable context window (raw window / safety factor)
 */
export function advertisedContextWindow(raw?: number | null): number | null {
  if (typeof raw !== "number" || raw <= 0) return null;
  return Math.floor(raw / CONTEXT_WINDOW_SAFETY_FACTOR);
}

// GET all model rules
modelRouter.get("/", (_req, res) => {
  const rules = ModelRepository.getAllRules();
  res.json(rules);
});

// GET available models catalog with connected accounts metadata
modelRouter.get("/available", (req, res) => {
  try {
    const connectedOnlyParam = req.query.connectedOnly;
    const connectedOnly = connectedOnlyParam === "true" || connectedOnlyParam === "1";

    const accounts = ProviderRepository.getAllAccounts();
    const dbProviders = ProviderRepository.getAllProviders();

    const activeCounts = new Map<string, number>();
    const providerTagsMap = new Map<string, Set<string>>();
    for (const acc of accounts) {
      if (acc.isActive) {
        activeCounts.set(acc.providerId, (activeCounts.get(acc.providerId) || 0) + 1);
        const tag = (acc.tag || acc.providerSpecificData?.tag)?.trim().toLowerCase();
        if (tag) {
          let set = providerTagsMap.get(acc.providerId);
          if (!set) {
            set = new Set();
            providerTagsMap.set(acc.providerId, set);
          }
          set.add(tag);
        }
      }
    }

    const dbProviderMap = new Map<string, (typeof dbProviders)[0]>(
      dbProviders.map((p) => [p.id, p])
    );

    const providerAccountIdsMap = new Map<string, string[]>();
    for (const acc of accounts) {
      if (acc.isActive) {
        let list = providerAccountIdsMap.get(acc.providerId);
        if (!list) {
          list = [];
          providerAccountIdsMap.set(acc.providerId, list);
        }
        list.push(acc.id);
      }
    }

    const getScannedAccountModelsForProvider = (pId: string, regItem?: any): string[] => {
      const candidates = new Set<string>([pId]);
      if (regItem?.alias) candidates.add(regItem.alias);
      if (Array.isArray(regItem?.aliases)) {
        for (const a of regItem.aliases) candidates.add(a);
      }
      const accIds: string[] = [];
      for (const id of candidates) {
        const ids = providerAccountIdsMap.get(id);
        if (ids) accIds.push(...ids);
      }
      return accIds.length > 0 ? AccountModelRepository.getModelsForAccounts(accIds) : [];
    };

    const hasDbConfiguredModels = (pId: string, regItem?: any): boolean => {
      const candidates = new Set<string>([pId]);
      if (regItem?.alias) candidates.add(regItem.alias);
      if (Array.isArray(regItem?.aliases)) {
        for (const a of regItem.aliases) candidates.add(a);
      }
      for (const id of candidates) {
        const db = dbProviderMap.get(id);
        if (db && Array.isArray(db.models) && db.models.length > 0) {
          return true;
        }
      }
      const scanned = getScannedAccountModelsForProvider(pId, regItem);
      return scanned.length > 0;
    };

    const getProviderAccountsCount = (pId: string): number => {
      let count = activeCounts.get(pId) || 0;
      const reg = PROVIDER_REGISTRY[pId] || getRegistryProvider(pId);
      if (reg) {
        if (reg.alias && reg.alias !== reg.id) {
          count += activeCounts.get(reg.alias) || 0;
        }
        if (reg.aliases) {
          for (const a of reg.aliases) {
            if (a !== reg.id && a !== reg.alias) {
              count += activeCounts.get(a) || 0;
            }
          }
        }
      }
      if (
        reg?.noAuth ||
        reg?.requiresApiKey === false ||
        reg?.authType === "none" ||
        reg?.isLocal
      ) {
        return Math.max(1, count);
      }
      return count;
    };

    const availableModels: Array<{
      id: string;
      value: string;
      name: string;
      providerId: string;
      providerName: string;
      hasConnectedAccount: boolean;
      accountsCount: number;
      caps: {
        vision: boolean;
        reasoning: boolean;
        audio: boolean;
      };
      supportedEfforts?: string[];
      contextLength: number;
      isCombo?: boolean;
      strategy?: string;
      models?: string[];
    }> = [];

    const seenValues = new Set<string>();

    // Include active combos
    const allCombos = ComboRepository.getAllCombos();
    const sortedCombos = [...allCombos].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    );
    for (const combo of sortedCombos) {
      if (!combo.isActive) continue;

      let comboHasConnected = false;
      let comboAccountsCount = 0;

      for (const m of combo.models) {
        let pId = "";
        const slash = m.indexOf("/");
        if (slash !== -1) {
          pId = m.slice(0, slash);
        } else {
          // Check static PROVIDER_REGISTRY presets
          for (const prov of Object.values(PROVIDER_REGISTRY)) {
            if (prov?.models?.some((pm) => pm.id === m)) {
              pId = prov.id;
              break;
            }
          }
          // Check configured dbProviders if not in static registry
          if (!pId) {
            for (const dbP of dbProviders) {
              if (Array.isArray(dbP.models)) {
                const hasModel = dbP.models.some((dm) => {
                  const id = typeof dm === "string" ? dm : (dm as any)?.id;
                  return id === m || id === `${dbP.id}/${m}`;
                });
                if (hasModel) {
                  pId = dbP.id;
                  break;
                }
              }
            }
          }
        }

        // Check if model specifies a tag e.g. antigravity[ultra]/...
        const tagMatch = pId.match(/^([^[\]]+)\[([^[\]]+)\]$/);
        const cleanPId = tagMatch ? tagMatch[1] : pId;
        const requiredTag = tagMatch ? tagMatch[2].toLowerCase() : undefined;

        if (cleanPId) {
          if (requiredTag) {
            const matchingCount = accounts.filter(
              (acc) =>
                acc.isActive &&
                acc.providerId === cleanPId &&
                (acc.tag || acc.providerSpecificData?.tag)?.trim().toLowerCase() === requiredTag
            ).length;
            if (matchingCount > 0) {
              comboHasConnected = true;
              comboAccountsCount += matchingCount;
            }
          } else {
            const count = getProviderAccountsCount(cleanPId);
            if (count > 0) {
              comboHasConnected = true;
              comboAccountsCount += count;
            }
          }
        }
      }

      if (connectedOnly && !comboHasConnected) {
        continue;
      }

      const val = combo.name.startsWith("combo/") ? combo.name : `combo/${combo.name}`;
      if (seenValues.has(val)) continue;
      seenValues.add(val);

      const comboCaps = aggregateComboCapabilities(combo.models);
      const vision = Boolean(comboCaps?.vision);
      const reasoning = Boolean(comboCaps?.reasoning);
      const audio = Boolean(comboCaps?.audioInput || comboCaps?.audioOutput);
      const contextLength = comboCaps?.contextWindow || 0;

      availableModels.push({
        id: combo.id,
        value: val,
        name: combo.name,
        providerId: "combo",
        providerName: "Combos",
        hasConnectedAccount: comboHasConnected,
        accountsCount: comboAccountsCount,
        caps: {
          vision,
          reasoning,
          audio,
        },
        contextLength,
        isCombo: true,
        strategy: combo.strategy,
        models: combo.models,
      });
    }

    // 1. Prioritize models configured in SQLite (dbProviders) and account scanned models
    const dbProviderIdSet = new Set(dbProviders.map((p) => p.id));
    const allProvidersToProcess = [...dbProviders];
    for (const [pId, accIds] of providerAccountIdsMap.entries()) {
      if (!dbProviderIdSet.has(pId)) {
        const reg = PROVIDER_REGISTRY[pId] || getRegistryProvider(pId);
        const scanned = AccountModelRepository.getModelsForAccounts(accIds);
        if (scanned.length > 0) {
          allProvidersToProcess.push({
            id: pId,
            name: reg?.name || pId,
            baseUrl: reg?.baseUrl || "",
            format: (reg?.format || "openai") as any,
            isActive: true,
            priority: 10,
            models: scanned,
            customHeaders: {},
            thinkingMode: "auto",
            strategy: null,
            stickyLimit: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
          dbProviderIdSet.add(pId);
        }
      }
    }

    const sortedDbProviders = allProvidersToProcess.sort((a, b) =>
      (a.name || a.id).localeCompare(b.name || b.id, undefined, { sensitivity: "base" })
    );
    for (const p of sortedDbProviders) {
      const reg = PROVIDER_REGISTRY[p.id] || getRegistryProvider(p.id);
      let pModelsRaw = Array.isArray(p.models) ? [...p.models] : [];

      // Merge scanned models from active accounts if any
      const scannedModels = getScannedAccountModelsForProvider(p.id, reg);
      if (scannedModels.length > 0) {
        const existingSet = new Set(
          pModelsRaw.map((m) => (typeof m === "string" ? m : (m as any).id))
        );
        for (const sm of scannedModels) {
          if (!existingSet.has(sm)) {
            pModelsRaw.push(sm);
            existingSet.add(sm);
          }
        }
      }

      if (pModelsRaw.length === 0) continue;

      const pModels = [...pModelsRaw].sort((a, b) => {
        const aName = typeof a === "string" ? a : ((a as any).name || (a as any).id);
        const bName = typeof b === "string" ? b : ((b as any).name || (b as any).id);
        return aName.localeCompare(bName, undefined, { sensitivity: "base" });
      });

      const accountsCount = getProviderAccountsCount(p.id);
      const hasConnectedAccount = accountsCount > 0;
      if (connectedOnly && !hasConnectedAccount) continue;

      for (const m of pModels) {
        const modelId = typeof m === "string" ? m : (m as any).id;
        const modelName = typeof m === "string" ? m : ((m as any).name || (m as any).id);
        const val = modelId.startsWith(`${p.id}/`) ? modelId : `${p.id}/${modelId}`;
        if (seenValues.has(val)) continue;
        seenValues.add(val);

        const modelCaps = getCapabilitiesForModel(p.id, modelId);
        const supportedEfforts =
          modelCaps.reasoning && !isRegistryFixedVariantModel(modelId, reg)
            ? getSupportedEffortsForTarget(p.id, modelId, modelCaps, reg)
            : undefined;
        availableModels.push({
          id: modelId,
          value: val,
          name: modelName,
          providerId: p.id,
          providerName: p.name || p.id,
          hasConnectedAccount,
          accountsCount,
          caps: {
            vision: Boolean(modelCaps.vision),
            reasoning: Boolean(modelCaps.reasoning),
            audio: Boolean(modelCaps.audioInput || modelCaps.audioOutput),
          },
          ...(supportedEfforts && supportedEfforts.length > 0 ? { supportedEfforts } : {}),
          contextLength: modelCaps.contextWindow || 0,
        });

        // If provider has tagged accounts, expose tagged variants e.g. claude[pro]/claude-3-7-sonnet
        const tags = providerTagsMap.get(p.id);
        if (tags && tags.size > 0) {
          for (const t of tags) {
            const taggedVal = `${p.id}[${t}]/${modelId}`;
            if (!seenValues.has(taggedVal)) {
              seenValues.add(taggedVal);
              availableModels.push({
                id: modelId,
                value: taggedVal,
                name: `${modelName} [${t}]`,
                providerId: p.id,
                providerName: `${p.name || p.id} [${t}]`,
                hasConnectedAccount: true,
                accountsCount: 1,
                caps: {
                  vision: Boolean(modelCaps.vision),
                  reasoning: Boolean(modelCaps.reasoning),
                  audio: Boolean(modelCaps.audioInput || modelCaps.audioOutput),
                },
                ...(supportedEfforts && supportedEfforts.length > 0 ? { supportedEfforts } : {}),
                contextLength: modelCaps.contextWindow || 0,
              });
            }
          }
        }
      }
    }

    // 2. Fall back to static PROVIDER_REGISTRY presets if provider has no DB models
    const sortedStaticProviders = Object.values(PROVIDER_REGISTRY).sort((a, b) =>
      (a.name || a.id).localeCompare(b.name || b.id, undefined, { sensitivity: "base" })
    );
    for (const provider of sortedStaticProviders) {
      if (!provider || !provider.models) continue;
      if (hasDbConfiguredModels(provider.id, provider)) {
        continue;
      }

      const accountsCount = getProviderAccountsCount(provider.id);
      const hasConnectedAccount = accountsCount > 0;

      if (connectedOnly && !hasConnectedAccount) {
        continue;
      }

      const sortedModels = [...provider.models].sort((a, b) =>
        (a.name || a.id).localeCompare(b.name || b.id, undefined, { sensitivity: "base" })
      );
      for (const model of sortedModels) {
        const val = model.id.startsWith(`${provider.id}/`) ? model.id : `${provider.id}/${model.id}`;
        if (seenValues.has(val)) continue;
        seenValues.add(val);

        const modelAny = model as any;
        const modelCaps = getCapabilitiesForModel(provider.id, model.id);
        const hasCap = (capName: string): boolean => {
          if (!model.capabilities) return false;
          if (Array.isArray(model.capabilities)) return model.capabilities.includes(capName);
          return Boolean((model.capabilities as any)[capName]);
        };
        const vision = Boolean(
          modelAny.vision !== undefined
            ? modelAny.vision
            : (hasCap("vision") || modelCaps.vision)
        );
        const reasoning = Boolean(
          modelAny.reasoning !== undefined
            ? modelAny.reasoning
            : (hasCap("reasoning") || modelCaps.reasoning)
        );
        const audio = Boolean(
          modelAny.audio !== undefined
            ? modelAny.audio
            : (hasCap("audio") || modelCaps.audioInput || modelCaps.audioOutput)
        );
        const supportedEfforts =
          reasoning && !isRegistryFixedVariantModel(model.id, provider)
            ? getSupportedEffortsForTarget(provider.id, model.id, modelCaps, provider)
            : undefined;

        availableModels.push({
          id: model.id,
          value: val,
          name: model.name || model.id,
          providerId: provider.id,
          providerName: provider.name,
          hasConnectedAccount,
          accountsCount,
          caps: {
            vision,
            reasoning,
            audio,
          },
          ...(supportedEfforts && supportedEfforts.length > 0 ? { supportedEfforts } : {}),
          contextLength: model.contextLength || 0,
        });

        // If provider has tagged accounts, expose tagged variants e.g. claude[pro]/claude-3-7-sonnet
        const tags = providerTagsMap.get(provider.id);
        if (tags && tags.size > 0) {
          for (const t of tags) {
            const taggedVal = `${provider.id}[${t}]/${model.id}`;
            if (!seenValues.has(taggedVal)) {
              seenValues.add(taggedVal);
              availableModels.push({
                id: model.id,
                value: taggedVal,
                name: `${model.name || model.id} [${t}]`,
                providerId: provider.id,
                providerName: `${provider.name} [${t}]`,
                hasConnectedAccount: true,
                accountsCount: 1,
                caps: {
                  vision,
                  reasoning,
                  audio,
                },
                ...(supportedEfforts && supportedEfforts.length > 0 ? { supportedEfforts } : {}),
                contextLength: model.contextLength || 0,
              });
            }
          }
        }
      }
    }

    res.json(availableModels);
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to load available models" });
  }
});

// POST save rule
modelRouter.post("/rules", (req, res) => {
  try {
    const body = req.body || {};
    if (!body.alias || !body.targetModel || !body.targetProviderId) {
      res.status(400).json({ error: "Alias, targetModel, and targetProviderId are required." });
      return;
    }

    if (body.targetProviderId && body.targetProviderId !== "combo") {
      ProviderRepository.ensureProviderExists(body.targetProviderId);
    }

    const id = body.id || `rule_${crypto.randomUUID().slice(0, 8)}`;
    const rule = {
      id,
      alias: body.alias,
      targetModel: body.targetModel,
      targetProviderId: body.targetProviderId,
      fallbackRules: Array.isArray(body.fallbackRules) ? body.fallbackRules : [],
      isDefault: Boolean(body.isDefault),
    };

    const saved = ModelRepository.saveRule(rule);
    res.json(saved || rule);
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to save model rule" });
  }
});

// DELETE rule
modelRouter.delete("/rules/:id", (req, res) => {
  ModelRepository.deleteRule(req.params.id);
  res.json({ success: true });
});

// GET /v1/models (OpenAI-compatible list)
export function handleOpenAiModelsList(_req: any, res: any) {
  try {
    const list: Array<{
      id: string;
      object: "model";
      created: number;
      owned_by: string;
    }> = [];

    const exposureMode = SettingsRepository.getModelExposureMode();

    const accounts = ProviderRepository.getAllAccounts();
    const dbProviders = ProviderRepository.getAllProviders();
    const dbProviderMap = new Map<string, (typeof dbProviders)[0]>(
      dbProviders.map((p) => [p.id, p])
    );

    const allCombos = ComboRepository.getAllCombos();
    for (const c of allCombos) {
      if (!c.isActive) continue;

      if (exposureMode === "connected") {
        let comboHasConnected = false;
        for (const cand of c.models) {
          const slash = cand.indexOf("/");
          let pId = slash !== -1 ? cand.slice(0, slash) : cand;
          const tagMatch = pId.match(/^([^[\]]+)\[([^[\]]+)\]$/);
          const cleanPId = tagMatch ? tagMatch[1] : pId;
          const requiredTag = tagMatch ? tagMatch[2].toLowerCase() : undefined;
          const reg = PROVIDER_REGISTRY[cleanPId] || getRegistryProvider(cleanPId);
          const dbProv = dbProviderMap.get(cleanPId);
          const isNoAuth = Boolean(
            reg?.noAuth ||
              reg?.requiresApiKey === false ||
              reg?.authType === "none" ||
              reg?.isLocal ||
              dbProv?.noAuth ||
              (dbProv as any)?.requiresApiKey === false ||
              (dbProv as any)?.authType === "none" ||
              (dbProv as any)?.isLocal
          );
          if (isNoAuth) {
            comboHasConnected = true;
            break;
          }
          const candidates = new Set<string>([cleanPId]);
          if (reg?.alias) candidates.add(reg.alias);
          if (Array.isArray(reg?.aliases)) {
            for (const a of reg.aliases) candidates.add(a);
          }
          let accs: any[] = [];
          for (const cid of candidates) {
            accs.push(...ProviderRepository.getAccountsByProvider(cid).filter((a) => a.isActive));
          }
          if (requiredTag) {
            accs = accs.filter(
              (a) => (a.tag || a.providerSpecificData?.tag)?.trim().toLowerCase() === requiredTag
            );
          }
          if (accs.length > 0) {
            comboHasConnected = true;
            break;
          }
        }
        if (!comboHasConnected) continue;
      }

      list.push({
        id: c.name,
        object: "model",
        created: Math.floor(c.createdAt / 1000) || Math.floor(Date.now() / 1000),
        owned_by: "combo",
      });
    }

    // Always include enabled mapped models that have a valid target configured (excluding wildcard patterns)
    const globalMappings = ToolMappingRepository.getGlobalMappings().filter((m) => {
      if (m.isEnabled === false || m.sourceModel.includes("*")) return false;
      const hasDefaultTarget = Boolean(m.targetModel && m.targetModel.trim().length > 0);
      const hasEffortTargets = Boolean(
        m.effortTargets && Object.values(m.effortTargets).some((v) => v && v.trim().length > 0)
      );
      return hasDefaultTarget || hasEffortTargets;
    });
    const seen = new Set<string>(list.map((m) => m.id));
    for (const m of globalMappings) {
      if (!seen.has(m.sourceModel)) {
        seen.add(m.sourceModel);
        list.push({
          id: m.sourceModel,
          object: "model",
          created: Math.floor(Date.now() / 1000),
          owned_by: "mapped",
        });
      }
    }

    // If exposureMode is "mapped_only", return strictly mapped models and active combos
    if (exposureMode === "mapped_only") {
      return res.json({
        object: "list",
        data: list,
      });
    }

    const providerAccountIdsMap = new Map<string, string[]>();
    for (const acc of accounts) {
      if (acc.isActive) {
        let list = providerAccountIdsMap.get(acc.providerId);
        if (!list) {
          list = [];
          providerAccountIdsMap.set(acc.providerId, list);
        }
        list.push(acc.id);
      }
    }

    const getScannedAccountModelsForProvider = (pId: string, regItem?: any): string[] => {
      const candidates = new Set<string>([pId]);
      if (regItem?.alias) candidates.add(regItem.alias);
      if (Array.isArray(regItem?.aliases)) {
        for (const a of regItem.aliases) candidates.add(a);
      }
      const accIds: string[] = [];
      for (const id of candidates) {
        const ids = providerAccountIdsMap.get(id);
        if (ids) accIds.push(...ids);
      }
      return accIds.length > 0 ? AccountModelRepository.getModelsForAccounts(accIds) : [];
    };

    const hasDbConfiguredModels = (pId: string, regItem?: any): boolean => {
      const candidates = new Set<string>([pId]);
      if (regItem?.alias) candidates.add(regItem.alias);
      if (Array.isArray(regItem?.aliases)) {
        for (const a of regItem.aliases) candidates.add(a);
      }
      for (const id of candidates) {
        const db = dbProviderMap.get(id);
        if (db && Array.isArray(db.models) && db.models.length > 0) {
          return true;
        }
      }
      const scanned = getScannedAccountModelsForProvider(pId, regItem);
      return scanned.length > 0;
    };

    // 1. Prioritize models configured in SQLite (dbProviders) and account scanned models
    const dbProviderIdSet = new Set(dbProviders.map((p) => p.id));
    const allProvidersToProcess = [...dbProviders];
    for (const [pId, accIds] of providerAccountIdsMap.entries()) {
      if (!dbProviderIdSet.has(pId)) {
        const reg = PROVIDER_REGISTRY[pId] || getRegistryProvider(pId);
        const scanned = AccountModelRepository.getModelsForAccounts(accIds);
        if (scanned.length > 0) {
          allProvidersToProcess.push({
            id: pId,
            name: reg?.name || pId,
            baseUrl: reg?.baseUrl || "",
            format: (reg?.format || "openai") as any,
            isActive: true,
            priority: 10,
            models: scanned,
            customHeaders: {},
            thinkingMode: "auto",
            strategy: null,
            stickyLimit: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
          dbProviderIdSet.add(pId);
        }
      }
    }

    for (const p of allProvidersToProcess) {
      const reg = PROVIDER_REGISTRY[p.id] || getRegistryProvider(p.id);

      // If exposureMode is "connected", only include providers that have at least one active account or are noAuth
      if (exposureMode === "connected") {
        const isNoAuth = Boolean(
          reg?.noAuth ||
            reg?.requiresApiKey === false ||
            reg?.authType === "none" ||
            reg?.isLocal ||
            p?.noAuth ||
            (p as any)?.requiresApiKey === false ||
            (p as any)?.authType === "none" ||
            (p as any)?.isLocal
        );
        const candidates = new Set<string>([p.id]);
        if (reg?.alias) candidates.add(reg.alias);
        if (Array.isArray(reg?.aliases)) {
          for (const a of reg.aliases) candidates.add(a);
        }
        let accCount = 0;
        for (const cid of candidates) {
          accCount += (providerAccountIdsMap.get(cid) || []).length;
        }
        if (accCount === 0 && !isNoAuth) continue;
      }

      let pModels = Array.isArray(p.models) ? [...p.models] : [];
      const scannedModels = getScannedAccountModelsForProvider(p.id, reg);
      if (scannedModels.length > 0) {
        const existingSet = new Set(
          pModels.map((m) => (typeof m === "string" ? m : (m as any).id))
        );
        for (const sm of scannedModels) {
          if (!existingSet.has(sm)) {
            pModels.push(sm);
            existingSet.add(sm);
          }
        }
      }

      for (const m of pModels) {
        const mId = typeof m === "string" ? m : (m as any).id;
        const id = mId.startsWith(`${p.id}/`) ? mId : `${p.id}/${mId}`;
        if (!seen.has(id)) {
          seen.add(id);
          list.push({
            id,
            object: "model",
            created: Math.floor(p.updatedAt / 1000) || Math.floor(Date.now() / 1000),
            owned_by: p.id,
          });
        }
      }
    }

    // 2. Fall back to static PROVIDER_REGISTRY presets if provider has no DB models (only in "all" mode)
    if (exposureMode === "all") {
      for (const p of Object.values(PROVIDER_REGISTRY)) {
        if (!p || !p.models) continue;
        if (hasDbConfiguredModels(p.id, p)) {
          continue;
        }
        for (const m of p.models) {
          const id = m.id.startsWith(`${p.id}/`) ? m.id : `${p.id}/${m.id}`;
          if (!seen.has(id)) {
            seen.add(id);
            list.push({
              id,
              object: "model",
              created: Math.floor(Date.now() / 1000),
              owned_by: p.id,
            });
          }
        }
      }
    }

    res.json({
      object: "list",
      data: list,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Failed to list models" });
  }
}

