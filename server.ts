import express, { type Express } from 'express';
import cors from 'cors';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Dialog,
  type Page,
} from 'playwright';
import { WebSocketServer, WebSocket } from 'ws';
import { registerNoVncImplementation } from './novnc.js';
import { registerMcpImplementation } from './mcp.js';

const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/stream' });

app.use(
  cors({
    origin: [
      'http://localhost:3000',
      'http://127.0.0.1:3000',
    ],
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type'],
  })
);
app.use(express.json());

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '../public');

const viewerMode = String(process.env.BROWSER_VIEWER || 'stream')
  .trim()
  .toLowerCase();

registerNoVncImplementation(app, publicDir, viewerMode);

app.get('/stream', (_req, res) => {
  res.sendFile(path.join(publicDir, 'stream.html'));
});

app.use(express.static(publicDir));
app.use('/build', express.static(path.join(__dirname, 'public')));

interface ActionInput {
  action: string;
  tabId?: string | null;
  url?: string;
  selector?: string | null;
  value?: unknown;
}

interface BrowserAction extends ActionInput {
  id: number;
  timestamp: string;
  tabId: string | null;
  url: string;
  selector: string | null;
}

interface BrowserFrame {
  type: 'frame';
  tabId: string;
  data: string;
  w: number;
  h: number;
  frameId: number;
  deviceScale: number;
}

interface BrowserInputMessage {
  type: string;
  id?: string;
  accept?: boolean;
  promptText?: string;
  tabId?: string;
  url?: string;
  action?: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  button?: string;
  clickCount?: number;
  event?: string;
  deltaX?: number;
  deltaY?: number;
  text?: string;
  key?: string;
}

function registerStreamImplementation(): void {
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let browserStartPromise: Promise<Page> | null = null;
  let activePage: Page | null = null;
  let tabSequence = 0;
  let streamTimer: ReturnType<typeof setInterval> | null = null;
  let tabsTimer: ReturnType<typeof setInterval> | null = null;
  const tabIds = new WeakMap<Page, string>();
  let chromiumVersion: string | null = null;
  let cdpSession: CDPSession | null = null;
  let latestFrame: BrowserFrame | null = null;
  let frameSequence = 0;
  let browserCDPSession: CDPSession | null = null;
  const actionLog: BrowserAction[] = [];
  const pendingDialogs = new Map<string, { dialog: Dialog; page: Page }>();
  let dialogSequence = 0;

  function isHeadless(): boolean {
    const configured = process.env.BROWSER_HEADLESS;
    return configured
      ? ['1', 'true', 'yes'].includes(configured.toLowerCase())
      : true;
  }

  function browserViewport(width: number, height: number): { width: number; height: number } {
    const vncEnabled = String(process.env.BROWSER_VNC_ENABLED || 'true').toLowerCase() === 'true';
    const maxWidth = !isHeadless() && vncEnabled ? 1272 : 3840;
    const maxHeight = !isHeadless() && vncEnabled ? 589 : 2160;
    return {
      width: Math.max(320, Math.min(maxWidth, Math.round(width))),
      height: Math.max(240, Math.min(maxHeight, Math.round(height))),
    };
  }

  function recordAction(action: ActionInput): BrowserAction {
    const entry = {
      id: actionLog.length + 1,
      timestamp: new Date().toISOString(),
      tabId: action.tabId || (activePage ? ensureTabId(activePage) : null),
      url: action.url || (activePage && !activePage.isClosed() ? activePage.url() : ''),
      action: action.action,
      selector: action.selector || null,
      value: action.value,
    };
    actionLog.push(entry);
    if (actionLog.length > 1000) actionLog.shift();
    broadcast({ type: 'action', action: entry });
    return entry;
  }

  function broadcastDialog(dialog: Dialog, page: Page): string {
    const id = `dialog-${++dialogSequence}`;
    pendingDialogs.set(id, { dialog, page });
    broadcast({
      type: 'dialog',
      dialog: {
        id,
        kind: dialog.type(),
        message: dialog.message(),
        defaultValue: dialog.type() === 'prompt' ? dialog.defaultValue() : null,
        tabId: ensureTabId(page),
        url: page.url(),
      },
    });
    recordAction({
      tabId: ensureTabId(page),
      action: 'dialog',
      value: dialog.type(),
      url: page.url(),
    });
    return id;
  }

  function ensureTabId(page: Page): string {
    let tabId = tabIds.get(page);
    if (!tabId) {
      tabId = `tab-${++tabSequence}`;
      tabIds.set(page, tabId);
    }
    return tabId;
  }

  function getPage(tabId?: string): Page | null {
    const browserContext = context;
    if (!browserContext) return null;
    if (tabId) {
      return browserContext.pages().find((page) => ensureTabId(page) === tabId) || null;
    }
    return activePage;
  }

  async function tabState(): Promise<{
    tabs: Array<{ id: string; title: string; url: string; active: boolean }>;
    activeTabId: string | null;
  }> {
    const browserContext = context;
    if (!browserContext) return { tabs: [], activeTabId: null };

    const pages = browserContext.pages();
    const tabs = await Promise.all(
      pages.map(async (page) => {
        let title = '';
        try {
          title = await page.title();
        } catch {}
        return {
          id: ensureTabId(page),
          title: title || 'New tab',
          url: page.url(),
          active: page === activePage,
        };
      })
    );

    return {
      tabs,
      activeTabId: activePage ? ensureTabId(activePage) : null,
    };
  }

  function broadcast(payload: unknown): void {
    const message = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(message);
    }
  }

  async function broadcastTabs(): Promise<void> {
    broadcast({ type: 'tabs', ...(await tabState()) });
  }

  async function activatePage(page: Page | null): Promise<void> {
    if (!page || page.isClosed()) return;
    if (activePage === page && cdpSession) {
      await broadcastTabs();
      return;
    }
    activePage = page;
    await startScreencast(page);
    await broadcastTabs();
  }

  async function addPage(url: string): Promise<Page> {
    if (!browser || !context) await startBrowser('');
    const browserContext = context;
    if (!browserContext) throw new Error('Browser context is not started');
    const page = await browserContext.newPage();
    installActionRecorder(page);
    ensureTabId(page);
    await activatePage(page);
    if (url) {
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });
    }
    await broadcastTabs();
    return page;
  }

  function installActionRecorder(page: Page): void {
    page.on('dialog', (dialog) => {
      broadcastDialog(dialog, page);
    });
    page.on('console', (message) => {
      const text = message.text();
      if (text.startsWith('__browser_notification__:')) {
        try {
          const notification = JSON.parse(text.slice('__browser_notification__:'.length));
          broadcast({
            type: 'notification',
            notification: {
              id: `notification-${Date.now()}`,
              title: notification.title || 'Browser notification',
              body: notification.body || '',
              tabId: ensureTabId(page),
              url: page.url(),
            },
          });
        } catch {}
        return;
      }
      if (!text.startsWith('__browser_action__:')) return;
      try {
        const event = JSON.parse(text.slice('__browser_action__:'.length));
        recordAction({
          tabId: ensureTabId(page),
          url: page.url(),
          action: event.action,
          selector: event.selector,
          value: event.value,
        });
      } catch {}
    });

    const actionRecorderScript = () => {
      if ('Notification' in window) {
        const NativeNotification = window.Notification;
        const BrowserNotification = function Notification(
          title: string,
          options: NotificationOptions = {},
        ) {
          console.log(`__browser_notification__:${JSON.stringify({
            title,
            body: options.body || '',
          })}`);
          try {
            return new NativeNotification(title, options);
          } catch {
            return null;
          }
        };
        Object.assign(BrowserNotification, {
          permission: NativeNotification.permission,
          requestPermission: NativeNotification.requestPermission.bind(NativeNotification),
        });
        window.Notification = BrowserNotification as unknown as typeof Notification;
      }
      const selectorFor = (element: Element | null): string | null => {
        if (!element) return null;
        if (element.id) return `#${CSS.escape(element.id)}`;
        const name = element.getAttribute?.('name');
        if (name) return `${element.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`;
        const ariaLabel = element.getAttribute?.('aria-label');
        if (ariaLabel) return `${element.tagName.toLowerCase()}[aria-label="${ariaLabel.replace(/"/g, '\\"')}"]`;
        const text = (element instanceof HTMLElement ? element.innerText : '')
          .trim().replace(/\s+/g, ' ').slice(0, 80);
        if (text && ['A', 'BUTTON', 'LABEL'].includes(element.tagName)) {
          return `${element.tagName.toLowerCase()}:has-text("${text.replace(/"/g, '\\"')}")`;
        }
        return element.tagName.toLowerCase();
      };

      const emit = (action: string, element: Element, value?: unknown): void => {
        console.log(`__browser_action__:${JSON.stringify({
          action,
          selector: selectorFor(element),
          value: typeof value === 'undefined' ? undefined : value,
        })}`);
      };

      let inputTimer: ReturnType<typeof setTimeout> | null = null;
      document.addEventListener('click', (event) => {
        const target = event.target;
        const element = target instanceof Element
          ? target.closest('button, a, input[type="submit"], input[type="checkbox"], input[type="radio"]')
          : null;
        if (element) emit('click', element);
      }, true);

      document.addEventListener('change', (event) => {
        const element = event.target;
        if (!(element instanceof HTMLElement)) return;
        if (element instanceof HTMLSelectElement) {
          emit('selectOption', element, element.value);
        } else if (element instanceof HTMLInputElement && ['checkbox', 'radio'].includes(element.type)) {
          emit(element.checked ? 'check' : 'uncheck', element);
        }
      }, true);

      document.addEventListener('input', (event) => {
        const element = event.target;
        if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return;
        if (element.type === 'password') return;
        if (inputTimer) clearTimeout(inputTimer);
        inputTimer = setTimeout(() => emit('fill', element, element.value), 500);
      }, true);
    };

    page.addInitScript(actionRecorderScript);
    page.evaluate(actionRecorderScript).catch(() => {});
  }

  async function stopScreencast(): Promise<void> {
    if (!cdpSession) return;
    try {
      await cdpSession.detach();
    } catch {}
    cdpSession = null;
    latestFrame = null;
  }

  async function activateNativeTarget(targetId: string): Promise<void> {
    const browserContext = context;
    if (!browserContext) return;
    for (const page of browserContext.pages()) {
      try {
        const pageSession = await browserContext.newCDPSession(page);
        const info = await pageSession.send('Target.getTargetInfo');
        await pageSession.detach();
        if (info?.targetInfo?.targetId === targetId) {
          await activatePage(page);
          return;
        }
      } catch {}
    }
  }

  async function startScreencast(page: Page): Promise<void> {
    await stopScreencast();
    const browserContext = context;
    if (!browserContext) throw new Error('Browser context is not started');
    cdpSession = await browserContext.newCDPSession(page);
    const session = cdpSession;
    session.on('Page.screencastFrame', async (params: { sessionId: number; data: string }) => {
      try {
        if (params.sessionId) {
          await session.send('Page.screencastFrameAck', {
            sessionId: params.sessionId,
          });
        }
      } catch {}

      const viewport = page.viewportSize();
      latestFrame = {
        type: 'frame',
        tabId: ensureTabId(page),
        data: params.data,
        w: viewport?.width || 1280,
        h: viewport?.height || 720,
        frameId: ++frameSequence,
        deviceScale: 2,
      };
    });
    await cdpSession.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 90,
      everyNthFrame: 1,
    });
  }

  async function navigatePage(page: Page, url: string): Promise<void> {
    try {
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (!message.includes('ERR_ABORTED') && !message.includes('Timeout')) {
        throw error;
      }
    }
  }

  async function startBrowser(url: string): Promise<Page> {
    if (browserStartPromise) {
      const page = await browserStartPromise;
      if (url) await navigatePage(page, url);
      return page;
    }

    if (context && browser?.isConnected()) {
      const page = activePage && !activePage.isClosed()
        ? activePage
        : context.pages()[0] || await context.newPage();
      if (url) await navigatePage(page, url);
      await activatePage(page);
      return page;
    }

    const startup = launchBrowser(url);
    browserStartPromise = startup;
    try {
      return await startup;
    } finally {
      if (browserStartPromise === startup) browserStartPromise = null;
    }
  }

  async function launchBrowser(url: string): Promise<Page> {
    await stopScreencast();
    if (browserCDPSession) {
      try {
        await browserCDPSession.detach();
      } catch {}
      browserCDPSession = null;
    }
    const previousContext = context;
    const previousBrowser = browser;
    context = null;
    browser = null;
    activePage = null;
    if (previousContext) await previousContext.close();
    else if (previousBrowser) await previousBrowser.close();

    const profileDir = process.env.BROWSER_PROFILE_DIR ||
      path.join(__dirname, '.browser-profile');
    await fs.mkdir(profileDir, { recursive: true });

    const headless = isHeadless();
    const browserContext = await chromium.launchPersistentContext(profileDir, {
      headless,
      viewport: browserViewport(1280, 720),
      deviceScaleFactor: 2,
      acceptDownloads: true,
      hasTouch: false,
      permissions: ['notifications', 'geolocation', 'clipboard-read', 'clipboard-write'],
      args: [
        '--window-position=0,0',
        '--disable-blink-features=AutomationControlled',
        '--disable-dev-tools',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-popup-blocking',
      ],
      ignoreDefaultArgs: ['--enable-automation'],
    });
    context = browserContext;
    browser = browserContext.browser();
    chromiumVersion = browser?.version() || null;
    if (browser && typeof browser.newBrowserCDPSession === 'function') {
      browserCDPSession = await browser.newBrowserCDPSession();
      await browserCDPSession.send('Target.setDiscoverTargets', { discover: true });
      const sessionWithActivationEvent = browserCDPSession as CDPSession & {
        on(
          event: 'Target.activatedTarget',
          listener: (event: { targetInfo?: { targetId?: string } }) => void,
        ): void;
      };
      sessionWithActivationEvent.on('Target.activatedTarget', async ({ targetInfo }) => {
        if (targetInfo?.targetId) {
          await activateNativeTarget(targetInfo.targetId).catch(() => {});
        }
      });
      browserCDPSession.on('Target.detachedFromTarget', async () => {
        const page = browserContext.pages()[0] || null;
        if (page) await activatePage(page).catch(() => {});
        await broadcastTabs();
      });
    }
    const existingPages = browserContext.pages();
    const page = existingPages[0] || await browserContext.newPage();
    activePage = page;
    for (const page of existingPages) installActionRecorder(page);
    if (!existingPages.includes(page)) installActionRecorder(page);
    ensureTabId(page);

    browserContext.on('page', (newPage) => {
      installActionRecorder(newPage);
      ensureTabId(newPage);
      broadcast({
        type: 'notification',
        notification: {
          id: `popup-${Date.now()}`,
          title: 'Browser page opened',
          body: newPage.url() || 'A new browser page was opened',
          tabId: ensureTabId(newPage),
          url: newPage.url(),
        },
      });
      newPage.on('close', async () => {
        if (context !== browserContext) return;
        const remaining = browserContext.pages().filter((item) => item !== newPage);
        if (remaining.length > 0) {
          if (activePage === newPage) await activatePage(remaining[0]).catch(() => {});
        } else {
          const fresh = await browserContext.newPage();
          installActionRecorder(fresh);
          ensureTabId(fresh);
          await activatePage(fresh).catch(() => {});
        }
        await broadcastTabs();
      });
      activatePage(newPage).catch(() => {});
    });

    await startScreencast(page);

    if (url) {
      try {
        await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: 30000,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (!message.includes('ERR_ABORTED') && !message.includes('Timeout')) {
          throw error;
        }
      }
    }
    await broadcastTabs();
    return page;
  }

  function normalizeUrl(value: unknown): string {
    const trimmed = String(value || '').trim();
    if (!trimmed) return '';
    if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) return trimmed;
    if (trimmed.includes('.') && !trimmed.includes(' ')) return `https://${trimmed}`;
    return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
  }

    registerMcpImplementation(app, {
      getTabs: async () => (await tabState()).tabs,
      getPage: (tabId) => getPage(tabId === undefined ? undefined : `tab-${tabId}`),
      createTab: async () => {
        const page = await addPage('');
        return {
          tabId: Number(ensureTabId(page).slice('tab-'.length)),
          url: page.url(),
          title: await page.title(),
        };
      },
      closeTab: async (tabId) => {
        const page = getPage(`tab-${tabId}`);
        const browserContext = context;
        if (!page || !browserContext) throw new Error(`No open browser tab ${tabId}.`);
        recordAction({ tabId: ensureTabId(page), action: 'closeTab', url: page.url() });
        await page.close();
        if (browserContext.pages().length === 0) {
          const fresh = await browserContext.newPage();
          installActionRecorder(fresh);
          ensureTabId(fresh);
          await activatePage(fresh);
        } else if (activePage === page) {
          await activatePage(browserContext.pages()[0]);
        }
        await broadcastTabs();
      },
      navigate: async (inputUrl, tabId) => {
        if (!browser || !context) await startBrowser('');
        const url = normalizeUrl(inputUrl);
        if (!url) throw new Error('URL is required.');
        const page = getPage(tabId === undefined ? undefined : `tab-${tabId}`);
        if (!page) throw new Error(`No open browser tab ${tabId}.`);
        try {
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (!message.includes('ERR_ABORTED')) throw error;
        }
        await activatePage(page);
        await broadcastTabs();
        recordAction({ tabId: ensureTabId(page), action: 'goto', value: page.url(), url: page.url() });
        return {
          tabId: Number(ensureTabId(page).slice('tab-'.length)),
          url: page.url(),
          title: await page.title(),
        };
      },
    });

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      browserRunning: Boolean(browser),
      mode: 'playwright-image-stream',
      viewer: viewerMode,
      vncEnabled: String(process.env.BROWSER_VNC_ENABLED || 'true').toLowerCase() === 'true',
      engine: chromiumVersion ? `Chromium ${chromiumVersion}` : null,
    });
  });

  app.get('/browser/actions', (_req, res) => {
    res.json({ success: true, actions: actionLog });
  });

  app.post('/browser/actions/clear', (_req, res) => {
    actionLog.length = 0;
    broadcast({ type: 'actions-cleared' });
    res.json({ success: true, actions: [] });
  });

  app.get('/browser/dialogs', (_req, res) => {
    res.json({
      success: true,
      dialogs: Array.from(pendingDialogs.entries()).map(([id, pending]) => ({
        id,
        kind: pending.dialog.type(),
        message: pending.dialog.message(),
        defaultValue: pending.dialog.type() === 'prompt' ? pending.dialog.defaultValue() : null,
        tabId: ensureTabId(pending.page),
        url: pending.page.url(),
      })),
    });
  });

  app.post('/browser/dialog/respond', async (req, res) => {
    const pending = pendingDialogs.get(req.body?.id);
    if (!pending) return res.status(404).json({ success: false, error: 'Dialog not found' });
    try {
      if (req.body?.accept) {
        await pending.dialog.accept(req.body?.promptText);
      } else {
        await pending.dialog.dismiss();
      }
      pendingDialogs.delete(req.body.id);
      broadcast({ type: 'dialog-resolved', id: req.body.id });
      res.json({ success: true, id: req.body.id });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Unable to respond to dialog',
      });
    }
  });

  app.post('/browser/start', async (req, res) => {
    try {
      const url = req.body?.url || 'https://demoqa.com';
      const page = await startBrowser(url);
      recordAction({ action: 'goto', value: url, url: page.url() });
      res.json({
        success: true,
        url: page.url(),
        viewer: '/',
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Unable to start browser',
      });
    }
  });

  async function closeBrowserRuntime(): Promise<void> {
    if (browserStartPromise) await browserStartPromise;
    await stopScreencast();
    if (browserCDPSession) {
      try {
        await browserCDPSession.detach();
      } catch {}
      browserCDPSession = null;
    }
    const previousContext = context;
    const previousBrowser = browser;
    context = null;
    browser = null;
    activePage = null;
    if (previousContext) await previousContext.close();
    else if (previousBrowser) await previousBrowser.close();
  }

  app.post('/browser/stop', async (_req, res) => {
    try {
      await closeBrowserRuntime();
      await broadcastTabs();
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Unable to stop browser',
      });
    }
  });

  app.post('/browser/resize', async (req, res) => {
    const width = Number(req.body?.width);
    const height = Number(req.body?.height);
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 320 ||
      height < 240 ||
      width > 3840 ||
      height > 2160
    ) {
      return res.status(400).json({ success: false, error: 'Invalid browser dimensions' });
    }
    const viewport = browserViewport(width, height);
    if (activePage) await activePage.setViewportSize(viewport);
    res.json({ success: true, ...viewport });
  });

  app.get('/browser/tabs', async (_req, res) => {
    res.json(await tabState());
  });

  app.post('/browser/tab/new', async (req, res) => {
    try {
      const page = await addPage(normalizeUrl(req.body?.url));
      recordAction({ tabId: ensureTabId(page), action: 'newTab', value: page.url(), url: page.url() });
      res.json({
        success: true,
        id: ensureTabId(page),
        ...(await tabState()),
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Unable to create tab',
      });
    }
  });

  app.post('/browser/tab/select', async (req, res) => {
    const page = getPage(req.body?.id);
    if (!page) return res.status(404).json({ success: false, error: 'Tab not found' });
    await activatePage(page);
    recordAction({ tabId: ensureTabId(page), action: 'switchTab', url: page.url() });
    res.json({ success: true, ...(await tabState()) });
  });

  app.post('/browser/tab/close', async (req, res) => {
    const page = getPage(req.body?.id);
    if (!page) return res.status(404).json({ success: false, error: 'Tab not found' });
    const browserContext = context;
    if (!browserContext) return res.status(409).json({ success: false, error: 'Browser is not started' });

    recordAction({ tabId: ensureTabId(page), action: 'closeTab', url: page.url() });
    await page.close();
    if (browserContext.pages().length === 0) {
      const fresh = await browserContext.newPage();
      installActionRecorder(fresh);
      ensureTabId(fresh);
      activePage = fresh;
    } else if (activePage === page) {
      await activatePage(browserContext.pages()[0]);
    }
    await broadcastTabs();
    res.json({ success: true, ...(await tabState()) });
  });

  app.post('/browser/navigate', async (req, res) => {
    try {
      if (!browser || !context) await startBrowser('');
      const url = normalizeUrl(req.body?.url);
      if (!url) return res.status(400).json({ success: false, error: 'URL is required' });
      const page = getPage(req.body?.id);
      if (!page) return res.status(404).json({ success: false, error: 'Tab not found' });
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (!message.includes('ERR_ABORTED')) throw error;
      }
      await activatePage(page);
      await broadcastTabs();
      recordAction({ tabId: ensureTabId(page), action: 'goto', value: page.url(), url: page.url() });
      res.json({ success: true, url: page.url() });
    } catch (error) {
      res.status(502).json({
        success: false,
        error: error instanceof Error ? error.message : 'Navigation failed',
      });
    }
  });

  app.post('/browser/control', async (req, res) => {
    const page = activePage;
    if (!page) return res.status(409).json({ success: false, error: 'Browser is not started' });
    const action = req.body?.action;
    try {
      if (action === 'back') await page.goBack().catch((): null => null);
      else if (action === 'forward') await page.goForward().catch((): null => null);
      else if (action === 'reload') await page.reload({ waitUntil: 'domcontentloaded' });
      else return res.status(400).json({ success: false, error: 'Unknown control action' });
      await broadcastTabs();
      recordAction({ action, url: page.url() });
      res.json({ success: true, url: page.url() });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Unable to control browser',
      });
    }
  });

  wss.on('connection', (socket) => {
    socket.on('message', async (raw) => {
      let message: BrowserInputMessage;
      try {
        message = JSON.parse(raw.toString()) as BrowserInputMessage;
      } catch {
        return;
      }
      if (message.type !== 'tab-select' && message.type !== 'tab-close' &&
          message.type !== 'navigate' && message.type !== 'control' &&
          message.type !== 'resize' && message.type !== 'mouse' &&
          message.type !== 'wheel' && message.type !== 'key' &&
          message.type !== 'paste' && message.type !== 'dialog-respond') return;

      if ((!browser || !context) && message.type !== 'tab-close') {
        try {
          await startBrowser('');
        } catch (error) {
          socket.send(JSON.stringify({
            type: 'error',
            message: error instanceof Error ? error.message : 'Unable to start browser',
          }));
          return;
        }
      }

      if (message.type === 'dialog-respond') {
        const dialogId = message.id || '';
        const pending = pendingDialogs.get(dialogId);
        if (!pending) {
          socket.send(JSON.stringify({ type: 'error', message: 'Dialog not found' }));
          return;
        }
        try {
          if (message.accept) {
            await pending.dialog.accept(message.promptText);
          } else {
            await pending.dialog.dismiss();
          }
          pendingDialogs.delete(dialogId);
          broadcast({ type: 'dialog-resolved', id: dialogId });
        } catch (error) {
          socket.send(JSON.stringify({
            type: 'error',
            message: error instanceof Error ? error.message : 'Unable to respond to dialog',
          }));
        }
        return;
      }

      const page = getPage(message.tabId);
      if (!page) return;
      const browserContext = context;
      if (!browserContext) return;

      try {
        if (message.type === 'tab-select') {
          await activatePage(page);
          recordAction({ tabId: ensureTabId(page), action: 'switchTab', url: page.url() });
        } else if (message.type === 'tab-close') {
          recordAction({ tabId: ensureTabId(page), action: 'closeTab', url: page.url() });
          await page.close();
          if (browserContext.pages().length === 0) {
            const fresh = await browserContext.newPage();
            installActionRecorder(fresh);
            ensureTabId(fresh);
            await activatePage(fresh);
          } else {
            await activatePage(browserContext.pages()[0]);
          }
          await broadcastTabs();
        } else if (message.type === 'navigate') {
          await page.goto(normalizeUrl(message.url), {
            waitUntil: 'domcontentloaded',
            timeout: 30000,
          });
          await activatePage(page);
          recordAction({ tabId: ensureTabId(page), action: 'goto', value: page.url(), url: page.url() });
        } else if (message.type === 'control') {
          if (message.action === 'back') await page.goBack().catch((): null => null);
          if (message.action === 'forward') await page.goForward().catch((): null => null);
          if (message.action === 'reload') await page.reload({ waitUntil: 'domcontentloaded' });
          await activatePage(page);
          recordAction({ tabId: ensureTabId(page), action: message.action || '', url: page.url() });
        } else if (message.type === 'resize') {
          await page.setViewportSize(
            browserViewport(Number(message.width), Number(message.height)),
          );
        } else if (message.type === 'mouse') {
          const x = Number(message.x);
          const y = Number(message.y);
          const button = message.button === 'right' ? 'right'
            : message.button === 'middle' ? 'middle' : 'left';
          if (message.event === 'move') await page.mouse.move(x, y);
          if (message.event === 'down') await page.mouse.down({ button, clickCount: message.clickCount || 1 });
          if (message.event === 'up') await page.mouse.up({ button, clickCount: message.clickCount || 1 });
        } else if (message.type === 'wheel') {
          await page.mouse.move(Number(message.x), Number(message.y));
          await page.mouse.wheel(Number(message.deltaX), Number(message.deltaY));
        } else if (message.type === 'key') {
          if (message.event === 'char') await page.keyboard.insertText(String(message.text || ''));
          else if (message.event === 'down') await page.keyboard.down(String(message.key));
          else if (message.event === 'up') await page.keyboard.up(String(message.key));
        } else if (message.type === 'paste') {
          await page.keyboard.insertText(String(message.text || '').slice(0, 10000));
        }
      } catch (error) {
        socket.send(JSON.stringify({
          type: 'error',
          message: error instanceof Error ? error.message : 'Browser input failed',
        }));
      }
    });
  });

  streamTimer = setInterval(async () => {
    if (!latestFrame || wss.clients.size === 0) return;
    broadcast(latestFrame);
  }, 25);

  tabsTimer = setInterval(() => {
    if (context) broadcastTabs();
  }, 1000);

  const shutdown = (): void => {
    clearInterval(streamTimer);
    clearInterval(tabsTimer);
    for (const client of wss.clients) client.close(1001, 'Server shutting down');
    void closeBrowserRuntime()
      .catch((error: unknown) => {
        console.error('Failed to close browser during shutdown', error);
        process.exitCode = 1;
      })
      .finally(() => {
        server.close((error) => {
          if (error) {
            console.error('Failed to close HTTP server', error);
            process.exitCode = 1;
          }
        });
      });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

registerStreamImplementation();

server.listen(3001, '0.0.0.0', () => {
  console.log('Playwright image-stream browser listening on port 3001');
});
