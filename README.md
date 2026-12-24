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

In the noVNC desktop, focus the screen and press Ctrl+V (or Cmd+V) to paste
plain text from your local clipboard.

Ports are bound to `127.0.0.1` by default so the browser and unauthenticated
noVNC desktop are not exposed to the local network. If you change the noVNC
host port, update `BROWSER_VNC_URL` in `docker-compose.yml` to match.

The `browser-profile` named volume preserves Chromium profile data across
container restarts. On startup, the entrypoint removes leftover Chromium
singleton links from a previous container while preserving the rest of the
profile. Stop the service without deleting that data with:

```sh
docker compose down
```

To also delete the saved browser profile, use `docker compose down --volumes`.

For a Langflow or MCP client running in another container, attach it to the
same Docker network and use `http://remote-browser-mcp:3001/mcp`. From the host,
use `http://localhost:3001/mcp`.

## Element suggestions API

`GET /get-list-of-element` returns suggestions for the active page as an array
of `{ "name", "type" }` objects. For example:

```json
[
  { "name": "Search", "type": "input" },
  { "name": "Sign in", "type": "button" },
  { "name": "tab", "type": "browser-new-page" }
]
```

Use `?tabId=tab-1` to query a specific tab and `?q=search` to return only
suggestions whose name or type contains the search text. A UI can request this
endpoint as the user types to populate an autocomplete popup. Visible, enabled
inputs, buttons, and links are tracked in memory per browser page; suggestions
update as the page DOM changes. Names prefer accessible labels, then labels,
placeholders, titles, element names/IDs, and visible text. Browser suggestions
include `browser-switch-page` when multiple tabs are open and
`browser-new-page` at all times.

The `/stream` WebSocket also sends `{ "type": "suggestion", "tabId": "...",
"suggestions": [...] }` whenever a page's suggestions change or a tab becomes
active, and sends the current tabs and active-page suggestions when a client
connects. The stream viewer dispatches suggestion messages as a
`browser-suggestion` window event. MCP `computer` actions also publish the
current tab's suggestions and an `action` event containing the MCP action type
when the action completes. Action socket messages include `source: "mcp"` or
`source: "manual"` to identify MCP-originated and user-originated actions. The
action event's `action` object matches `ActionInput` (`action`, `source`,
`tabId`, `url`, `selector`, and optional `value`);
the `/browser/actions` API retains its additional ID and timestamp metadata.

## Local development

Install dependencies and start the service:

```sh
npm ci
npm start
```

The `record_video` MCP tool also requires `ffmpeg` on the host PATH when running
outside Docker. The Docker image installs it automatically.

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

- Curated browser tools are exposed with the `rbmcp-` prefix (for example,
  `rbmcp-navigate` and `rbmcp-computer`). Additional tools registered by this
  server that are not in that curated set keep their existing names.
- Curated extension-compatible tools: `rbmcp-tabs_context_mcp`,
  `rbmcp-tabs_create_mcp`, `rbmcp-tabs_close_mcp`, `rbmcp-navigate`,
  `rbmcp-read_page`, `rbmcp-get_page_text`, `rbmcp-find`, `rbmcp-form_input`,
  `rbmcp-computer`, `rbmcp-read_console_messages`,
  `rbmcp-read_network_requests`, `rbmcp-file_upload`, `rbmcp-resize_window`,
  `rbmcp-javascript_tool`, and `rbmcp-browser_batch`
- `read_page` emits document-scoped refs. Use a ref with `computer`,
  `form_input`, `file_upload`, or `download`; read the page again after
  navigation because old refs are rejected. `computer` also accepts page
  coordinates and supports clicks, typing, keys, scrolling, hover, drag,
  screenshot, zoom, wait, and browser history actions.
- `find` performs a literal/regex search over the rendered accessibility-like
  tree. It does not currently have a configured model-search tier.
- Sandbox utilities: `get_network_request`, `login`, `wait_for`, `download`,
  `list_frames`, `switch_frame`, `set_dialog_mode`, `last_dialog`, and
  `run_recipe`
- Workspace file tools are confined to `WORKSPACE_ROOT` (the current working
  directory when unset). In Docker, mount the intended workspace and set
  `WORKSPACE_ROOT` to its container path. Uploads are limited to 10 MiB total.
- `get_network_request` requires a reason that is logged. Cookie and
  authorization headers are redacted unless `raw_headers` is explicitly true;
  body reads are tagged as network data and large text bodies are saved in the
  workspace.
- `login` reads credentials only from
  `$CONNECTORS_CREDS_DIR/PORTAL_CREDENTIALS_JSON`. The file is a JSON array of
  `{ "portal_id", "login_url", "username", "password" }` objects and should be
  mounted read-only as a secret. Credentials are injected server-side and are
  not returned by the tool. Without this configuration, login reports that no
  portal is available.
- `run_recipe` accepts a JSON file under the workspace and runs a restricted
  set of browser steps without another model call between them. Recipes cannot
  run JavaScript or upload/download files.
- `click_and_fill_prompt` to click a prompt trigger by accessible button name,
  enter supplied text, and press OK in one MCP call
- `screenshot` to save a PNG and return a `/screenshots/<id>.png` URL. By
  default it does not return binary image data, which keeps text-only model
  endpoints from failing on image content. Set `returnImage: true` for a
  vision-capable model.
- `record_video` to start/stop a viewport recording; stopped recordings are
  available from the returned `/recordings/<id>` URL
- `handle_dialog` to accept a browser alert/confirm/prompt or dismiss it. The
  click action returns when a dialog opens; for prompt dialogs pass `text` (or
  `promptText`) with `action: "accept"` to enter text and activate OK. Native
  browser prompts are not DOM inputs, so use `handle_dialog`, not `computer`
  typing. The
  action stream reports `dialog_accept` (OK) or `dialog_dismiss` (Cancel).
  Dialogs closed directly in VNC are also cleared from the stream viewer.
- `set_dialog_mode` can set later dialogs to auto-accept or auto-dismiss;
  `last_dialog` reports the latest native dialog for a tab.

Tab IDs are numeric in MCP tool calls. MCP actions and manual viewer actions
are distinguished in the socket action events with `source: "mcp"` or
`source: "manual"`. All MCP callers and the viewer currently share the same
browser session.

Run `npm test` to build the TypeScript sources and exercise the MCP HTTP
handshake, tool discovery, and tool calls.
