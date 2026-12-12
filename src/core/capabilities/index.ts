/**
 * Model Capabilities Catalog
 * 
 * Maps models to their input/output modalities and runtime features.
 * Order of resolution (first match wins):
 *   1. Provider Metadata Registry (src/providers/metadataRegistry.ts - Primary SSOT)
 *   2. PROVIDER_CAPABILITIES[provider][model] (provider-specific override)
 *   3. MODEL_CAPABILITIES[model]              (canonical exact id fallback)
 *   4. PATTERN_CAPABILITIES                    (glob pattern match)
 *   5. DEFAULT_CAPABILITIES                    (safe floor)
 */

import type { ModelCapabilities } from "./types.js";
import {
  DEFAULT_CAPABILITIES,
  PROVIDER_CAPABILITIES,
  MODEL_CAPABILITIES,
} from "./constants.js";
import {
  looksLikeVisionModel,
  matchPattern,
  PATTERN_CAPABILITIES,
} from "./patterns.js";
import {
  getRegistryProvider,
  getAllRegistryProviders,
} from "../../providers/core/metadataRegistry.js";
import { normalizeModelCompareKey } from "../../shared/utils/modelUtils.js";

export * from "./types.js";
export * from "./constants.js";
export * from "./patterns.js";
export * from "./modelDictionary.js";

function normalizeModelCapabilities(
  caps?: Partial<ModelCapabilities> | string[] | null
): Partial<ModelCapabilities> | undefined {
  if (!caps) return undefined;
  if (Array.isArray(caps)) {
    const res: Partial<ModelCapabilities> = {};
    for (const c of caps) {
      if (typeof c === "string") {
        (res as Record<string, any>)[c] = true;
      }
    }
    return res;
  }
  return caps;
}

const CAPABILITIES_CACHE = new Map<string, ModelCapabilities>();

/**
 * Clear cached model capabilities (e.g. for testing or registry reloads).
 */
export function clearCapabilitiesCache(): void {
  CAPABILITIES_CACHE.clear();
}

/**
 * Resolve capabilities for a given provider/model.
 */
export function getCapabilitiesForModel(provider?: string | null, model?: string): ModelCapabilities {
  if (!model) return { ...DEFAULT_CAPABILITIES };

  const cacheKey = `${provider || ""}|${model}`;
  const cached = CAPABILITIES_CACHE.get(cacheKey);
  if (cached) return cached;

  const resolved = resolveCapabilitiesForModelInternal(provider, model);
  CAPABILITIES_CACHE.set(cacheKey, resolved);
  return resolved;
}

function resolveFallbackCapabilities(
  cleanProvider: string | null,
  cleanEffortModel: string,
  baseModel: string
): ModelCapabilities {
  // 2. Provider-specific runtime override
  if (cleanProvider && PROVIDER_CAPABILITIES[cleanProvider]) {
    const pCaps = PROVIDER_CAPABILITIES[cleanProvider];
    if (pCaps[cleanEffortModel]) return { ...DEFAULT_CAPABILITIES, ...pCaps[cleanEffortModel] };
    if (pCaps[baseModel]) return { ...DEFAULT_CAPABILITIES, ...pCaps[baseModel] };
  }

  // 3. Canonical exact model match fallback
  if (MODEL_CAPABILITIES[baseModel]) {
    return { ...DEFAULT_CAPABILITIES, ...MODEL_CAPABILITIES[baseModel] };
  }
  if (MODEL_CAPABILITIES[cleanEffortModel]) {
    return { ...DEFAULT_CAPABILITIES, ...MODEL_CAPABILITIES[cleanEffortModel] };
  }

  // 4. Glob Pattern match
  for (const { pattern, caps } of PATTERN_CAPABILITIES) {
    if (matchPattern(pattern, baseModel) || matchPattern(pattern, cleanEffortModel)) {
      return { ...DEFAULT_CAPABILITIES, ...caps };
    }
  }

  // 5. Fallback floor
  return { ...DEFAULT_CAPABILITIES };
}

function resolveCapabilitiesForModelInternal(provider: string | null | undefined, model: string): ModelCapabilities {
  const cleanEffortModel = model.replace(/\([a-z][a-z0-9_-]*\)$/i, "").trim() || model;
  const baseModel = cleanEffortModel.includes("/") ? cleanEffortModel.split("/").pop()! : cleanEffortModel;
  const inferredProvider = (!provider && cleanEffortModel.includes("/")) ? cleanEffortModel.split("/")[0] : provider;
  const cleanProvider = inferredProvider ? inferredProvider.replace(/\[.*?\]$/, "") : null;

  const mergeStep1WithFallback = (
    rawCaps: Partial<ModelCapabilities> | string[],
    normalized: Partial<ModelCapabilities>,
    step1SupportedEfforts?: string[]
  ): ModelCapabilities => {
    const needsFallback =
      Array.isArray(rawCaps) ||
      normalized.thinkingFormat === undefined ||
      normalized.supportedEfforts === undefined ||
      normalized.contextWindow === undefined ||
      normalized.maxOutput === undefined;

    const base = needsFallback
      ? resolveFallbackCapabilities(cleanProvider, cleanEffortModel, baseModel)
      : DEFAULT_CAPABILITIES;

    const res: ModelCapabilities = { ...base, ...normalized };
    if (normalized.reasoning === false) {
      res.thinkingFormat = normalized.thinkingFormat ?? null;
      res.supportedEfforts = normalized.supportedEfforts;
    }
    if (step1SupportedEfforts && !normalized.supportedEfforts) {
      res.supportedEfforts = step1SupportedEfforts;
      if (normalized.reasoning === undefined && res.thinkingFormat === null && !res.reasoning) {
        res.reasoning = true;
      }
    }
    if (!res.vision && looksLikeVisionModel(cleanEffortModel)) res.vision = true;
    return res;
  };

  // 1. Primary Source of Truth: Provider Metadata Registry
  const targetKey = normalizeModelCompareKey(baseModel);
  let registrySupportedEfforts: string[] | undefined;
  if (cleanProvider) {
    const regProvider = getRegistryProvider(cleanProvider);
    if (regProvider?.models) {
      const match = regProvider.models.find(
        (m) =>
          m.id === cleanEffortModel ||
          m.id === baseModel ||
          (m.upstreamModelId && (m.upstreamModelId === cleanEffortModel || m.upstreamModelId === baseModel)) ||
          normalizeModelCompareKey(m.id) === targetKey ||
          (m.upstreamModelId && normalizeModelCompareKey(m.upstreamModelId) === targetKey)
      );
      if (Array.isArray(match?.supportedEfforts) && match.supportedEfforts.length > 0) {
        registrySupportedEfforts = match.supportedEfforts;
      }
      if (match?.capabilities) {
        const normalized = normalizeModelCapabilities(match.capabilities);
        if (normalized) {
          return mergeStep1WithFallback(match.capabilities, normalized, registrySupportedEfforts);
        }
      }
    }
  } else {
    // If no provider specified, search across all providers in metadata registry
    for (const regProvider of getAllRegistryProviders()) {
      if (!regProvider.models) continue;
      const match = regProvider.models.find(
        (m) =>
          m.id === cleanEffortModel ||
          m.id === baseModel ||
          (m.upstreamModelId && (m.upstreamModelId === cleanEffortModel || m.upstreamModelId === baseModel)) ||
          normalizeModelCompareKey(m.id) === targetKey ||
          (m.upstreamModelId && normalizeModelCompareKey(m.upstreamModelId) === targetKey)
      );
      if (match?.capabilities) {
        const normalized = normalizeModelCapabilities(match.capabilities);
        if (normalized) {
          const matchEfforts =
            Array.isArray(match.supportedEfforts) && match.supportedEfforts.length > 0
              ? match.supportedEfforts
              : undefined;
          return mergeStep1WithFallback(match.capabilities, normalized, matchEfforts);
        }
      }
    }
  }

  const fallback = resolveFallbackCapabilities(cleanProvider, cleanEffortModel, baseModel);
  if (registrySupportedEfforts) {
    if (!fallback.reasoning && fallback === undefined) {
      // unreachable, keep parity with previous behavior
    }
    if (fallback.thinkingFormat === null && !fallback.reasoning) {
      fallback.reasoning = true;
    }
    fallback.supportedEfforts = registrySupportedEfforts;
  }
  if (!fallback.vision && looksLikeVisionModel(cleanEffortModel)) fallback.vision = true;
  return fallback;
}

/**
 * Aggregate capabilities across a combo list of model strings.
 * Union: vision, pdf, audioInput, videoInput, imageOutput, audioOutput, search.
 * Intersection: tools.
 * Primary (first model): reasoning, thinking fields.
 * Conservative: contextWindow = min, maxOutput = max.
 */
export function aggregateComboCapabilities(
  comboModels: string[],
  comboLookup?: Record<string, string[]> | null,
  _depth = 0
): ModelCapabilities | null {
  if (!comboModels || comboModels.length === 0 || _depth > 6) return null;

  const allCaps: ModelCapabilities[] = comboModels.map((fullId) => {
    // Nested combo support: if bare name without slash is in comboLookup, recurse
    if (!fullId.includes("/") && comboLookup?.[fullId]) {
      const nested = aggregateComboCapabilities(comboLookup[fullId], comboLookup, _depth + 1);
      if (nested) return nested;
    }

    const slash = fullId.indexOf("/");
    const provider = slash === -1 ? null : fullId.slice(0, slash);
    const model = slash === -1 ? fullId : fullId.slice(slash + 1);
    return getCapabilitiesForModel(provider, model);
  });

  const first = allCaps[0];

  return {
    vision: allCaps.some((c) => c.vision),
    pdf: allCaps.some((c) => c.pdf),
    audioInput: allCaps.some((c) => c.audioInput),
    videoInput: allCaps.some((c) => c.videoInput),
    imageOutput: allCaps.some((c) => c.imageOutput),
    audioOutput: allCaps.some((c) => c.audioOutput),
    search: allCaps.some((c) => c.search),
    tools: allCaps.every((c) => c.tools),
    reasoning: first.reasoning,
    thinkingFormat: first.thinkingFormat,
    thinkingCanDisable: first.thinkingCanDisable,
    thinkingRange: first.thinkingRange,
    thinkingEffortSupported: first.thinkingEffortSupported,
    contextWindow: Math.min(...allCaps.map((c) => c.contextWindow)),
    maxOutput: Math.max(...allCaps.map((c) => c.maxOutput)),
  };
}
