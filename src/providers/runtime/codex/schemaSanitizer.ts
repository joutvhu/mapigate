const UNICODE_PROPERTY_ESCAPE = /(^|[^\\])(\\\\)*\\[pP]\{/;
const SERVER_ID_PATTERN = /^(?:rs|fc|resp|msg)_[A-Za-z0-9]+$/;
const UUID_REASONING_ID_PATTERN = /^(?:rs_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function hasUnicodePropertyEscape(pattern: string): boolean {
  return typeof pattern === "string" && UNICODE_PROPERTY_ESCAPE.test(pattern);
}

function hasLookaround(pattern: string): boolean {
  let inCharacterClass = false;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\") i++;
    else if (inCharacterClass) {
      if (pattern[i] === "]") inCharacterClass = false;
    } else if (pattern[i] === "[") inCharacterClass = true;
    else if (pattern[i] === "(" && /^\(\?<?[=!]/.test(pattern.slice(i, i + 4))) return true;
  }
  return false;
}

function stripNode(node: any): any {
  if (Array.isArray(node)) {
    return node.map((item) => stripNode(item));
  }
  if (!node || typeof node !== "object") return node;

  const next: Record<string, any> = { ...node };
  for (const [key, value] of Object.entries(node)) {
    if (key === "uniqueItems" ||
      (key === "pattern" && typeof value === "string" && (hasUnicodePropertyEscape(value) || hasLookaround(value)))) {
      delete next[key];
    } else if (["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"].includes(key) && value && typeof value === "object" && !Array.isArray(value)) {
      next[key] = Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, stripNode(schema)]));
    } else if (["items", "additionalItems", "contains", "unevaluatedItems", "additionalProperties", "unevaluatedProperties", "propertyNames", "contentSchema", "allOf", "anyOf", "oneOf", "prefixItems", "not", "if", "then", "else"].includes(key)) {
      next[key] = stripNode(value);
    }
  }
  return next;
}

export function stripCodexUnsupportedPatterns(schema: any): any {
  return stripNode(schema);
}

export function convertSystemToDeveloperRole(body: any): void {
  if (Array.isArray(body?.messages)) {
    body.messages = body.messages.map((msg: any) => {
      if (msg && typeof msg === "object" && msg.role === "system") {
        return { ...msg, role: "developer" };
      }
      return msg;
    });
  }
  if (Array.isArray(body?.input)) {
    body.input = body.input.map((item: any) => {
      if (item && typeof item === "object" && item.role === "system") {
        return { ...item, role: "developer" };
      }
      return item;
    });
  }
}

export function isForeignEncryptedReasoningItem(item: any): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  if (item.type !== "reasoning") return false;
  if (typeof item.id === "string" && UUID_REASONING_ID_PATTERN.test(item.id)) {
    return true;
  }
  if (
    typeof item.encrypted_content === "string" &&
    item.encrypted_content.length > 0 &&
    !item.encrypted_content.startsWith("gAAAAA")
  ) {
    return true;
  }
  return false;
}

export function stripForeignEncryptedReasoning(body: any): void {
  if (Array.isArray(body?.input)) {
    body.input = body.input.filter((item: any) => !isForeignEncryptedReasoningItem(item));
  }
}

export function stripStoredItemReferences(body: any): void {
  stripForeignEncryptedReasoning(body);
  if (Array.isArray(body?.input)) {
    body.input = body.input
      .filter((item: any) => {
        if (typeof item === "string" && SERVER_ID_PATTERN.test(item)) return false;
        if (item && typeof item === "object" && !Array.isArray(item)) {
          if (item.type === "item_reference") return false;
        }
        return true;
      })
      .map((item: any) => {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          if (typeof item.id === "string" && SERVER_ID_PATTERN.test(item.id)) {
            const next = { ...item };
            delete next.id;
            return next;
          }
        }
        return item;
      });
  }
  if (Array.isArray(body?.messages)) {
    body.messages = body.messages.map((msg: any) => {
      if (msg && typeof msg === "object" && typeof msg.id === "string" && SERVER_ID_PATTERN.test(msg.id)) {
        const next = { ...msg };
        delete next.id;
        return next;
      }
      return msg;
    });
  }
}

export function sanitizeCodexTools(body: any): void {
  if (!Array.isArray(body?.tools)) return;
  body.tools = body.tools.map((tool: any) => {
    if (!tool || typeof tool !== "object") return tool;
    const nextTool = { ...tool };
    if (tool.parameters && typeof tool.parameters === "object") {
      nextTool.parameters = stripCodexUnsupportedPatterns(tool.parameters);
    }
    if (tool.function && typeof tool.function === "object") {
      nextTool.function = { ...tool.function };
      if (tool.function.parameters && typeof tool.function.parameters === "object") {
        nextTool.function.parameters = stripCodexUnsupportedPatterns(tool.function.parameters);
      }
    }
    return nextTool;
  });
}
