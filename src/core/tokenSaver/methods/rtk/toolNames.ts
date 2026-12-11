const READ_TOOL_NAMES = new Set(["read", "read_file", "readfile", "read_file_v2", "view", "view_file"]);

type ToolCall = { id?: string; function?: { name?: string } };
type ToolBlock = { type?: string; id?: string; name?: string };
type ToolItem = {
  type?: string;
  call_id?: string;
  name?: string;
  tool_calls?: ToolCall[];
  content?: ToolBlock[];
};
type KiroMessage = {
  assistantResponseMessage?: { toolUses?: Array<{ toolUseId?: string; name?: string }> };
};

function addToolName(names: Map<string, string>, id: unknown, name: unknown): void {
  if (typeof id === "string" && id && typeof name === "string" && name) names.set(id, name);
}

export function getToolNames(items: ToolItem[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const item of items) {
    if (!item) continue;
    if (Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) addToolName(names, call?.id, call?.function?.name);
    }
    if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (block?.type === "tool_use") addToolName(names, block.id, block.name);
      }
    }
    if (item.type === "function_call") addToolName(names, item.call_id, item.name);
  }
  return names;
}

export function getKiroToolNames(messages: KiroMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const message of messages) {
    const uses = message?.assistantResponseMessage?.toolUses;
    if (!Array.isArray(uses)) continue;
    for (const use of uses) addToolName(names, use?.toolUseId, use?.name);
  }
  return names;
}

export function isReadToolResult(names: Map<string, string>, id: unknown): boolean {
  return typeof id === "string" && READ_TOOL_NAMES.has(names.get(id)?.toLowerCase() ?? "");
}
