/**
 * Extracts plain text from OpenAI / Responses / Anthropic message content
 * (handles string or array of text / input_text / output_text blocks).
 */
export function extractPlainTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const block = item as Record<string, unknown>;
        if (
          (block.type === "text" ||
            block.type === "input_text" ||
            block.type === "output_text" ||
            block.type === undefined) &&
          typeof block.text === "string"
        ) {
          parts.push(block.text);
        }
      }
    }
    return parts.join("\n");
  }
  if (content != null && typeof content === "object" && typeof (content as any).text === "string") {
    return (content as any).text;
  }
  return "";
}

/**
 * Strips Claude Code's dynamic billing header line (`x-anthropic-billing-header: ...`)
 * so per-request hashes never pollute cached system instructions across translators.
 */
export function stripAnthropicBillingHeader(text: string): string {
  if (typeof text !== "string") return "";
  return text.replace(/^[ \t]*x-anthropic-billing-header:[^\n]*(?:\r?\n)*/gim, "");
}

/**
 * Extracts visible text from an OpenAI-compatible string or content-part array
 * (skipping vendor-specific `thinking` parts such as Mistral array chunks).
 */
export function extractOpenAiContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const item of content) {
      if (typeof item === "string") {
        out += item;
      } else if (item && typeof item === "object") {
        const part = item as Record<string, unknown>;
        if (part.type === "thinking") continue;
        if (
          (part.type === "text" ||
            part.type === "input_text" ||
            part.type === "output_text" ||
            part.type === undefined) &&
          typeof part.text === "string"
        ) {
          out += part.text;
        }
      }
    }
    return out;
  }
  return "";
}

/**
 * Extracts reasoning text from Mistral-style `delta.content` / `message.content`
 * arrays containing `{ type: "thinking", thinking: string | Array<{ text }> }` parts.
 */
export function extractMistralThinkingFromContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const part = item as Record<string, unknown>;
    if (part.type !== "thinking") continue;
    if (typeof part.thinking === "string") {
      out += part.thinking;
    } else if (Array.isArray(part.thinking)) {
      for (const sub of part.thinking) {
        if (typeof sub === "string") out += sub;
        else if (sub && typeof sub === "object" && typeof (sub as any).text === "string") {
          out += (sub as any).text;
        }
      }
    } else if (typeof part.text === "string") {
      out += part.text;
    }
  }
  return out;
}
