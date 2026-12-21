import express from 'express';
import cors from 'cors';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import { WebSocketServer, WebSocket } from 'ws';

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
app.use(express.static(path.join(__dirname, 'public')));

const viewerMode = String(process.env.BROWSER_VIEWER || 'stream')
  .trim()
  .toLowerCase();

app.get('/stream', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'stream.html'));
});

app.get('/vnc', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'vnc.html'));
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(
    __dirname,
    'public',
    viewerMode === 'vnc' ? 'vnc.html' : 'stream.html'
  ));
});

app.get('/viewer-config.js', (req, res) => {
  const configured = String(process.env.BROWSER_VNC_URL || '').trim();
  const vncUrl = configured || `${req.protocol}://${req.hostname}:6080/browser.html`;
  res.type('application/javascript').send(
    `window.__BROWSER_VNC_URL__=${JSON.stringify(vncUrl)};\n` +
    `window.__BROWSER_VIEWER_MODE__=${JSON.stringify(viewerMode)};`
  );
});

let browser = null;
let context = null;
let activePage = null;
let tabSequence = 0;
let streamTimer = null;
let tabsTimer = null;
const tabIds = new WeakMap();
let chromiumVersion = null;
let cdpSession = null;
let latestFrame = null;
let frameSequence = 0;
let browserCDPSession = null;
const actionLog = [];
const pendingDialogs = new Map();
let dialogSequence = 0;

function recordAction(action) {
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

function broadcastDialog(dialog, page) {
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

function ensureTabId(page) {
  if (!tabIds.has(page)) tabIds.set(page, `tab-${++tabSequence}`);
  return tabIds.get(page);
}

function getPage(tabId) {
  if (!context) return null;
  if (tabId) {
    return context.pages().find((page) => ensureTabId(page) === tabId) || null;
  }
  return activePage;
}

async function tabState() {
  if (!context) return { tabs: [], activeTabId: null };

  const pages = context.pages();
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

function broadcast(payload) {
  const message = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(message);
  }
}

async function broadcastTabs() {
  broadcast({ type: 'tabs', ...(await tabState()) });
}

async function activatePage(page) {
  if (!page || page.isClosed()) return;
  if (activePage === page && cdpSession) {
    await broadcastTabs();
    return;
  }
  activePage = page;
  await startScreencast(page);
  await broadcastTabs();
}

async function addPage(url) {
  if (!browser || !context) await startBrowser('');
  const page = await context.newPage();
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

function installActionRecorder(page) {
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
      window.Notification = function Notification(title, options = {}) {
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
      window.Notification.permission = NativeNotification.permission;
      window.Notification.requestPermission = NativeNotification.requestPermission.bind(NativeNotification);
    }
    const selectorFor = (element) => {
      if (!element) return null;
      if (element.id) return `#${CSS.escape(element.id)}`;
      const name = element.getAttribute?.('name');
      if (name) return `${element.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`;
      const ariaLabel = element.getAttribute?.('aria-label');
      if (ariaLabel) return `${element.tagName.toLowerCase()}[aria-label="${ariaLabel.replace(/"/g, '\\"')}"]`;
      const text = (element.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      if (text && ['A', 'BUTTON', 'LABEL'].includes(element.tagName)) {
        return `${element.tagName.toLowerCase()}:has-text("${text.replace(/"/g, '\\"')}")`;
      }
      return element.tagName.toLowerCase();
    };

    const emit = (action, element, value) => {
      console.log(`__browser_action__:${JSON.stringify({
        action,
        selector: selectorFor(element),
        value: typeof value === 'undefined' ? undefined : value,
      })}`);
    };

    let inputTimer = null;
    document.addEventListener('click', (event) => {
      const element = event.target?.closest('button, a, input[type="submit"], input[type="checkbox"], input[type="radio"]');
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
      clearTimeout(inputTimer);
      inputTimer = setTimeout(() => emit('fill', element, element.value), 500);
    }, true);
  };

  page.addInitScript(actionRecorderScript);
  page.evaluate(actionRecorderScript).catch(() => {});
}

async function stopScreencast() {
  if (!cdpSession) return;
  try {
    await cdpSession.detach();
  } catch {}
  cdpSession = null;
  latestFrame = null;
}

async function activateNativeTarget(targetId) {
  if (!context) return;
  for (const page of context.pages()) {
    try {
      const pageSession = await context.newCDPSession(page);
      const info = await pageSession.send('Target.getTargetInfo');
      await pageSession.detach();
      if (info?.targetInfo?.targetId === targetId) {
        await activatePage(page);
        return;
      }
    } catch {}
  }
}

async function startScreencast(page) {
  await stopScreencast();
  cdpSession = await context.newCDPSession(page);
  const session = cdpSession;
  session.on('Page.screencastFrame', async (params) => {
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

async function startBrowser(url) {
  await stopScreencast();
  if (browserCDPSession) {
    try {
      await browserCDPSession.detach();
    } catch {}
    browserCDPSession = null;
  }
  if (context) await context.close();
  else if (browser) await browser.close();

  const profileDir = process.env.BROWSER_PROFILE_DIR ||
    path.join(__dirname, '.browser-profile');
  await fs.mkdir(profileDir, { recursive: true });
  for (const lockName of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    await fs.rm(path.join(profileDir, lockName), { force: true });
  }

  const headless = process.env.BROWSER_HEADLESS
    ? ['1', 'true', 'yes'].includes(process.env.BROWSER_HEADLESS.toLowerCase())
    : true;
  context = await chromium.launchPersistentContext(profileDir, {
    headless,
    viewport: process.env.BROWSER_HEADLESS?.toLowerCase() === 'false'
      ? { width: 1280, height: 720 }
      : { width: 1280, height: 720 },
    deviceScaleFactor: 2,
    acceptDownloads: true,
    hasTouch: false,
    permissions: ['notifications', 'geolocation', 'clipboard-read', 'clipboard-write'],
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-dev-tools',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-popup-blocking',
    ],
    ignoreDefaultArgs: ['--enable-automation'],
  });
  browser = context.browser();
  chromiumVersion = browser?.version() || null;
  if (browser && typeof browser.newBrowserCDPSession === 'function') {
    browserCDPSession = await browser.newBrowserCDPSession();
    await browserCDPSession.send('Target.setDiscoverTargets', { discover: true });
    browserCDPSession.on('Target.activatedTarget', async ({ targetInfo }) => {
      await activateNativeTarget(targetInfo?.targetId).catch(() => {});
    });
    browserCDPSession.on('Target.detachedFromTarget', async () => {
      const page = context?.pages()[0] || null;
      if (page) await activatePage(page).catch(() => {});
      await broadcastTabs();
    });
  }
  const existingPages = context.pages();
  activePage = existingPages[0] || await context.newPage();
  for (const page of existingPages) installActionRecorder(page);
  if (!existingPages.includes(activePage)) installActionRecorder(activePage);
  ensureTabId(activePage);

  context.on('page', (page) => {
    installActionRecorder(page);
    ensureTabId(page);
    broadcast({
      type: 'notification',
      notification: {
        id: `popup-${Date.now()}`,
        title: 'Browser page opened',
        body: page.url() || 'A new browser page was opened',
        tabId: ensureTabId(page),
        url: page.url(),
      },
    });
    page.on('close', async () => {
      const remaining = context?.pages().filter((item) => item !== page) || [];
      if (remaining.length > 0) {
        if (activePage === page) await activatePage(remaining[0]).catch(() => {});
      } else if (context) {
        const fresh = await context.newPage();
        installActionRecorder(fresh);
        ensureTabId(fresh);
        await activatePage(fresh).catch(() => {});
      }
      await broadcastTabs();
    });
    activatePage(page).catch(() => {});
  });

  await startScreencast(activePage);

  if (url) {
    try {
      await activePage.goto(url, {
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
  return activePage;
}

function normalizeUrl(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) return trimmed;
  if (trimmed.includes('.') && !trimmed.includes(' ')) return `https://${trimmed}`;
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}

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
    await startBrowser(url);
    recordAction({ action: 'goto', value: url, url: activePage.url() });
    res.json({
      success: true,
      url: activePage.url(),
      viewer: '/',
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unable to start browser',
    });
  }
});

app.post('/browser/stop', async (_req, res) => {
  await stopScreencast();
  if (browserCDPSession) {
    try {
      await browserCDPSession.detach();
    } catch {}
    browserCDPSession = null;
  }
  if (context) await context.close();
  else if (browser) await browser.close();
  browser = null;
  context = null;
  activePage = null;
  await broadcastTabs();
  res.json({ success: true });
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
  if (activePage) await activePage.setViewportSize({ width, height });
  res.json({ success: true, width, height });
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
    res.status(500).json({ success: false, error: error.message });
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

  recordAction({ tabId: ensureTabId(page), action: 'closeTab', url: page.url() });
  await page.close();
  if (!context || context.pages().length === 0) {
    const fresh = await context.newPage();
    installActionRecorder(fresh);
    ensureTabId(fresh);
    activePage = fresh;
  } else if (activePage === page) {
    await activatePage(context.pages()[0]);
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
  if (!activePage) return res.status(409).json({ success: false, error: 'Browser is not started' });
  const action = req.body?.action;
  try {
    if (action === 'back') await activePage.goBack().catch(() => null);
    else if (action === 'forward') await activePage.goForward().catch(() => null);
    else if (action === 'reload') await activePage.reload({ waitUntil: 'domcontentloaded' });
    else return res.status(400).json({ success: false, error: 'Unknown control action' });
    await broadcastTabs();
    recordAction({ action, url: activePage.url() });
    res.json({ success: true, url: activePage.url() });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

wss.on('connection', (socket) => {
  socket.on('message', async (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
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
      const pending = pendingDialogs.get(message.id);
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
        pendingDialogs.delete(message.id);
        broadcast({ type: 'dialog-resolved', id: message.id });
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

    try {
      if (message.type === 'tab-select') {
        await activatePage(page);
        recordAction({ tabId: ensureTabId(page), action: 'switchTab', url: page.url() });
      } else if (message.type === 'tab-close') {
        recordAction({ tabId: ensureTabId(page), action: 'closeTab', url: page.url() });
        await page.close();
        if (!context || context.pages().length === 0) {
          const fresh = await context.newPage();
          installActionRecorder(fresh);
          ensureTabId(fresh);
          await activatePage(fresh);
        } else {
          await activatePage(context.pages()[0]);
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
        if (message.action === 'back') await page.goBack().catch(() => null);
        if (message.action === 'forward') await page.goForward().catch(() => null);
        if (message.action === 'reload') await page.reload({ waitUntil: 'domcontentloaded' });
        await activatePage(page);
        recordAction({ tabId: ensureTabId(page), action: message.action, url: page.url() });
      } else if (message.type === 'resize') {
        await page.setViewportSize({
          width: Math.max(320, Math.min(3840, Math.round(message.width))),
          height: Math.max(240, Math.min(2160, Math.round(message.height))),
        });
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

server.listen(3001, '0.0.0.0', () => {
  console.log('Playwright image-stream browser listening on port 3001');
});
