export const LAYA_MCP_TOOL_PREFIX = "layamcp-";

export function layaMcpToolName(name: string): string {
  return name.startsWith(LAYA_MCP_TOOL_PREFIX)
    ? name
    : `${LAYA_MCP_TOOL_PREFIX}${name}`;
}
