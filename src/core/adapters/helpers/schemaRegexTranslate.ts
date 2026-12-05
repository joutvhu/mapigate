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
