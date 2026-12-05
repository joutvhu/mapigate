/**
 * Convert Anthropic server-side tool history blocks (`server_tool_use`,
 * `web_search_tool_result`, `web_fetch_tool_result`) into plain text blocks so
 * downstream OpenAI/Anthropic-compatible providers without native server tools
 * retain prior search/fetch context instead of rejecting or losing history.
 */

export const SERVER_TOOL_HISTORY_BLOCK_TYPES = new Set([
  "server_tool_use",
  "web_search_tool_result",
  "web_fetch_tool_result",
]);

export function isServerToolHistoryBlock(block: unknown): block is Record<string, any> {
  return (
    Boolean(block) &&
    typeof block === "object" &&
    typeof (block as { type?: unknown }).type === "string" &&
    SERVER_TOOL_HISTORY_BLOCK_TYPES.has((block as { type: string }).type)
  );
}

export function formatServerToolBlockAsText(block: Record<string, any>): string {
  const type = block.type;
  if (type === "server_tool_use") {
    const name = typeof block.name === "string" && block.name ? block.name : "web_search";
    const idPart = typeof block.id === "string" && block.id ? ` (${block.id})` : "";
    let inputJson = "{}";
    try {
      inputJson = JSON.stringify(block.input ?? {});
    } catch {}
    return `[Earlier ${name} call${idPart}]\n${inputJson}`;
  }

  if (type === "web_search_tool_result") {
    let contentJson = "[]";
    try {
      contentJson = JSON.stringify(block.content ?? []);
    } catch {}
    return `[Earlier web search data]\n${contentJson}`;
  }

  if (type === "web_fetch_tool_result") {
    let contentJson = "{}";
    try {
      contentJson = JSON.stringify(block.content ?? {});
    } catch {}
    return `[Earlier web fetch data]\n${contentJson}`;
  }

  return "";
}
