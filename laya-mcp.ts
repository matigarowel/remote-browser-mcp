import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer } from './laya-core/src/server.js';
import { createEngine } from './laya-core/src/laya/index.js';
import { loadConfig } from './laya-core/src/config.js';
import { WebSocket } from 'ws';
import { readFile } from 'node:fs/promises';

type HttpSession = {
  transport: StreamableHTTPServerTransport;
  server: ReturnType<typeof createServer>['server'];
  session: ReturnType<typeof createServer>['session'];
};

let activeLayaSession: HttpSession['session'] | null = null;

async function syncLayaActivePage(session: HttpSession['session']): Promise<void> {
  try {
    const activeFile = process.env.REMOTE_BROWSER_ACTIVE_FILE || '/tmp/remote-browser-active.json';
    const state = JSON.parse(await readFile(activeFile, 'utf8')) as { url?: string };
    if (state.url && typeof session.syncActivePage === 'function') {
      await session.syncActivePage(state.url);
    }
  } catch {}
}

export async function getLayaStreamPage(): Promise<import('playwright').Page | null> {
  if (!activeLayaSession) return null;
  try {
    return await activeLayaSession.getPage();
  } catch {
    return null;
  }
}

export function registerLayaMcpImplementation(
  app: Express,
  wss?: import('ws').WebSocketServer,
  onLayaAction?: () => Promise<void>,
  onLayaActivate?: () => Promise<void>,
): void {
  process.env.LAYA_BROWSER_OVERLAY = process.env.LAYA_BROWSER_OVERLAY || 'on';
  process.env.LAYA_PROFILE_DIR =
    process.env.LAYA_PROFILE_DIR ||
    process.env.BROWSER_PROFILE_DIR ||
    '/browser-profile';
  process.env.LAYA_CDP_URL =
    process.env.LAYA_CDP_URL ||
    'http://127.0.0.1:9222';
  const config = loadConfig();
  let enginePromise: ReturnType<typeof createEngine> | null = null;
  const sessions = new Map<string, HttpSession>();

  app.get('/laya/overlay', async (_req, res) => {
    if (!activeLayaSession) {
      res.json({ success: true, enabled: true, active: false });
      return;
    }
    const overlay = activeLayaSession.getOverlay();
    res.json({ success: true, enabled: overlay.isEnabled(), active: true });
  });

  app.post('/laya/overlay', async (req, res) => {
    if (!activeLayaSession) {
      try {
        await onLayaActivate?.();
        const engine = await getEngine();
        const created = createServer({ engine, config });
        activeLayaSession = created.session;
        await activeLayaSession.getPage();
        void installLayaDialogListener(created.session);
      } catch (error) {
        res.status(503).json({
          success: false,
          error: error instanceof Error ? error.message : 'Unable to activate Laya browser.',
        });
        return;
      }
    }
    const enabled = req.body?.enabled !== false;
    const overlay = activeLayaSession.getOverlay();
    overlay.enable(enabled);
    if (enabled) {
      const page = await activeLayaSession.getPage().catch(() => null);
      if (page) {
        await overlay.setStatus(page, 'Laya agent lens');
        await overlay.setState(page, 'thinking');
      }
    }
    res.json({ success: true, enabled });
  });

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

  const broadcastAction = (payload: unknown): void => {
    if (!wss) return;
    const message = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(message);
    }
  };

  let layaDialogListenerInstalledFor: HttpSession['session'] | null = null;
  const installLayaDialogListener = async (session: HttpSession['session']): Promise<void> => {
    if (layaDialogListenerInstalledFor === session) return;
    layaDialogListenerInstalledFor = session;
    const page = await session.getPage().catch(() => null);
    if (!page) return;
    page.on('dialog', (dialog) => {
      broadcastAction({
        type: 'dialog',
        dialog: {
          id: `laya-dialog-${Date.now()}`,
          kind: dialog.type(),
          message: dialog.message(),
          defaultValue: dialog.type() === 'prompt' ? dialog.defaultValue() : null,
          tabId: 'tab-1',
          url: page.url(),
          source: 'mcp',
        },
      });
      broadcastAction({
        type: 'action',
        action: {
          action: 'alert',
          source: 'mcp',
          tabId: 'tab-1',
          url: page.url(),
        },
      });
    });
  };

  const actionMapForTool = (toolName: string): string => ({
    browser_click: 'click',
    browser_type: 'fill',
    browser_fill_form: 'fill',
    browser_select_option: 'fill',
    browser_press_key: 'key',
    browser_take_screenshot: 'screenshot',
    browser_mouse_wheel: 'scroll',
    browser_navigate: 'navigate',
    browser_navigate_back: 'navigate',
    browser_handle_dialog: 'alert',
    laya_run_goal: 'goal',
    browser_wait_for: 'wait',
    browser_evaluate: 'javascript',
  } as Record<string, string>)[toolName] || '';

  const selectorForArgs = (actionArgs?: Record<string, unknown>): string | undefined => {
    if (typeof actionArgs?.target === 'string') {
      const target = actionArgs.target;
      const element = typeof actionArgs.element === 'string' ? actionArgs.element : '';
      if (/^e\d+$/.test(target) && element) {
        return `a:has-text("${element.replace(/\\/g, '\\\\').replace(/"/g, '\\\"')}")`;
      }
      return target;
    }
    return typeof actionArgs?.selector === 'string' ? actionArgs.selector : undefined;
  };

  const broadcastLayaAction = (toolName: string, args: unknown, layaSession?: HttpSession['session']): void => {
    const actionArgs = args as Record<string, unknown> | undefined;
    const tabArgs = actionArgs;
    const tabId = typeof actionArgs?.tabId === 'number'
      ? `tab-${actionArgs.tabId}`
      : typeof actionArgs?.tabId === 'string'
        ? actionArgs.tabId
        : 'tab-1';
    let url = typeof actionArgs?.url === 'string'
      ? actionArgs.url
      : undefined;
    const selector = selectorForArgs(actionArgs);
    if (toolName === 'browser_tabs' && typeof tabArgs?.action === 'string') {
      const tabActions: Record<string, string> = {
        create: 'tab-create',
        select: 'tab-switch',
        close: 'tab-close',
        list: 'tabs',
      };
      const tabAction = tabArgs.action;
      broadcastAction({
        type: 'action',
        action: {
          action: tabActions[tabAction] || 'tabs',
          source: 'mcp',
          tabId,
          ...(url ? { url } : {}),
          ...(selector ? { selector } : {}),
        },
      });
      return;
    }
    const action = actionMapForTool(toolName);
    if (!action) return;
    if (!url && layaSession) {
      void layaSession.getPage().then((page) => {
        broadcastAction({
          type: 'action',
          action: {
            action,
            source: 'mcp',
            tabId,
            url: page.url(),
            ...(selector ? { selector } : {}),
          },
        });
      }).catch(() => {});
      return;
    }
    broadcastAction({
      type: 'action',
      action: {
        action,
        source: 'mcp',
        tabId,
        ...(url ? { url } : {}),
        ...(selector ? { selector } : {}),
      },
    });
  };

  app.post('/laya/mcp', async (req, res) => {
    try {
      const request = req.body as {
        method?: string;
        params?: { name?: string; arguments?: unknown };
      };
      const sessionIdHeader = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
      const isInitialize = request.method === 'initialize';
      let current: HttpSession | undefined;

      if (typeof sessionId === 'string') {
        current = sessions.get(sessionId);
        if (!current) {
          res.status(404).json({ error: 'Laya MCP session not found.' });
          return;
        }
      } else if (isInitialize) {
        await onLayaActivate?.();
        const engine = await getEngine();
        const created = createServer({ engine, config });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
        transport.onclose = () => {
          if (transport.sessionId) void closeSession(transport.sessionId);
        };
        await created.server.connect(transport);
        current = { transport, server: created.server, session: created.session };
        activeLayaSession = created.session;
        void installLayaDialogListener(created.session);
      } else {
        res.status(400).json({ error: 'Bad Request: missing MCP session.' });
        return;
      }

      if (request.method === 'tools/call' && typeof request.params?.name === 'string') {
        const toolName = request.params.name.replace(/^layamcp-/, '');
        await syncLayaActivePage(current.session);
        broadcastLayaAction(toolName, request.params.arguments, current.session);
      }

      await current.transport.handleRequest(req, res, req.body);
      if (request.method === 'tools/call') await onLayaAction?.();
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
          await onLayaActivate?.();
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
          activeLayaSession = created.session;
          void installLayaDialogListener(created.session);
        } else {
          response.writeHead(400).end('Bad Request: missing MCP session');
          return;
        }

        const request = parsedBody as {
          method?: string;
          params?: { name?: string; arguments?: unknown };
        } | undefined;
        if (request?.method === 'tools/call' && typeof request.params?.name === 'string') {
          const toolName = request.params.name.replace(/^layamcp-/, '');
          await syncLayaActivePage(current.session);
          broadcastLayaAction(toolName, request.params.arguments, current.session);
        }
        await current.transport.handleRequest(incoming, response, parsedBody);
        if (request?.method === 'tools/call') await onLayaAction?.();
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
