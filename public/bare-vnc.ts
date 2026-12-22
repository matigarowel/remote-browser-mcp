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
