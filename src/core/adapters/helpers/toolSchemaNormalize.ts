/**
 * Tool Schema Normalization Helper
 *
 * Ensures tool definitions and parameter schemas meet standard OpenAPI / JSON Schema requirements:
 * 1. Guarantees any schema with type: "object" has properties: {} (preventing 400 Bad Request on strict providers).
 * 2. Recursively normalizes nested object properties.
 * 3. Strips unsupported meta-keys like $schema.
 * 4. Normalizes flat tools ({ type: "function", name, parameters }) into standard OpenAI structure ({ type: "function", function: { ... } }).
 */

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function mergeAllOf(branches: Record<string, unknown>[], own: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const source of [...branches, own]) {
    for (const [key, value] of Object.entries(source)) {
      if (key === "properties" && isSchemaObject(value)) {
        Object.assign(properties, value);
      } else if (key === "required" && Array.isArray(value)) {
        for (const name of value) {
          if (typeof name === "string" && !required.includes(name)) {
            required.push(name);
          }
        }
      } else if (source === own || !(key in result)) {
        result[key] = value;
      }
    }
  }

  if (Object.keys(properties).length > 0) {
    result.properties = properties;
    if (result.type === undefined) result.type = "object";
  }
  if (required.length > 0) {
    result.required = required;
  }
  return result;
}

/**
 * Sanitizes JSON Schema for Google Gemini / Vertex / AI Studio compatibility:
 * 1. Rewrites oneOf -> anyOf (Gemini supports anyOf, rejects oneOf with HTTP 400).
 * 2. Merges allOf branches into the holding object schema (merging properties and required).
 * 3. Removes items if schema type is not array (preventing field predicate failed: $type == Type.ARRAY).
 * 4. Collapses type unions like ["string", "null"] -> "string" with nullable: true.
 */
export function sanitizeSchemaForGemini(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);

  const out: Record<string, unknown> = {};
  let allOfBranches: Record<string, unknown>[] = [];
  const src = schema as Record<string, unknown>;

  for (const [key, value] of Object.entries(src)) {
    if (key === "$schema") continue;

    // Handle oneOf -> anyOf
    if (key === "oneOf") {
      const branches = Array.isArray(value)
        ? (value.filter(isSchemaObject).map(sanitizeSchemaForGemini) as Record<string, unknown>[])
        : [];
      const kept = branches.filter((branch) => Object.keys(branch).length > 0);
      if (kept.length > 0 && !("anyOf" in src)) {
        out.anyOf = kept;
      }
      continue;
    }

    // Handle allOf
    if (key === "allOf") {
      allOfBranches = Array.isArray(value)
        ? (value.filter(isSchemaObject).map(sanitizeSchemaForGemini) as Record<string, unknown>[])
        : [];
      continue;
    }

    // Collapse type unions like ["string", "null"] -> "string" + nullable: true
    if (key === "type" && Array.isArray(value)) {
      const nonNull = value.filter((t) => t !== "null");
      if (nonNull.length > 0) {
        out.type = nonNull.includes("array") ? "array" : nonNull[0];
      }
      if (value.includes("null")) {
        out.nullable = true;
      }
      continue;
    }

    // Recursively sanitize properties
    if (key === "properties" && isSchemaObject(value)) {
      const newProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        newProps[propName] = sanitizeSchemaForGemini(propSchema);
      }
      out.properties = newProps;
      continue;
    }

    // Recursively sanitize items
    if (key === "items") {
      out.items = sanitizeSchemaForGemini(value);
      continue;
    }

    // Recursively sanitize anyOf
    if (key === "anyOf" && Array.isArray(value)) {
      out.anyOf = value.filter(isSchemaObject).map(sanitizeSchemaForGemini);
      continue;
    }

    out[key] = value;
  }

  let merged = allOfBranches.length > 0 ? mergeAllOf(allOfBranches, out) : out;

  // Items sanitation: items only allowed if type is array
  if ("items" in merged) {
    if (merged.type === "array") {
      // Valid
    } else if (merged.type === undefined && !merged.properties && !merged.anyOf) {
      merged.type = "array";
    } else {
      delete merged.items;
    }
  }

  // Ensure type: object has properties
  if (merged.type === "object" && !merged.properties) {
    merged.properties = {};
  }

  return merged;
}

const UNICODE_PATTERN_CATEGORIES = new Set(["Cc", "Cf", "Zl", "Zp"]);
let cachedUnicodeCategoryRanges: Record<string, string> | null = null;

function formatCodePointEscape(cp: number): string {
  if (cp <= 0xffff) {
    return `\\u${cp.toString(16).toUpperCase().padStart(4, "0")}`;
  }
  return `\\u{${cp.toString(16).toUpperCase()}}`;
}

function buildCategoryClassBody(category: string): string {
  const re = new RegExp(`\\p{${category}}`, "u");
  const ranges: string[] = [];
  let start = -1;
  let end = -1;
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    // Skip surrogates 0xD800..0xDFFF
    if (cp === 0xd800) {
      cp = 0xdfff;
      continue;
    }
    const ch = String.fromCodePoint(cp);
    if (re.test(ch)) {
      if (start === -1) {
        start = cp;
        end = cp;
      } else if (cp === end + 1) {
        end = cp;
      } else {
        ranges.push(
          start === end
            ? formatCodePointEscape(start)
            : `${formatCodePointEscape(start)}-${formatCodePointEscape(end)}`
        );
        start = cp;
        end = cp;
      }
    }
  }
  if (start !== -1) {
    ranges.push(
      start === end
        ? formatCodePointEscape(start)
        : `${formatCodePointEscape(start)}-${formatCodePointEscape(end)}`
    );
  }
  return ranges.join("");
}

function getUnicodeCategoryClassBody(category: string): string {
  if (!cachedUnicodeCategoryRanges) {
    cachedUnicodeCategoryRanges = {
      Cc: "\\u0000-\\u001F\\u007F-\\u009F",
      Zl: "\\u2028",
      Zp: "\\u2029",
      Cf: buildCategoryClassBody("Cf"),
    };
  }
  return cachedUnicodeCategoryRanges[category] ?? "";
}

/**
 * Translate standalone `\p{Cc|Cf|Zl|Zp}` atoms inside ordinary negated character
 * classes (`[^...]`) into explicit code-point ranges so backends without Unicode
 * property escape support accept the JSON schema. Fail-safe: returns original pattern
 * on any unsupported or ambiguous regex construct.
 */
export function translateSchemaRegexPattern(pattern: string): string {
  if (!pattern.includes("\\p{")) return pattern;

  const replacements: Array<{ start: number; end: number; category: string }> = [];
  let inClass = false;
  let negated = false;
  let previous = "";
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "\\") {
      if (i + 1 >= pattern.length) return pattern;
      const next = pattern[i + 1];
      if (next === "p" || next === "P") {
        if (next === "P" || pattern.slice(i, i + 3) !== "\\p{") return pattern;
        const closeIdx = pattern.indexOf("}", i + 3);
        if (closeIdx === -1) return pattern;
        const category = pattern.slice(i + 3, closeIdx);
        if (
          !UNICODE_PATTERN_CATEGORIES.has(category) ||
          !inClass ||
          !negated ||
          previous === "-" ||
          pattern[closeIdx + 1] === "-"
        ) {
          return pattern;
        }
        replacements.push({ start: i, end: closeIdx + 1, category });
        previous = pattern.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
      previous = pattern.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === "[") {
      if (inClass) {
        if (pattern.startsWith("[\\]]", i)) {
          previous = "[";
          i += 1;
          continue;
        }
        return pattern;
      }
      inClass = true;
      negated = pattern[i + 1] === "^";
      if (negated) {
        previous = "^";
        i += 2;
        continue;
      }
    } else if (ch === "]") {
      if (!inClass) return pattern;
      inClass = false;
      negated = false;
    }

    previous = ch;
    i += 1;
  }

  if (inClass || replacements.length === 0) return pattern;

  let out = "";
  let cursor = 0;
  for (const rep of replacements) {
    out += pattern.slice(cursor, rep.start) + getUnicodeCategoryClassBody(rep.category);
    cursor = rep.end;
  }
  out += pattern.slice(cursor);
  return out;
}

/**
 * Recursively translate `\p{Cc|Cf|Zl|Zp}` patterns across a JSON schema object.
 */
export function translateToolSchemaPatterns<T>(schema: T): T {
  if (Array.isArray(schema)) {
    return schema.map((item) => translateToolSchemaPatterns(item)) as unknown as T;
  }
  if (!schema || typeof schema !== "object") {
    return schema;
  }
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "pattern" && typeof v === "string") {
      out[k] = translateSchemaRegexPattern(v);
    } else if (v && typeof v === "object") {
      out[k] = translateToolSchemaPatterns(v);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

/**
 * Recursively normalize tool parameter schemas.
 */
export function normalizeToolParameters(params: any): any {
  if (!params || typeof params !== "object") {
    return { type: "object", properties: {} };
  }

  const normalized: any = { ...params };

  if ("$schema" in normalized) {
    delete normalized.$schema;
  }

  if (normalized.type === "object") {
    if (!normalized.properties || typeof normalized.properties !== "object") {
      normalized.properties = {};
    } else {
      const newProps: Record<string, any> = {};
      for (const [key, propSchema] of Object.entries(normalized.properties)) {
        if (propSchema && typeof propSchema === "object") {
          newProps[key] = normalizeToolParameters(propSchema);
        } else {
          newProps[key] = propSchema;
        }
      }
      normalized.properties = newProps;
    }
  }

  return normalized;
}

/**
 * Normalize an array of tools to standard OpenAI Chat Completions tool definitions.
 */
export function normalizeToolsToOpenAi(tools?: any[]): any[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const normalized = tools
    .map((t: any) => {
      if (!t || typeof t !== "object") return null;

      // Already in standard OpenAI Chat Completions format
      if (t.function && typeof t.function === "object") {
        return {
          type: "function",
          function: {
            name: t.function.name || t.name || "",
            description: t.function.description !== undefined ? t.function.description : t.description,
            parameters: normalizeToolParameters(t.function.parameters || t.parameters),
            ...(t.function.strict !== undefined && { strict: t.function.strict }),
            ...(t.strict !== undefined && t.function.strict === undefined && { strict: t.strict }),
          },
        };
      }

      // Flat format: { type: "function", name: "...", description: "...", parameters: {...} }
      if (t.type === "function" || t.name) {
        const fn: any = {
          name: t.name || "",
          parameters: normalizeToolParameters(t.parameters),
        };
        if (t.description !== undefined) {
          fn.description = t.description;
        }
        if (t.strict !== undefined) {
          fn.strict = t.strict;
        }
        return {
          type: "function",
          function: fn,
        };
      }

      return t;
    })
    .filter(Boolean);

  return normalized.length > 0 ? normalized : undefined;
}
