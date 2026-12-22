# Remote Browser MCP

This TypeScript service exposes one Playwright browser to MCP clients, a
streaming viewer, and a noVNC desktop.

## Docker installation

Requirements: Docker Engine or Docker Desktop with Docker Compose v2.

From the repository root, build and start the service:

```sh
docker compose up --build -d
```

Check startup and container status:

```sh
docker compose ps
docker compose logs -f remote-browser-mcp
```

The default endpoints are:

- MCP (Streamable HTTP): `http://localhost:3001/mcp`
- Stream viewer: `http://localhost:3001/`
- noVNC desktop: `http://localhost:6080/browser.html`

Ports are bound to `127.0.0.1` by default so the browser and unauthenticated
noVNC desktop are not exposed to the local network. If you change the noVNC
host port, update `BROWSER_VNC_URL` in `docker-compose.yml` to match.

The `browser-profile` named volume preserves Chromium profile data across
container restarts. Stop the service without deleting that data with:

```sh
docker compose down
```

To also delete the saved browser profile, use `docker compose down --volumes`.

For a Langflow or MCP client running in another container, attach it to the
same Docker network and use `http://remote-browser-mcp:3001/mcp`. From the host,
use `http://localhost:3001/mcp`.

## Local development

Install dependencies and start the service:

```sh
npm ci
npm start
```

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
