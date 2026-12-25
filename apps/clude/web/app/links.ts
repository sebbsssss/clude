/** Opens Cursor and offers to add this MCP server to it. */
export function forCursor(address: string): string {
  const config = btoa(JSON.stringify({ type: 'http', url: address }));
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=clude&config=${encodeURIComponent(config)}`;
}
