/**
 * Output Cap Memory & Parser
 *
 * Parses `max_tokens` / `max_completion_tokens` / `max_output_tokens` upper bounds
 * from structured/unstructured HTTP 400 / 422 rejection messages, clamps payloads,
 * and remembers learned caps per `${providerId}:${model}`.
 */

const OUTPUT_TOKEN_FIELDS = ["max_completion_tokens", "max_tokens", "max_output_tokens"] as const;
const CAP_VALUE = String.raw`[\x60'"]?(\d+)[\x60'"]?`;
const FIELD_PATTERN = String.raw`(?<!\w)[\x60'"]?(?:max_completion_tokens|max_tokens|max_output_tokens)[\x60'"]?(?!\w)`;

const FIELD_BOUND_CAP_PATTERNS: RegExp[] = [
  new RegExp(
    String.raw`range\s+of\s+${FIELD_PATTERN}\s+should\s+be\s+\[\s*1\s*,\s*${CAP_VALUE}\s*\]`,
    "i"
  ),
  new RegExp(
    String.raw`${FIELD_PATTERN}\s*(?::\s*)?(?:(?:input|value)\s+)?(?:(?:(?:must|should)\s+be\s+)?(?:less|smaller)\s+than\s+or\s+equal\s+to|(?:(?:must|should)\s+be\s*)?<=|(?:(?:must|should)\s+be\s+)?at\s+most|(?:must|should)\s+not\s+exceed|maximum(?:\s+allowed)?(?:\s+value)?\s+(?:is|of))\s*${CAP_VALUE}`,
    "i"
  ),
  new RegExp(
    String.raw`maximum(?:\s+allowed)?(?:\s+value)?\s+for\s+${FIELD_PATTERN}\s+is\s+${CAP_VALUE}`,
    "i"
  ),
  new RegExp(
    String.raw`maximum(?:\s+allowed)?(?:\s+value)?\s+of\s+${CAP_VALUE}\s+for\s+${FIELD_PATTERN}`,
    "i"
  ),
];

export function extractStructuredErrorEntries(
  errorText: string
): { texts: string[]; params: Set<string> } {
  const texts: string[] = [];
  const params = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(errorText);
  } catch {
    return { texts: [errorText], params };
  }

  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (Array.isArray(cur)) {
      for (const item of cur) {
        if (typeof item === "string") texts.push(item);
        else if (item && typeof item === "object") stack.push(item);
      }
      continue;
    }
    if (!cur || typeof cur !== "object") continue;
    const obj = cur as Record<string, unknown>;
    const rawParam =
      typeof obj.param === "string" ? obj.param.replace(/[`'"\s]/g, "").toLowerCase() : "";
    if (rawParam) params.add(rawParam);

    const isOutputField = (OUTPUT_TOKEN_FIELDS as readonly string[]).includes(rawParam);
    const msgs: string[] = [];
    for (const k of ["message", "detail", "error", "msg"] as const) {
      if (typeof obj[k] === "string" && obj[k]) {
        msgs.push(obj[k] as string);
      }
    }
    if (isOutputField) {
      for (const m of msgs) texts.push(`${rawParam} ${m}`);
    }
    if (obj.param !== undefined && obj.param !== null) {
      continue;
    }
    if (Array.isArray(obj.loc) && obj.loc.length > 0) {
      const lastLoc = obj.loc[obj.loc.length - 1];
      if (typeof lastLoc === "string" && lastLoc.trim()) {
        const locParam = lastLoc.trim().toLowerCase();
        params.add(locParam);
        if ((OUTPUT_TOKEN_FIELDS as readonly string[]).includes(locParam)) {
          for (const m of msgs) texts.push(`${locParam} ${m}`);
        }
      }
    }
    texts.push(...msgs);
    for (const containerKey of ["error", "errors", "detail", "details"] as const) {
      const nested = obj[containerKey];
      if (nested && typeof nested === "object") {
        stack.push(nested);
      }
    }
  }

  return { texts: texts.length > 0 ? texts : [errorText], params };
}

export function parseOutputTokenCap(status: number, errorText: string): number | null {
  if (status !== 400 && status !== 422) return null;
  if (!errorText) return null;

  const { texts } = extractStructuredErrorEntries(errorText);
  let bestCap: number | null = null;
  for (const text of texts) {
    for (const re of FIELD_BOUND_CAP_PATTERNS) {
      const match = re.exec(text);
      if (!match || !match[1]) continue;
      const cap = Number.parseInt(match[1], 10);
      if (Number.isFinite(cap) && cap >= 1 && (bestCap === null || cap < bestCap)) {
        bestCap = cap;
      }
    }
  }
  return bestCap;
}

export class OutputCapMemory {
  private readonly caps = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries = 2000) {
    this.maxEntries = maxEntries;
  }

  private key(providerId: string, model: string): string {
    return `${providerId}:${model}`;
  }

  public getCap(providerId: string, model: string): number | undefined {
    return this.caps.get(this.key(providerId, model));
  }

  public recordCap(providerId: string, model: string, cap: number): number {
    if (!Number.isFinite(cap) || cap < 1) return cap;
    const k = this.key(providerId, model);
    const prev = this.caps.get(k);
    const next = prev !== undefined ? Math.min(prev, cap) : cap;
    if (!this.caps.has(k) && this.caps.size >= this.maxEntries) {
      const oldest = this.caps.keys().next().value;
      if (oldest !== undefined) this.caps.delete(oldest);
    }
    this.caps.set(k, next);
    return next;
  }

  public clampBody(
    providerId: string,
    model: string,
    body: Record<string, any>,
    explicitCap?: number
  ): boolean {
    if (!body || typeof body !== "object") return false;
    const cap = explicitCap ?? this.getCap(providerId, model);
    if (cap === undefined || cap < 1) return false;

    let changed = false;
    for (const field of OUTPUT_TOKEN_FIELDS) {
      const val = body[field];
      if (typeof val === "number" && val > cap) {
        body[field] = cap;
        changed = true;
      }
    }

    if (
      changed &&
      body.thinking &&
      typeof body.thinking === "object" &&
      typeof body.thinking.budget_tokens === "number" &&
      body.thinking.budget_tokens >= cap
    ) {
      // Anthropic requires thinking.budget_tokens >= 1024 and < max_tokens
      if (cap >= 2048) {
        body.thinking = {
          ...body.thinking,
          budget_tokens: Math.max(1024, cap - 1024),
        };
      } else {
        delete body.thinking;
      }
    }

    return changed;
  }

  public clear(): void {
    this.caps.clear();
  }
}

export const outputCapMemory = new OutputCapMemory();
