# Browser Core

The original remote-browser MCP implementation.

This folder contains the browser runtime, MCP server implementation, and tests.
It is distinct from `laya-core/`, which contains the Laya decision engine and browser
tools. Shared public/stream/noVNC assets remain at project root.

The shared `server.ts` and `element-suggestions.ts` entry modules remain at the project root.
Browser-core-specific tests live in `browser-core/tests`. Both cores use the root
`package.json` and `tsconfig.json`. Browser-core and Laya-core differ at the MCP route:
`/mcp` and `/laya/mcp`.
