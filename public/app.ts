declare global {
  interface Window {
    __browserActions: unknown[];
  }
}

interface BrowserTab {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

interface BrowserDialog {
  id: string;
  kind: string;
  message: string;
  defaultValue?: string | null;
  source?: 'mcp' | 'manual';
}

interface BrowserSuggestion {
  name: string;
  type: string;
}

interface BrowserMessage {
  type: string;
  tabId?: string | null;
  w?: number;
  h?: number;
  data?: string;
  tabs?: BrowserTab[];
  activeTabId?: string | null;
  message?: string;
  action?: unknown;
  dialog?: BrowserDialog;
  id?: string;
  notification?: { title: string; body: string };
  suggestions?: BrowserSuggestion[];
}

function getElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing browser viewer element: ${id}`);
  return element as T;
}

const canvas = getElement<HTMLCanvasElement>('screen');
const address = getElement<HTMLInputElement>('address');
const status = getElement<HTMLElement>('status');
const tabList = getElement<HTMLElement>('tab-list');
const sessionState = getElement<HTMLElement>('session-state');
const connectionLabel = getElement<HTMLElement>('connection-label');
const ctx = canvas.getContext('2d');
if (!ctx) throw new Error('Unable to initialize browser viewer canvas');

let ws: WebSocket | undefined;
let activeTabId: string | null = null;
let frameWidth = 1280;
let frameHeight = 720;
let reconnectDelay = 500;
let lastResizeSent = '';
let paintSequence = 0;
let paintedSequence = 0;
let activeDialogId: string | null = null;

function showToast(title: string, body: string): void {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const toast = document.createElement('div');
  toast.className = 'browser-toast';
  const heading = document.createElement('strong');
  heading.textContent = title;
  const text = document.createElement('div');
  text.textContent = body;
  toast.append(heading, text);
  stack.append(toast);
  setTimeout(() => toast.remove(), 6000);
}

function showDialog(dialog: BrowserDialog): void {
  activeDialogId = dialog.id;
  getElement<HTMLElement>('dialog-kind').textContent =
    dialog.kind === 'confirm' ? 'Confirmation'
      : dialog.kind === 'prompt' ? 'Prompt'
      : dialog.kind === 'beforeunload' ? 'Leave page'
      : 'Browser alert';
  getElement<HTMLElement>('dialog-message').textContent = dialog.message || '';
  const prompt = getElement<HTMLInputElement>('dialog-prompt');
  prompt.style.display = dialog.kind === 'prompt' ? 'block' : 'none';
  prompt.value = dialog.defaultValue || '';
  getElement<HTMLElement>('dialog-modal').classList.add('open');
  if (dialog.kind === 'prompt') prompt.focus();
}

function respondToDialog(accept: boolean): void {
  if (!activeDialogId) return;
  const promptText = getElement<HTMLInputElement>('dialog-prompt').value;
  wsSend({
    type: 'dialog-respond',
    id: activeDialogId,
    accept,
    promptText,
  });
}
window.__browserActions = [];

function send(payload: Record<string, unknown>): void {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ ...payload, tabId: activeTabId }));
  }
}

function connect(): void {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${protocol}//${location.host}/stream`);
  status.textContent = 'Connecting...';

  ws.onopen = () => {
    reconnectDelay = 500;
    status.textContent = 'Live';
    sessionState.classList.add('live');
    connectionLabel.textContent = 'Connected';
    pushSize();
    fetch('/browser/dialogs')
      .then((response) => response.json())
      .then((result) => {
        for (const dialog of result.dialogs || []) showDialog(dialog);
      })
      .catch(() => {});
  };

  ws.onmessage = (event) => {
    const message = JSON.parse(event.data) as BrowserMessage;
    if (message.type === 'frame') {
      activeTabId = message.tabId || null;
      frameWidth = message.w || 1280;
      frameHeight = message.h || 720;
      const sequence = ++paintSequence;
      paintFrame(message.data || '', sequence);
    } else if (message.type === 'tabs') {
      renderTabs(message.tabs || [], message.activeTabId || null);
    } else if (message.type === 'error') {
      status.textContent = message.message || '';
    } else if (message.type === 'action') {
      window.__browserActions.push(message.action);
      window.dispatchEvent(new CustomEvent('browser-action', { detail: message.action }));
    } else if (message.type === 'suggestion') {
      window.dispatchEvent(new CustomEvent('browser-suggestion', {
        detail: {
          tabId: message.tabId || null,
          suggestions: message.suggestions || [],
        },
      }));
    } else if (message.type === 'actions-cleared') {
      window.__browserActions = [];
    } else if (message.type === 'dialog') {
      if (message.dialog) showDialog(message.dialog);
    } else if (message.type === 'dialog-resolved') {
      if (activeDialogId === message.id) {
        activeDialogId = null;
        getElement<HTMLElement>('dialog-modal').classList.remove('open');
      }
    } else if (message.type === 'notification') {
      if (message.notification) {
        showToast(message.notification.title, message.notification.body);
      }
    }
  };

  ws.onclose = () => {
    status.textContent = 'Reconnecting...';
    sessionState.classList.remove('live');
    connectionLabel.textContent = 'Reconnecting';
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10000);
  };
}

function renderTabs(tabs: BrowserTab[], activeId: string | null): void {
  activeTabId = activeId;
  tabList.replaceChildren();
  for (const tab of tabs) {
    const element = document.createElement('div');
    element.className = `tab${tab.active ? ' active' : ''}`;
    element.dataset.id = tab.id;

    const title = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = tab.title;
    element.append(title);

    const close = document.createElement('button');
    close.className = 'tab-close';
    close.textContent = '\u00d7';
    close.title = 'Close tab';
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      wsSend({ type: 'tab-close', tabId: tab.id });
    });
    element.append(close);

    element.addEventListener('click', () => {
      activeTabId = tab.id;
      wsSend({ type: 'tab-select', tabId: tab.id });
    });
    tabList.append(element);
  }
  const active = tabs.find((tab) => tab.active);
  if (active && document.activeElement !== address) {
    address.value = active.url;
  }
}

function wsSend(payload: Record<string, unknown>): void {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function base64ToBlob(base64: string, type = 'image/jpeg'): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type });
}

async function paintFrame(base64: string, sequence: number): Promise<void> {
  try {
    if (!ctx) throw new Error('Browser viewer canvas is unavailable');
    let bitmap: ImageBitmap | HTMLImageElement;
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(base64ToBlob(base64));
    } else {
      const image = new Image();
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = reject;
        image.src = `data:image/jpeg;base64,${base64}`;
      });
      bitmap = image;
    }

    if (sequence < paintedSequence) {
      if ('close' in bitmap) bitmap.close();
      return;
    }
    paintedSequence = sequence;
    if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
    if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0);
    if ('close' in bitmap) bitmap.close();
  } catch {}
}

function pushSize(): void {
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 320 || rect.height < 240) return;
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  const key = `${width}x${height}`;
  if (key === lastResizeSent) return;
  lastResizeSent = key;
  send({ type: 'resize', width, height });
}

function remote(event: MouseEvent): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect();
  const scale = Math.min(rect.width / frameWidth, rect.height / frameHeight);
  const contentWidth = frameWidth * scale;
  const contentHeight = frameHeight * scale;
  const left = rect.left + (rect.width - contentWidth) / 2;
  const top = rect.top + (rect.height - contentHeight) / 2;
  return {
    x: Math.max(0, Math.min(frameWidth, (event.clientX - left) / scale)),
    y: Math.max(0, Math.min(frameHeight, (event.clientY - top) / scale)),
  };
}

canvas.addEventListener('pointermove', (event) => {
  const point = remote(event);
  send({ type: 'mouse', event: 'move', ...point });
});
canvas.addEventListener('pointerdown', (event) => {
  event.preventDefault();
  canvas.focus();
  canvas.setPointerCapture?.(event.pointerId);
  const point = remote(event);
  send({
    type: 'mouse',
    event: 'down',
    ...point,
    button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
    clickCount: event.detail || 1,
  });
});
canvas.addEventListener('pointerup', (event) => {
  const point = remote(event);
  send({
    type: 'mouse',
    event: 'up',
    ...point,
    button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
    clickCount: event.detail || 1,
  });
});
canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  const point = remote(event);
  send({ type: 'wheel', ...point, deltaX: event.deltaX, deltaY: event.deltaY });
}, { passive:false });
canvas.addEventListener('contextmenu', (event) => event.preventDefault());

document.addEventListener('keydown', (event) => {
  if (document.activeElement !== canvas && document.activeElement !== document.body) return;
  if (event.ctrlKey && event.key.toLowerCase() === 'v') return;
  event.preventDefault();
  if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
    send({ type:'key', event:'char', text:event.key });
  } else {
    send({ type:'key', event:'down', key:event.key, code:event.code });
  }
});
document.addEventListener('keyup', (event) => {
  if (document.activeElement !== canvas && document.activeElement !== document.body) return;
  event.preventDefault();
  send({ type:'key', event:'up', key:event.key, code:event.code });
});
canvas.addEventListener('paste', (event) => {
  send({ type:'paste', text:event.clipboardData?.getData('text') || '' });
  event.preventDefault();
});

address.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  const url = address.value.trim();
  if (!url) return;
  status.textContent = 'Loading...';
  fetch('/browser/navigate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, id: activeTabId }),
  })
    .then(async (response) => {
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || 'Navigation failed');
      address.value = result.url;
      status.textContent = 'Live';
    })
    .catch((error) => {
      status.textContent = error instanceof Error ? error.message : 'Navigation failed';
    });
  canvas.focus();
});
getElement<HTMLButtonElement>('add-tab').addEventListener('click', () => {
  fetch('/browser/tab/new', {
    method:'POST',
    headers:{ 'Content-Type':'application/json' },
    body: JSON.stringify({ url:'' }),
  }).catch(() => status.textContent = 'Unable to create tab');
});
getElement<HTMLButtonElement>('back').addEventListener('click', () => send({ type:'control', action:'back' }));
getElement<HTMLButtonElement>('forward').addEventListener('click', () => send({ type:'control', action:'forward' }));
getElement<HTMLButtonElement>('reload').addEventListener('click', () => send({ type:'control', action:'reload' }));
getElement<HTMLButtonElement>('dialog-dismiss').addEventListener('click', () => respondToDialog(false));
getElement<HTMLButtonElement>('dialog-accept').addEventListener('click', () => respondToDialog(true));

new ResizeObserver(pushSize).observe(canvas);
connect();
