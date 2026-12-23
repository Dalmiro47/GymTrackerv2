// MCP tool result helpers, shared by the tools and the guards.
export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

export function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

/** jsonResult without the indentation, for a large answer. */
export function compactJsonResult(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export function errorResult(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}
