// MCP tool result helpers, shared by the tools and the guards.
export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

/** Every tool answer: JSON without indentation, to save tokens. */
export function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export function errorResult(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}
