import { OpenAiCompatibleProvider } from "../../core/base/openAiProvider.js";
import type { ProviderRequestContext } from "../../core/types.js";
import { metadata } from "./metadata.js";

const NVIDIA_STRIP_FIELDS = [
  "client_metadata",
  "prompt_cache_key",
  "service_tier",
  "anthropic_beta",
  "thinking_budget",
  "user_id",
  "custom_field",
];

const SCHEMA_VALUE_KEYS = new Set([
  "additionalProperties",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "items",
  "contains",
  "propertyNames",
  "if",
  "then",
  "else",
  "not",
]);
const SCHEMA_LIST_KEYS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);
const NIM_UNSAFE_PARAM_NAMES = new Set(["type"]);
const NIM_PARAM_ALIAS_PREFIX = "_mpg_arg_";

function sanitizeNimSchemaNode(value: unknown): { keep: boolean; value: unknown } {
  if (typeof value === "boolean") {
    return { keep: false, value: undefined };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const res = sanitizeNimSchemaNode(item);
      if (res.keep) out.push(res.value);
    }
    return { keep: true, value: out };
  }
  if (!value || typeof value !== "object") {
    return { keep: true, value };
  }

  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (SCHEMA_VALUE_KEYS.has(k)) {
      const res = sanitizeNimSchemaNode(v);
      if (res.keep) out[k] = res.value;
    } else if (SCHEMA_LIST_KEYS.has(k) && Array.isArray(v)) {
      const items: unknown[] = [];
      for (const item of v) {
        const res = sanitizeNimSchemaNode(item);
        if (res.keep) items.push(res.value);
      }
      if (items.length > 0) out[k] = items;
    } else if (SCHEMA_MAP_KEYS.has(k) && v && typeof v === "object" && !Array.isArray(v)) {
      const mapOut: Record<string, unknown> = {};
      for (const [mk, mv] of Object.entries(v as Record<string, unknown>)) {
        const res = sanitizeNimSchemaNode(mv);
        if (res.keep) mapOut[mk] = res.value;
      }
      out[k] = mapOut;
    } else {
      out[k] = v;
    }
  }
  if (
    Array.isArray(out.required) &&
    !Array.isArray(out.allOf) &&
    out.properties &&
    typeof out.properties === "object" &&
    !Array.isArray(out.properties)
  ) {
    const propKeys = new Set(Object.keys(out.properties as Record<string, unknown>));
    const filteredReq = out.required.filter((r) => typeof r === "string" && propKeys.has(r));
    if (filteredReq.length > 0) out.required = filteredReq;
    else delete out.required;
  }
  return { keep: true, value: out };
}

function aliasNimToolParameters(
  params: Record<string, unknown>
): { parameters: Record<string, unknown>; aliases: Record<string, string> } {
  const props = params.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) {
    return { parameters: params, aliases: {} };
  }
  const propObj = props as Record<string, unknown>;
  const existingKeys = new Set(Object.keys(propObj));
  const aliases: Record<string, string> = {};
  const reverseMap: Record<string, string> = {};

  for (const propName of Object.keys(propObj)) {
    if (!NIM_UNSAFE_PARAM_NAMES.has(propName)) continue;
    let alias = `${NIM_PARAM_ALIAS_PREFIX}${propName}`;
    let suffix = 1;
    while (existingKeys.has(alias)) {
      alias = `${NIM_PARAM_ALIAS_PREFIX}${propName}_${suffix++}`;
    }
    existingKeys.add(alias);
    aliases[alias] = propName;
    reverseMap[propName] = alias;
  }

  if (Object.keys(aliases).length === 0) {
    return { parameters: params, aliases: {} };
  }

  const nextProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(propObj)) {
    nextProps[reverseMap[k] || k] = v;
  }
  const nextParams: Record<string, unknown> = { ...params, properties: nextProps };
  if (Array.isArray(params.required)) {
    nextParams.required = params.required.map((r) =>
      typeof r === "string" && reverseMap[r] ? reverseMap[r] : r
    );
  }
  return { parameters: nextParams, aliases };
}

export function restoreNimArgumentAliasesInJson(
  argsJson: string,
  aliases: Record<string, string>
): string {
  if (!argsJson || !aliases || Object.keys(aliases).length === 0) return argsJson;
  try {
    const parsed = JSON.parse(argsJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return argsJson;
    let changed = false;
    const restored: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const original = aliases[k];
      if (original && !(original in (parsed as Record<string, unknown>))) {
        restored[original] = v;
        changed = true;
      } else {
        restored[k] = v;
      }
    }
    return changed ? JSON.stringify(restored) : argsJson;
  } catch {
    return argsJson;
  }
}

export class NvidiaProvider extends OpenAiCompatibleProvider {
  public override readonly id = metadata.id;
  public override readonly name = metadata.name;
  public override readonly defaultFormat = metadata.format || "openai";
  private readonly contextToolAliases = new WeakMap<
    ProviderRequestContext,
    Map<string, Record<string, string>>
  >();

  public override transformRequestBody(context: ProviderRequestContext): any {
    const body = super.transformRequestBody(context);
    if (body && typeof body === "object") {
      for (const field of NVIDIA_STRIP_FIELDS) {
        delete body[field];
      }
      if (Array.isArray(body.messages)) {
        for (const msg of body.messages) {
          if (!msg || msg.role !== "assistant") continue;
          if (msg.reasoning !== undefined) {
            const existing = msg.reasoning_content;
            if (
              existing === undefined ||
              existing === null ||
              (typeof existing === "string" && !existing.trim())
            ) {
              msg.reasoning_content = msg.reasoning;
            }
            delete msg.reasoning;
          }
        }
      }
      if (Array.isArray(body.tools)) {
        const aliasMap = new Map<string, Record<string, string>>();
        body.tools = body.tools.map((tool: any) => {
          if (!tool || typeof tool !== "object" || !tool.function || typeof tool.function !== "object") {
            return tool;
          }
          const fn = { ...tool.function };
          if (fn.parameters && typeof fn.parameters === "object") {
            const sanitized = sanitizeNimSchemaNode(fn.parameters);
            if (sanitized.keep && sanitized.value && typeof sanitized.value === "object") {
              const aliased = aliasNimToolParameters(sanitized.value as Record<string, unknown>);
              fn.parameters = aliased.parameters;
              if (
                Object.keys(aliased.aliases).length > 0 &&
                typeof fn.name === "string" &&
                fn.name
              ) {
                aliasMap.set(fn.name, aliased.aliases);
              }
            }
          }
          return { ...tool, function: fn };
        });
        if (aliasMap.size > 0) {
          this.contextToolAliases.set(context, aliasMap);
        }
      }
    }
    return body;
  }

  public transformResponseBody(responseBody: any, context: ProviderRequestContext): any {
    const aliasMap = this.contextToolAliases.get(context);
    if (!aliasMap || aliasMap.size === 0 || !responseBody || typeof responseBody !== "object") {
      return responseBody;
    }
    if (Array.isArray(responseBody.choices)) {
      for (const choice of responseBody.choices) {
        const toolCalls = choice?.message?.tool_calls;
        if (!Array.isArray(toolCalls)) continue;
        for (const tc of toolCalls) {
          const toolName = tc?.function?.name;
          const aliases = toolName ? aliasMap.get(toolName) : undefined;
          if (aliases && typeof tc?.function?.arguments === "string") {
            tc.function.arguments = restoreNimArgumentAliasesInJson(tc.function.arguments, aliases);
          }
        }
      }
    }
    return responseBody;
  }

  public transformResponseChunk(chunk: any, context: ProviderRequestContext): any {
    const aliasMap = this.contextToolAliases.get(context);
    if (!aliasMap || aliasMap.size === 0 || !chunk || typeof chunk !== "object") {
      return chunk;
    }
    const toolCalls = chunk?.choices?.[0]?.delta?.tool_calls;
    if (Array.isArray(toolCalls)) {
      for (const tc of toolCalls) {
        const toolName = tc?.function?.name;
        if (toolName && typeof tc?.function?.arguments === "string") {
          const aliases = aliasMap.get(toolName);
          if (aliases) {
            tc.function.arguments = restoreNimArgumentAliasesInJson(tc.function.arguments, aliases);
          }
        }
        // Fallback for split delta keys if provider emits raw alias key in chunk
        if (typeof tc?.function?.arguments === "string" && tc.function.arguments.includes(NIM_PARAM_ALIAS_PREFIX)) {
          for (const aliases of aliasMap.values()) {
            for (const [alias, original] of Object.entries(aliases)) {
              if (tc.function.arguments.includes(`"${alias}"`)) {
                tc.function.arguments = tc.function.arguments.split(`"${alias}"`).join(`"${original}"`);
              }
            }
          }
        }
      }
    }
    return chunk;
  }
}

export default NvidiaProvider;
