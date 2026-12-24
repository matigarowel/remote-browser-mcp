import express, { type Express } from 'express';
import cors from 'cors';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
import { registerMcpImplementation } from './browser-core/mcp.js';
import { getLayaStreamPage, registerLayaMcpImplementation } from './laya-mcp.js';
import { initializeBrowserPage } from './browser-mcp-tools.js';
import {
  buildElementSuggestions,
  type PageElementSuggestion,
} from './element-suggestions.js';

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

type ActionSource = 'mcp' | 'manual';

interface ActionInput {
  action: string;
  source?: ActionSource;
  tabId?: string | null;
  url?: string;
  selector?: string | null;
  value?: unknown;
}

interface BrowserAction extends ActionInput {
  id: number;
  timestamp: string;
  source: ActionSource;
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

function trackElementSuggestionsScript(): void {
  const prefix = '__browser_element_suggestions__:';
  const trackedWindow = window as Window & {
    __browserElementSuggestions?: PageElementSuggestion[];
    __browserElementSuggestionsInstalled?: boolean;
  };
  if (trackedWindow.__browserElementSuggestionsInstalled) return;
  trackedWindow.__browserElementSuggestionsInstalled = true;

  const collect = (): PageElementSuggestion[] => {
    const candidates = Array.from(
      document.querySelectorAll<HTMLElement>(
        'input, textarea, select, button, [role="button"], a[href]',
      ),
    );
    const suggestions: PageElementSuggestion[] = [];
    const seen = new Set<string>();

    for (const element of candidates) {
      if (
        element.closest('[hidden], [aria-hidden="true"]') ||
        element.matches(':disabled, [aria-disabled="true"]')
      ) {
        continue;
      }

      const style = window.getComputedStyle(element);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.opacity === '0' ||
        element.getClientRects().length === 0
      ) {
        continue;
      }

      const isInput = element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement ||
        element instanceof HTMLSelectElement;
      const isButtonInput = element instanceof HTMLInputElement &&
        ['button', 'submit', 'reset', 'image'].includes(element.type.toLowerCase());
      if (element instanceof HTMLInputElement &&
          ['hidden', 'image'].includes(element.type.toLowerCase())) {
        if (element.type.toLowerCase() === 'hidden') continue;
      }

      const labels = element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement ||
        element instanceof HTMLSelectElement
        ? Array.from(element.labels || [])
          .map((label) => label.innerText || label.textContent || '')
          .join(' ')
        : '';
      const labelledBy = (element.getAttribute('aria-labelledby') || '')
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || '')
        .join(' ');
      const buttonText = isButtonInput && element instanceof HTMLInputElement
        ? element.value
        : isInput
          ? ''
          : element.innerText || element.textContent || '';
      const name = (
        element.getAttribute('aria-label') ||
        labelledBy ||
        labels ||
        element.getAttribute('placeholder') ||
        element.getAttribute('title') ||
        element.getAttribute('name') ||
        element.id ||
        buttonText
      ).trim().replace(/\s+/g, ' ').slice(0, 150);
      if (!name) continue;

      const type = isInput && !isButtonInput ? 'input' : 'button';
      const key = `${type}:${name.toLocaleLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      suggestions.push({ name, type });
      if (suggestions.length >= 250) break;
    }

    return suggestions;
  };

  let lastPublished = '';
  let publishTimer: number | undefined;
  const publish = (): void => {
    const suggestions = collect();
    trackedWindow.__browserElementSuggestions = suggestions;
    const serialized = JSON.stringify(suggestions);
    if (serialized === lastPublished) return;
    lastPublished = serialized;
    console.log(`${prefix}${serialized}`);
  };
  const schedulePublish = (): void => {
    if (publishTimer !== undefined) window.clearTimeout(publishTimer);
    publishTimer = window.setTimeout(publish, 100);
  };

  new MutationObserver(schedulePublish).observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: [
      'aria-label',
      'aria-labelledby',
      'aria-disabled',
      'class',
      'disabled',
      'hidden',
      'id',
      'name',
      'placeholder',
      'role',
      'style',
      'title',
      'type',
    ],
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', publish, { once: true });
  } else {
    publish();
  }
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
  const pageElementSuggestions = new WeakMap<Page, PageElementSuggestion[]>();
  let chromiumVersion: string | null = null;
  let cdpSession: CDPSession | null = null;
  let latestFrame: BrowserFrame | null = null;
  let frameSequence = 0;
  let browserCDPSession: CDPSession | null = null;
  const actionLog: BrowserAction[] = [];
  const secretValuesByPage = new WeakMap<Page, Set<string>>();
  const pendingDialogs = new Map<string, {
    dialog: Dialog;
    page: Page;
    source: ActionSource;
    resolvedBy?: ActionSource;
  }>();
  const lastDialogs = new Map<number, {
    status: 'opened' | 'handled';
    kind: string;
    message: string;
    defaultValue: string | null;
    url: string;
    source: ActionSource;
    action?: 'accept' | 'dismiss';
  }>();
  const actionSources = new WeakMap<Page, ActionSource>();
  const actionSourceTimers = new WeakMap<Page, ReturnType<typeof setTimeout>>();
  const actionSourceRestoreValues = new WeakMap<Page, ActionSource | null>();
  let dialogSequence = 0;
  let dialogMode: 'accept' | 'dismiss' | null = null;
  const screenshotsDir = path.join(__dirname, 'screenshots');
  const recordingsDir = path.join(__dirname, 'recordings');
  let activeRecording: {
    id: string;
    tabId: string;
    child: ReturnType<typeof spawn>;
    timer: ReturnType<typeof setInterval>;
    completion: Promise<void>;
  } | null = null;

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

  function redactForPage(value: string, page: Page | null): string {
    if (!page) return value;
    const secrets = Array.from(secretValuesByPage.get(page) || []).sort((left, right) => right.length - left.length);
    return secrets.reduce((result, secret) => (
      secret ? result.split(secret).join('<secret>') : result
    ), value);
  }

  function recordAction(action: ActionInput): BrowserAction {
    const tabId = action.tabId || (activePage ? ensureTabId(activePage) : null);
    const page = tabId ? getPage(tabId) : activePage;
    const url = action.url || (activePage && !activePage.isClosed() ? activePage.url() : '');
    const entry = {
      id: actionLog.length + 1,
      timestamp: new Date().toISOString(),
      source: action.source || 'manual',
      tabId,
      url: redactForPage(url, page),
      action: action.action,
      selector: action.selector ? redactForPage(action.selector, page) : null,
      value: typeof action.value === 'string'
        ? redactForPage(action.value, page)
        : action.value,
    };
    actionLog.push(entry);
    if (actionLog.length > 1000) actionLog.shift();
    const socketAction: ActionInput = {
      action: entry.action,
      source: entry.source,
      tabId: entry.tabId,
      url: entry.url,
      selector: entry.selector,
    };
    if (typeof entry.value !== 'undefined') socketAction.value = entry.value;
    broadcast({ type: 'action', action: socketAction });
    return entry;
  }

  async function withActionSource<T>(
    page: Page,
    source: ActionSource,
    action: () => Promise<T>,
    retainForMs = 0,
  ): Promise<T> {
    const previousTimer = actionSourceTimers.get(page);
    const hadPendingTimer = Boolean(previousTimer);
    const previous = hadPendingTimer
      ? actionSourceRestoreValues.get(page) || undefined
      : actionSources.get(page);
    if (previousTimer) clearTimeout(previousTimer);
    actionSourceTimers.delete(page);
    actionSourceRestoreValues.delete(page);
    actionSources.set(page, source);
    try {
      return await action();
    } finally {
      const retention = retainForMs || (hadPendingTimer ? 600 : 0);
      if (retention > 0) {
        actionSourceRestoreValues.set(page, previous || null);
        const timer = setTimeout(() => {
          if (actionSourceTimers.get(page) !== timer) return;
          actionSourceTimers.delete(page);
          const restoreValue = actionSourceRestoreValues.get(page);
          actionSourceRestoreValues.delete(page);
          if (restoreValue) actionSources.set(page, restoreValue);
          else actionSources.delete(page);
        }, retention);
        actionSourceTimers.set(page, timer);
      } else if (previous) {
        actionSources.set(page, previous);
      } else {
        actionSources.delete(page);
      }
    }
  }

  function broadcastDialog(dialog: Dialog, page: Page): string {
    const id = `dialog-${++dialogSequence}`;
    const source = actionSources.get(page) || 'manual';
    const tabId = Number(ensureTabId(page).slice('tab-'.length));
    pendingDialogs.set(id, { dialog, page, source });
    lastDialogs.set(tabId, {
      status: 'opened',
      kind: dialog.type(),
      message: redactForPage(dialog.message(), page),
      defaultValue: dialog.type() === 'prompt' ? redactForPage(dialog.defaultValue(), page) : null,
      url: redactForPage(page.url(), page),
      source,
    });
    broadcast({
      type: 'dialog',
      dialog: {
        id,
        kind: dialog.type(),
        message: redactForPage(dialog.message(), page),
        defaultValue: dialog.type() === 'prompt' ? redactForPage(dialog.defaultValue(), page) : null,
        tabId: ensureTabId(page),
        url: redactForPage(page.url(), page),
        source,
      },
    });
    recordAction({
      tabId: ensureTabId(page),
      action: 'dialog',
      source,
      value: dialog.type(),
      url: page.url(),
    });
    return id;
  }

  function finishDialog(
    dialogId: string,
    action: 'accept' | 'dismiss',
    source?: ActionSource,
  ): void {
    const pending = pendingDialogs.get(dialogId);
    if (!pending) return;
    pendingDialogs.delete(dialogId);
    const resolvedBy = source || pending.resolvedBy || 'manual';
    const tabId = Number(ensureTabId(pending.page).slice('tab-'.length));
    const previous = lastDialogs.get(tabId);
    if (previous) {
      lastDialogs.set(tabId, {
        ...previous,
        status: 'handled',
        action,
        source: resolvedBy,
        url: redactForPage(pending.page.url(), pending.page),
      });
    }
    recordAction({
      tabId: ensureTabId(pending.page),
      action: action === 'accept' ? 'dialog_accept' : 'dialog_dismiss',
      source: resolvedBy,
      value: pending.dialog.type(),
      url: pending.page.url(),
    });
    broadcast({ type: 'dialog-resolved', id: dialogId, source: resolvedBy });
  }

  async function respondToDialog(
    dialogId: string,
    action: 'accept' | 'dismiss',
    promptText?: string,
    source: ActionSource = 'manual',
  ): Promise<{ tabId: string; kind: string }> {
    const pending = pendingDialogs.get(dialogId);
    if (!pending) throw new Error('Dialog not found');
    const kind = pending.dialog.type();
    const tabId = ensureTabId(pending.page);
    pending.resolvedBy = source;
    if (action === 'accept') await pending.dialog.accept(promptText);
    else await pending.dialog.dismiss();
    finishDialog(dialogId, action, source);
    return { tabId, kind };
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

  function isPageElementSuggestion(value: unknown): value is PageElementSuggestion {
    if (typeof value !== 'object' || value === null || !('name' in value) || !('type' in value)) {
      return false;
    }
    return typeof value.name === 'string' &&
      value.name.trim().length > 0 &&
      (value.type === 'input' || value.type === 'button');
  }

  async function getPageElementSuggestions(page: Page): Promise<PageElementSuggestion[]> {
    const cached = pageElementSuggestions.get(page);
    if (cached) return cached;

    const suggestions: unknown = await page.evaluate(() => {
      const trackedWindow = window as Window & {
        __browserElementSuggestions?: PageElementSuggestion[];
      };
      return trackedWindow.__browserElementSuggestions || [];
    });
    if (!Array.isArray(suggestions) || !suggestions.every(isPageElementSuggestion)) {
      throw new Error('The active page returned invalid element suggestions');
    }
    pageElementSuggestions.set(page, suggestions);
    return suggestions;
  }

  function broadcastSuggestions(page: Page): void {
    if (page.isClosed()) return;
    broadcast({
      type: 'suggestion',
      tabId: ensureTabId(page),
      suggestions: buildElementSuggestions(
        pageElementSuggestions.get(page) || [],
        context?.pages().length || 0,
      ),
    });
  }

  async function sendInitialSocketState(socket: WebSocket): Promise<void> {
    try {
      const tabs = await tabState();
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: 'tabs', ...tabs }));

      const page = activePage && !activePage.isClosed() ? activePage : null;
      const pageElements = page ? await getPageElementSuggestions(page) : [];
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({
        type: 'suggestion',
        tabId: page ? ensureTabId(page) : null,
        suggestions: buildElementSuggestions(
          pageElements,
          context?.pages().length || 0,
        ),
      }));
    } catch (error) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: 'error',
          message: error instanceof Error ? error.message : 'Unable to send initial suggestions',
        }));
      }
    }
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
      broadcastSuggestions(page);
      return;
    }
    activePage = page;
    const activeFile = process.env.REMOTE_BROWSER_ACTIVE_FILE || '/tmp/remote-browser-active.json';
    await fs.writeFile(activeFile, JSON.stringify({ url: page.url(), tabId: ensureTabId(page) }), 'utf8').catch(() => {});
    await startScreencast(page);
    await broadcastTabs();
    broadcastSuggestions(page);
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
    initializeBrowserPage(page);
    page.on('dialog', (dialog) => {
      const dialogId = broadcastDialog(dialog, page);
      if (dialogMode) {
        void respondToDialog(dialogId, dialogMode, undefined, 'mcp').catch((error: unknown) => {
          console.error('Failed to apply automatic browser dialog action', error);
        });
      }
    });
    page.on('console', (message) => {
      const text = message.text();
      const elementSuggestionPrefix = '__browser_element_suggestions__:';
      if (text.startsWith(elementSuggestionPrefix)) {
        try {
          const suggestions: unknown = JSON.parse(text.slice(elementSuggestionPrefix.length));
          if (Array.isArray(suggestions) && suggestions.every(isPageElementSuggestion)) {
            pageElementSuggestions.set(page, suggestions);
            broadcastSuggestions(page);
          }
        } catch (error) {
          console.error('Failed to read browser element suggestions', error);
        }
        return;
      }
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
          source: actionSources.get(page) || 'manual',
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
    page.addInitScript(trackElementSuggestionsScript);
    page.evaluate(trackElementSuggestionsScript).catch((error: unknown) => {
      if (!page.isClosed()) {
        console.error('Failed to install browser element suggestion tracker', error);
      }
    });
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
    const browserContext = page.context();
    if (!browserContext) throw new Error('Browser context is not started');
    cdpSession = await browserContext.newCDPSession(page);
    const session = cdpSession;
    await session.send('Page.enable');
    session.on(
      'Page.javascriptDialogClosed',
      (event: { result: boolean }) => {
        const pending = Array.from(pendingDialogs.entries()).find(
          ([, value]) => value.page === page,
        );
        if (pending) finishDialog(pending[0], event.result ? 'accept' : 'dismiss');
      },
    );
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

  async function captureScreenshot(
    tabId: number,
    fullPage = false,
  ): Promise<{ url: string; image: Buffer }> {
    const page = getPage(`tab-${tabId}`);
    if (!page || page.isClosed()) throw new Error(`No open browser tab ${tabId}.`);
    const image = await page.screenshot({ type: 'png', fullPage });
    await fs.mkdir(screenshotsDir, { recursive: true });
    const id = randomUUID();
    await fs.writeFile(path.join(screenshotsDir, `${id}.png`), image);
    return { url: `/screenshots/${id}.png`, image };
  }

  async function recordVideo(
    action: 'start' | 'stop',
    requestedTabId?: number,
  ): Promise<{ recordingId: string; url?: string }> {
    if (action === 'start') {
      if (activeRecording) throw new Error('A browser video recording is already active.');
      const page = getPage(
        requestedTabId === undefined ? undefined : `tab-${requestedTabId}`,
      );
      if (!page || page.isClosed()) throw new Error('No open browser tab to record.');
      await activatePage(page);
      await fs.mkdir(recordingsDir, { recursive: true });

      const id = randomUUID();
      const outputPath = path.join(recordingsDir, `${id}.mp4`);
      const child = spawn('ffmpeg', [
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 'image2pipe',
        '-framerate', '10',
        '-vcodec', 'mjpeg',
        '-i', 'pipe:0',
        '-an',
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        '-y', outputPath,
      ], { stdio: ['pipe', 'ignore', 'pipe'] });

      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString()}`.slice(-2000);
      });
      const started = new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      const completion = new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
        });
      });
      void completion.catch(() => {});

      try {
        await started;
      } catch (error) {
        throw new Error(
          `Unable to start ffmpeg for video recording: ${
            error instanceof Error ? error.message : 'unknown process error'
          }`,
        );
      }

      const tabId = ensureTabId(page);
      const timer = setInterval(() => {
        const input = child.stdin;
        if (!latestFrame || !input || input.destroyed || input.writableNeedDrain) return;
        input.write(Buffer.from(latestFrame.data, 'base64'));
      }, 100);
      activeRecording = { id, tabId, child, timer, completion };
      recordAction({
        tabId,
        action: 'record_video_start',
        source: 'mcp',
        value: id,
        url: page.url(),
      });
      return { recordingId: id };
    }

    const recording = activeRecording;
    if (!recording) throw new Error('No browser video recording is active.');
    if (requestedTabId !== undefined && recording.tabId !== `tab-${requestedTabId}`) {
      throw new Error(`The active recording belongs to tab ${recording.tabId}.`);
    }
    activeRecording = null;
    clearInterval(recording.timer);
    recording.child.stdin?.end();
    await recording.completion;
    recordAction({
      tabId: recording.tabId,
      action: 'record_video_stop',
      source: 'mcp',
      value: recording.id,
    });
    return { recordingId: recording.id, url: `/recordings/${recording.id}` };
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
    const preferencesPath = path.join(profileDir, 'Default', 'Preferences');
    try {
      await fs.mkdir(path.dirname(preferencesPath), { recursive: true });
      let preferences: Record<string, unknown> = {};
      try {
        preferences = JSON.parse(await fs.readFile(preferencesPath, 'utf8')) as Record<string, unknown>;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
      preferences.exit_type = 'Normal';
      preferences.exited_cleanly = true;
      await fs.writeFile(preferencesPath, `${JSON.stringify(preferences)}\n`, 'utf8');
    } catch (error) {
      console.warn('Unable to normalize Chromium restore preferences:', error);
    }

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
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=9222',
        '--hide-crash-restore-bubble',
        '--disable-session-crashed-bubble',
        '--disable-features=InfiniteSessionRestore,SessionRestoreInfobar',
        '--disable-blink-features=AutomationControlled',
        '--disable-dev-tools',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-popup-blocking',
      ],
      ignoreDefaultArgs: ['--enable-automation', '--restore-last-session'],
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
        if (activePage && !activePage.isClosed()) broadcastSuggestions(activePage);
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
        const tabId = ensureTabId(page);
        recordAction({
          tabId,
          action: 'newTab',
          source: 'mcp',
          value: page.url(),
          url: page.url(),
        });
        return {
          tabId: Number(tabId.slice('tab-'.length)),
          url: page.url(),
          title: await page.title(),
        };
      },
      recordAction: ({ tabId, action, selector }) => {
        const page = getPage(`tab-${tabId}`);
        if (!page || page.isClosed()) return;
        recordAction({
          tabId: ensureTabId(page),
          action,
          source: 'mcp',
          selector,
          url: page.url(),
        });
      },
      withActionSource: async (tabId, source, action, retainForMs) => {
        const page = getPage(`tab-${tabId}`);
        if (!page || page.isClosed()) throw new Error(`No open browser tab ${tabId}.`);
        return withActionSource(page, source, action, retainForMs);
      },
      handleDialog: async (tabId, action, promptText) => {
        const page = getPage(`tab-${tabId}`);
        if (!page || page.isClosed()) throw new Error(`No open browser tab ${tabId}.`);
        const pending = Array.from(pendingDialogs.entries()).find(
          ([, value]) => value.page === page,
        );
        if (!pending) throw new Error(`No open browser dialog on tab ${tabId}.`);
        await respondToDialog(pending[0], action, promptText, 'mcp');
      },
      setDialogMode: (mode) => {
        dialogMode = mode;
      },
      getLastDialog: (tabId) => lastDialogs.get(tabId) || null,
      setSecretValues: (tabId, values) => {
        const page = getPage(`tab-${tabId}`);
        if (!page) return;
        const secrets = secretValuesByPage.get(page) || new Set<string>();
        for (const value of values) if (value) secrets.add(value);
        secretValuesByPage.set(page, secrets);
      },
      recordVideo,
      notifySuggestions: (tabId) => {
        const page = getPage(`tab-${tabId}`);
        if (page && !page.isClosed()) broadcastSuggestions(page);
      },
      closeTab: async (tabId) => {
        const page = getPage(`tab-${tabId}`);
        const browserContext = context;
        if (!page || !browserContext) throw new Error(`No open browser tab ${tabId}.`);
        recordAction({
          tabId: ensureTabId(page),
          action: 'closeTab',
          source: 'mcp',
          url: page.url(),
        });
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
        let responseStatus: number | undefined;
        try {
          const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
          responseStatus = response?.status();
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (!message.includes('ERR_ABORTED')) throw error;
        }
        await activatePage(page);
        await broadcastTabs();
        let pageState = responseStatus === 401 || responseStatus === 403
          ? 'blocked_denied'
          : responseStatus === 429
            ? 'rate_limited'
            : responseStatus !== undefined && responseStatus >= 500
              ? 'server_error'
              : 'ok';
        if (pageState === 'ok') {
          try {
            const content = `${page.url()} ${await page.title()} ${await page.locator('body').innerText()}`.toLowerCase();
            if (/captcha|verify you are human|unusual traffic|security challenge|bot detection/.test(content)) {
              pageState = 'blocked_challenge';
            }
          } catch {
            pageState = 'unknown';
          }
        }
        recordAction({
          tabId: ensureTabId(page),
          action: 'goto',
          source: 'mcp',
          value: page.url(),
          url: page.url(),
        });
        return {
          tabId: Number(ensureTabId(page).slice('tab-'.length)),
          url: page.url(),
          title: await page.title(),
          page_state: pageState,
        };
      },
        captureScreenshot,
      });

  registerLayaMcpImplementation(
    app,
    wss,
    async () => {
      const layaPage = await getLayaStreamPage();
      if (!layaPage) return;
      await startScreencast(layaPage);
    },
    async () => {
      await startBrowser('');
      await broadcastTabs();
      for (let attempt = 0; attempt < 30; attempt++) {
        try {
          const response = await fetch('http://127.0.0.1:9222/json/version');
          if (response.ok) return;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('Browser CDP endpoint did not become ready.');
    },
  );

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

  app.get('/recordings/:id', (req, res) => {
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid recording id' });
    }
    res.sendFile(path.join(recordingsDir, `${req.params.id}.mp4`), (error) => {
      if (error && !res.headersSent) {
        const statusCode = 'statusCode' in error &&
          typeof error.statusCode === 'number' ? error.statusCode : 500;
        res.status(statusCode === 404 ? 404 : 500).json({
          success: false,
          error: statusCode === 404 ? 'Recording not found' : 'Unable to send recording',
        });
      }
    });
  });

  app.get('/screenshots/:id.png', (req, res) => {
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid screenshot id' });
    }
    res.sendFile(path.join(screenshotsDir, `${req.params.id}.png`), (error) => {
      if (error && !res.headersSent) {
        const statusCode = 'statusCode' in error &&
          typeof error.statusCode === 'number' ? error.statusCode : 500;
        res.status(statusCode === 404 ? 404 : 500).json({
          success: false,
          error: statusCode === 404 ? 'Screenshot not found' : 'Unable to send screenshot',
        });
      }
    });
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
        message: redactForPage(pending.dialog.message(), pending.page),
        defaultValue: pending.dialog.type() === 'prompt'
          ? redactForPage(pending.dialog.defaultValue(), pending.page)
          : null,
        tabId: ensureTabId(pending.page),
        url: redactForPage(pending.page.url(), pending.page),
        source: pending.source,
      })),
    });
  });

  app.post('/browser/dialog/respond', async (req, res) => {
    try {
      const { tabId, kind } = await respondToDialog(
        req.body?.id,
        req.body?.accept ? 'accept' : 'dismiss',
        req.body?.promptText,
      );
      res.json({
        success: true,
        id: req.body?.id,
        tabId,
        action: req.body?.accept ? 'dialog_accept' : 'dialog_dismiss',
        kind,
      });
    } catch (error) {
      res.status(error instanceof Error && error.message === 'Dialog not found' ? 404 : 500).json({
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
    if (activeRecording) {
      try {
        await recordVideo('stop');
      } catch (error) {
        console.error('Failed to finish browser video recording during shutdown', error);
      }
    }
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

  app.get('/get-list-of-element', async (req, res) => {
    const requestedTabId = req.query.tabId;
    const query = req.query.q;
    if (
      (typeof requestedTabId !== 'undefined' && typeof requestedTabId !== 'string') ||
      (typeof query !== 'undefined' && typeof query !== 'string')
    ) {
      return res.status(400).json({ success: false, error: 'Invalid query parameters' });
    }

    const page = getPage(requestedTabId);
    if (requestedTabId && !page) {
      return res.status(404).json({ success: false, error: 'Tab not found' });
    }

    try {
      const pageElements: PageElementSuggestion[] = page && !page.isClosed()
        ? [...await getPageElementSuggestions(page)]
        : [];
      const pages = context?.pages() || [];
      if (page && !page.isClosed()) broadcastSuggestions(page);
      res.json(
        buildElementSuggestions(
          pageElements,
          pages.length,
          typeof query === 'string' ? query : '',
        ),
      );
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Unable to list page elements',
      });
    }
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
    void sendInitialSocketState(socket);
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
        try {
          await respondToDialog(
            dialogId,
            message.accept ? 'accept' : 'dismiss',
            message.promptText,
          );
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
          if (message.event === 'down') {
            await page.mouse.down({ button, clickCount: message.clickCount || 1 });
            recordAction({
              tabId: ensureTabId(page),
              action: button === 'right' ? 'right_click' : button === 'middle' ? 'middle_click' : 'click',
              url: page.url(),
              value: { x, y },
            });
          }
          if (message.event === 'up') await page.mouse.up({ button, clickCount: message.clickCount || 1 });
        } else if (message.type === 'wheel') {
          await page.mouse.move(Number(message.x), Number(message.y));
          await page.mouse.wheel(Number(message.deltaX), Number(message.deltaY));
          recordAction({
            tabId: ensureTabId(page),
            action: 'scroll',
            url: page.url(),
            value: { x: Number(message.x), y: Number(message.y), deltaX: Number(message.deltaX), deltaY: Number(message.deltaY) },
          });
        } else if (message.type === 'key') {
          if (message.event === 'char') {
            await page.keyboard.insertText(String(message.text || ''));
            recordAction({
              tabId: ensureTabId(page),
              action: 'fill',
              url: page.url(),
              value: String(message.text || ''),
            });
          }
          else if (message.event === 'down') await page.keyboard.down(String(message.key));
          else if (message.event === 'up') await page.keyboard.up(String(message.key));
        } else if (message.type === 'paste') {
          await page.keyboard.insertText(String(message.text || '').slice(0, 10000));
          recordAction({
            tabId: ensureTabId(page),
            action: 'fill',
            url: page.url(),
            value: String(message.text || '').slice(0, 10000),
          });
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

  void startBrowser('').catch((error: unknown) => {
    console.error('Unable to launch browser at startup:', error);
  });
}

registerStreamImplementation();

server.listen(3001, '0.0.0.0', () => {
  console.log('Playwright image-stream browser listening on port 3001');
});
