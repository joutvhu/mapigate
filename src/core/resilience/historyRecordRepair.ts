import crypto from "node:crypto";

export function shortHashId(rawId: string, prefix = "rs"): string {
  const hash = crypto.createHash("sha256").update(rawId).digest("hex").slice(0, 24);
  return `${prefix}_${hash}`;
}

export function safeCloneBody(body: Record<string, any>): Record<string, any> | null {
  try {
    return structuredClone(body);
  } catch {
    try {
      return JSON.parse(JSON.stringify(body));
    } catch {
      return null;
    }
  }
}

export function repairRejectedHistoryRecord(
  status: number,
  errorText: string,
  body: Record<string, any>
): Record<string, any> | null {
  if ((status !== 400 && status !== 422) || !body || typeof body !== "object") {
    return null;
  }
  const lower = errorText.toLowerCase();
  const invalidSignature =
    lower.includes("invalid_signature") ||
    lower.includes("invalid_encrypted_content") ||
    /invalid signature in thinking block|referenced reasoning item .+ (?:not found|expired)/i.test(
      errorText
    );
  const invalidId = /invalid.+(?:input|messages).+\.id\b/i.test(errorText);

  if (!invalidSignature && !invalidId) return null;

  const next = safeCloneBody(body);
  if (!next) return null;
  let changed = false;
  const renamedToolIds = new Map<string, string>();

  const sanitizeArray = (arr: any[]) => {
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (!item || typeof item !== "object") continue;

      if (invalidId) {
        if (typeof item.id === "string" && !/^[A-Za-z0-9_-]+$/.test(item.id)) {
          const prefix =
            item.type === "function_call" ? "fc" : item.type === "message" ? "msg" : "rs";
          item.id = shortHashId(item.id, prefix);
          changed = true;
        }
        if (Array.isArray(item.tool_calls)) {
          for (const tc of item.tool_calls) {
            if (tc && typeof tc.id === "string" && !/^[A-Za-z0-9_-]+$/.test(tc.id)) {
              const replacement = shortHashId(tc.id);
              renamedToolIds.set(tc.id, replacement);
              tc.id = replacement;
              changed = true;
            }
          }
        }
        if (typeof item.tool_call_id === "string" && renamedToolIds.has(item.tool_call_id)) {
          item.tool_call_id = renamedToolIds.get(item.tool_call_id);
          changed = true;
        }
        if (typeof item.call_id === "string" && !/^[A-Za-z0-9_-]+$/.test(item.call_id)) {
          const replacement = renamedToolIds.get(item.call_id) || shortHashId(item.call_id);
          renamedToolIds.set(item.call_id, replacement);
          item.call_id = replacement;
          changed = true;
        }
        if (Array.isArray(item.content)) {
          for (const block of item.content) {
            if (!block || typeof block !== "object") continue;
            if (
              block.type === "tool_use" &&
              typeof block.id === "string" &&
              !/^[A-Za-z0-9_-]+$/.test(block.id)
            ) {
              const replacement = shortHashId(block.id);
              renamedToolIds.set(block.id, replacement);
              block.id = replacement;
              changed = true;
            } else if (
              block.type === "tool_result" &&
              typeof block.tool_use_id === "string" &&
              renamedToolIds.has(block.tool_use_id)
            ) {
              block.tool_use_id = renamedToolIds.get(block.tool_use_id);
              changed = true;
            }
          }
        }
      }

      if (invalidSignature) {
        for (const sigKey of ["signature", "thinking_signature", "encrypted_content"] as const) {
          if (sigKey in item) {
            delete item[sigKey];
            changed = true;
          }
        }
        if (Array.isArray(item.content)) {
          const filtered: any[] = [];
          for (const block of item.content) {
            if (!block || typeof block !== "object") {
              filtered.push(block);
              continue;
            }
            if (block.type === "redacted_thinking") {
              changed = true;
              continue;
            }
            if (block.type === "thinking") {
              if ("signature" in block) {
                delete block.signature;
                changed = true;
              }
              if (typeof block.thinking === "string" && block.thinking.trim()) {
                filtered.push({ type: "text", text: block.thinking });
              }
              changed = true;
              continue;
            }
            filtered.push(block);
          }
          if (
            filtered.length === 0 &&
            item.content.length > 0 &&
            (!Array.isArray(item.tool_calls) || item.tool_calls.length === 0)
          ) {
            filtered.push({ type: "text", text: "..." });
          }
          item.content = filtered;
        }
      }
    }
  };

  if (Array.isArray(next.messages)) sanitizeArray(next.messages);
  if (Array.isArray(next.input)) sanitizeArray(next.input);

  return changed ? next : null;
}
