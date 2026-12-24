#!/usr/bin/env node
/**
 * Bin entry for `laya-browser-mcp`.
 *
 * Boots the Assist-mode MCP server over stdio and installs signal handlers that close
 * the browser cleanly on SIGINT/SIGTERM. No model weights are loaded in Assist mode.
 *
 * Env:
 *   LAYA_BROWSER_HEADLESS=true    run headless (default: headed; a headed launch with no
 *                                 display server auto-falls-back to headless)
 *   LAYA_BROWSER_CHANNEL=chrome   use a specific Chromium channel
 *   LAYA_BROWSER_OVERLAY=auto|on|off   agentLens visual overlay (default: auto = on when headed)
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "./server.js";
import { createEngine } from "./laya/index.js";
import { loadConfig } from "./config.js";
import { createServer as createHttpServer, IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

async function main(): Promise<void> {
  // Parse ALL configuration once from the environment (Boundary Discipline) and hand the
  // typed config inward. No other module reads process.env for these settings.
  const config = loadConfig();

  // Build the Autopilot engine from that config: engine=stub selects the deterministic
  // stub; modelDir points at a local ONNX bundle; otherwise the engine is unavailable and
  // laya_run_goal degrades gracefully to the Assist-mode tools.
  const engine = await createEngine({
    engine: config.engine,
    ...(config.modelDir !== undefined ? { modelDir: config.modelDir } : {}),
    ...(config.repo !== undefined ? { repo: config.repo } : {}),
    ...(config.subfolder !== undefined ? { subfolder: config.subfolder } : {}),
    ...(config.revision !== undefined ? { revision: config.revision } : {}),
    ...(config.cacheDir !== undefined ? { cacheDir: config.cacheDir } : {}),
    ...(config.executionProviders !== undefined
      ? { executionProviders: config.executionProviders }
      : {}),
  });
  if (engine.available) {
    // Name the engaged execution provider so the user can confirm which EP initialized
    // (e.g. "cuda" on their RTX 4050 vs the "cpu" fallback here). Written to STDERR only;
    // stdout carries the JSON-RPC stream. The resolver sets `executionProvider` on the
    // loaded LayaEngine; guard for engines that do not expose it (stub).
    const ep = (engine as { executionProvider?: string }).executionProvider;
    process.stderr.write(
      ep !== undefined
        ? `[laya-browser-mcp] Autopilot engine loaded (execution provider: ${ep}).\n`
        : "[laya-browser-mcp] Autopilot engine loaded.\n",
    );
  } else {
    process.stderr.write(
      "[laya-browser-mcp] no Laya weights; Autopilot will degrade to Assist mode.\n",
    );
  }

  const httpPortText = process.env.LAYA_HTTP_PORT?.trim();
  if (httpPortText) {
    const httpPort = Number(httpPortText);
    if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) {
      throw new Error(`LAYA_HTTP_PORT must be a TCP port, got ${JSON.stringify(httpPortText)}`);
    }

    type HttpSession = {
      transport: StreamableHTTPServerTransport;
      server: ReturnType<typeof createServer>["server"];
      session: ReturnType<typeof createServer>["session"];
    };
    const sessions = new Map<string, HttpSession>();

    const readRequestBody = async (req: IncomingMessage): Promise<unknown> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      if (chunks.length === 0) return undefined;
      const text = Buffer.concat(chunks).toString("utf8");
      return text ? JSON.parse(text) : undefined;
    };

    const closeSession = async (sessionId: string): Promise<void> => {
      const current = sessions.get(sessionId);
      if (!current) return;
      sessions.delete(sessionId);
      await current.session.close();
      await current.server.close().catch(() => {});
    };

    const httpServer = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname !== "/mcp") {
          res.writeHead(404).end("Not Found");
          return;
        }

        const sessionId = req.headers["mcp-session-id"];
        const parsedBody = req.method === "POST" ? await readRequestBody(req) : undefined;
        const isInitialize = Array.isArray(parsedBody)
          ? parsedBody.some((message) => (message as { method?: string })?.method === "initialize")
          : (parsedBody as { method?: string } | undefined)?.method === "initialize";

        let current: HttpSession | undefined;
        if (typeof sessionId === "string") {
          current = sessions.get(sessionId);
          if (!current) {
            res.writeHead(404).end("Session not found");
            return;
          }
        } else if (req.method === "POST" && isInitialize) {
          const created = createServer({ engine, config });
          if (!config.headless) {
            await created.session.getPage();
          }
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: randomUUID,
          });
          const next: HttpSession = { transport, server: created.server, session: created.session };
          transport.onclose = () => {
            if (transport.sessionId) void closeSession(transport.sessionId);
          };
          await created.server.connect(transport);
          current = next;
        } else {
          res.writeHead(400).end("Bad Request: missing MCP session");
          return;
        }

        await current.transport.handleRequest(req, res, parsedBody);

        if (req.method === "POST" && isInitialize && current.transport.sessionId) {
          sessions.set(current.transport.sessionId, current);
        }
      } catch (error) {
        process.stderr.write(`[laya-browser-mcp] HTTP request failed: ${String(error)}\n`);
        if (!res.headersSent) res.writeHead(500);
        res.end("Internal Server Error");
      }
    });

    httpServer.listen(httpPort, "0.0.0.0", () => {
      process.stderr.write(`[laya-browser-mcp] Streamable HTTP server ready at http://0.0.0.0:${httpPort}/mcp\n`);
    });

    const shutdownHttp = async (signal: NodeJS.Signals): Promise<void> => {
      process.stderr.write(`\n[laya-browser-mcp] received ${signal}, shutting down...\n`);
      await Promise.all([...sessions.keys()].map((sessionId) => closeSession(sessionId)));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await engine.close().catch(() => {});
      process.exit(0);
    };
    process.on("SIGINT", (signal) => void shutdownHttp(signal));
    process.on("SIGTERM", (signal) => void shutdownHttp(signal));
    return;
  }

  // createServer derives the browser session (engine/headless/viewport/channel) from the
  // typed config, so we hand it the config and let it build the session.
  const { server, session } = createServer({
    engine,
    config,
  });

  let closing = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (closing) return;
    closing = true;
    // Log to stderr so we never corrupt the stdio JSON-RPC stream on stdout.
    process.stderr.write(`\n[laya-browser-mcp] received ${signal}, shutting down...\n`);
    try {
      await session.close();
      await engine.close().catch(() => {});
    } finally {
      await server.close().catch(() => {});
      process.exit(0);
    }
  };

  process.on("SIGINT", (s) => void shutdown(s));
  process.on("SIGTERM", (s) => void shutdown(s));

  if (!config.headless) {
    await session.getPage();
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("[laya-browser-mcp] Assist-mode server ready on stdio.\n");
}

main().catch((err) => {
  process.stderr.write(`[laya-browser-mcp] fatal: ${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});
