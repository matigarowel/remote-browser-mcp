# Remote Browser MCP

This TypeScript service exposes one Playwright browser to both an MCP client and
the live browser viewer. Start it with `npm start`; connect an MCP client using
Streamable HTTP at `http://localhost:3001/mcp`. The viewer is at
`http://localhost:3001`.

For VS Code, add this to `.vscode/mcp.json`:

```json
{
  "servers": {
    "remote-browser": {
      "type": "http",
      "url": "http://localhost:3001/mcp"
    }
  }
}
```

## MCP tools

- `tabs_context_mcp`, `tabs_create_mcp`, `tabs_close_mcp`
- `navigate`, `read_page`, `get_page_text`
- `computer` for clicking, typing, key presses, scrolling, hovering, dragging,
  waiting, and screenshots
- `browser_batch` for sequential navigation, reading, and computer actions

Tab IDs are numeric in MCP tool calls. `computer` accepts CSS selectors or page
coordinates; unlike the reference project, this core implementation does not
provide accessibility refs, per-chat browser isolation, or its extended tools.
All MCP callers and the viewer currently share the same browser session.

Run `npm test` to build the TypeScript sources and exercise the MCP HTTP
handshake, tool discovery, and tool calls.
