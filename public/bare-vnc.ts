import RFB from './core/rfb.js';

const screenElement = document.getElementById('screen');
if (!(screenElement instanceof HTMLElement)) {
  throw new Error('noVNC screen element is missing');
}
const screen: HTMLElement = screenElement;

function mapPointerCoordinates(event: MouseEvent): void {
  const canvas = screen.querySelector('canvas');
  if (!canvas || canvas.width === 0 || canvas.height === 0) return;

  const bounds = canvas.getBoundingClientRect();
  const viewport = screen.getBoundingClientRect();
  if (bounds.width === 0 || bounds.height === 0) return;

  const scale = Math.min(viewport.width / canvas.width, viewport.height / canvas.height);
  const scaledWidth = canvas.width * scale;
  const scaledHeight = canvas.height * scale;
  const clientX = bounds.left + (event.clientX - bounds.left) * scaledWidth / bounds.width;
  const clientY = bounds.top + (event.clientY - bounds.top) * scaledHeight / bounds.height;

  Object.defineProperties(event, {
    clientX: { configurable: true, value: clientX },
    clientY: { configurable: true, value: clientY },
  });
}

for (const eventName of ['mousemove', 'mousedown', 'mouseup', 'wheel'] as const) {
  screen.addEventListener(eventName, mapPointerCoordinates, true);
}

const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
const rfb = new RFB(
  screen,
  `${protocol}//${location.host}/websockify`,
  { shared: true, credentials: { password: '' } },
);
rfb.scaleViewport = true;
rfb.resizeSession = false;
rfb.showDotCursor = false;
rfb.clipViewport = false;
rfb.viewOnly = false;

const pasteTarget = document.createElement('textarea');
pasteTarget.setAttribute('aria-label', 'Paste text to the remote desktop');
pasteTarget.tabIndex = -1;
// A focused editable target lets Ctrl+V raise a native paste event without the Clipboard API.
Object.assign(pasteTarget.style, {
  position: 'fixed',
  left: '0',
  top: '0',
  width: '1px',
  height: '1px',
  padding: '0',
  border: '0',
  opacity: '0',
  pointerEvents: 'none',
});
document.body.append(pasteTarget);

screen.addEventListener('keydown', (event: KeyboardEvent) => {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'v') return;

  event.stopPropagation();
  pasteTarget.focus({ preventScroll: true });
}, true);

document.addEventListener('paste', (event: ClipboardEvent) => {
  if (event.target !== pasteTarget) return;
  const text = event.clipboardData?.getData('text/plain');
  if (text === undefined) {
    rfb.focus();
    return;
  }

  event.preventDefault();
  rfb.clipboardPasteFrom(text);
  pasteTarget.value = '';
  rfb.focus();
});
