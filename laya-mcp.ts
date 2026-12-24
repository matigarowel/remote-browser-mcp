import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer } from './laya-core/src/server.js';
import { createEngine } from './laya-core/src/laya/index.js';
import { loadConfig } from './laya-core/src/config.js';

type HttpSession = {
  transport: StreamableHTTPServerTransport;
  server: ReturnType<typeof createServer>['server'];
  session: ReturnType<typeof createServer>['session'];
};

export function registerLayaMcpImplementation(app: Express): void {
  const config = loadConfig();
  let enginePromise: ReturnType<typeof createEngine> | null = null;
  const sessions = new Map<string, HttpSession>();

  const getEngine = () => {
    if (!enginePromise) {
      enginePromise = createEngine({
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
    }
    return enginePromise;
  };

  const closeSession = async (sessionId: string): Promise<void> => {
    const current = sessions.get(sessionId);
    if (!current) return;
    sessions.delete(sessionId);
    await current.session.close();
    await current.server.close().catch(() => {});
  };

  app.post('/laya/mcp', async (req, res) => {
    try {
      const sessionIdHeader = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
      const isInitialize = (req.body as { method?: string } | undefined)?.method === 'initialize';
      let current: HttpSession | undefined;

      if (typeof sessionId === 'string') {
        current = sessions.get(sessionId);
        if (!current) {
          res.status(404).json({ error: 'Laya MCP session not found.' });
          return;
        }
      } else if (isInitialize) {
        const engine = await getEngine();
        const created = createServer({ engine, config });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
        transport.onclose = () => {
          if (transport.sessionId) void closeSession(transport.sessionId);
        };
        await created.server.connect(transport);
        current = { transport, server: created.server, session: created.session };
      } else {
        res.status(400).json({ error: 'Bad Request: missing MCP session.' });
        return;
      }

      await current.transport.handleRequest(req, res, req.body);
      if (isInitialize && current.transport.sessionId) {
        sessions.set(current.transport.sessionId, current);
      }
    } catch (error) {
      console.error('Laya MCP request failed:', error);
      if (!res.headersSent) {
        res.status(500).json({
          error: error instanceof Error ? error.message : 'Laya MCP request failed',
        });
      }
    }
  });

  app.get('/laya/mcp', (_req, res) => {
    res.set('Allow', 'POST').status(405).json({ error: 'Laya MCP endpoint accepts POST requests only.' });
  });

  app.delete('/laya/mcp', (_req, res) => {
    res.set('Allow', 'POST').status(405).json({ error: 'Laya MCP endpoint is stateless.' });
  });

  const httpPortText = process.env.LAYA_HTTP_PORT?.trim();
  if (httpPortText) {
    const httpPort = Number(httpPortText);
    if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) {
      throw new Error(`LAYA_HTTP_PORT must be a TCP port, got ${JSON.stringify(httpPortText)}`);
    }

    const sessions = new Map<string, HttpSession>();

    const readRequestBody = async (incoming: IncomingMessage): Promise<unknown> => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      if (chunks.length === 0) return undefined;
      const text = Buffer.concat(chunks).toString('utf8');
      return text ? JSON.parse(text) : undefined;
    };

    const closeSession = async (sessionId: string): Promise<void> => {
      const current = sessions.get(sessionId);
      if (!current) return;
      sessions.delete(sessionId);
      await current.session.close();
      await current.server.close().catch(() => {});
    };

    const httpServer = createHttpServer(async (incoming, response) => {
      try {
        const url = new URL(incoming.url ?? '/', 'http://localhost');
        if (url.pathname !== '/mcp') {
          response.writeHead(404).end('Not Found');
          return;
        }

        const sessionId = incoming.headers['mcp-session-id'];
        const parsedBody = incoming.method === 'POST' ? await readRequestBody(incoming) : undefined;
        const isInitialize = Array.isArray(parsedBody)
          ? parsedBody.some((message) => (message as { method?: string })?.method === 'initialize')
          : (parsedBody as { method?: string } | undefined)?.method === 'initialize';

        let current: HttpSession | undefined;
        if (typeof sessionId === 'string') {
          current = sessions.get(sessionId);
          if (!current) {
            response.writeHead(404).end('Session not found');
            return;
          }
        } else if (incoming.method === 'POST' && isInitialize) {
          const engine = await getEngine();
          const created = createServer({ engine, config });
          if (!config.headless) await created.session.getPage();
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
          const next: HttpSession = { transport, server: created.server, session: created.session };
          transport.onclose = () => {
            if (transport.sessionId) void closeSession(transport.sessionId);
          };
          await created.server.connect(transport);
          current = next;
        } else {
          response.writeHead(400).end('Bad Request: missing MCP session');
          return;
        }

        await current.transport.handleRequest(incoming, response, parsedBody);
        if (incoming.method === 'POST' && isInitialize && current.transport.sessionId) {
          sessions.set(current.transport.sessionId, current);
        }
      } catch (error) {
        console.error('[laya-mcp] HTTP request failed:', error);
        if (!response.headersSent) response.writeHead(500);
        response.end('Internal Server Error');
      }
    });

    httpServer.listen(httpPort, '0.0.0.0');
  }
}
