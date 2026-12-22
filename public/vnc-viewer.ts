const frame = document.getElementById('browser-frame');
if (!(frame instanceof HTMLIFrameElement)) {
  throw new Error('VNC viewer iframe is missing');
}

interface ViewerConfig {
  vncUrl: string;
}

const configResponse = await fetch('/viewer-config');
if (!configResponse.ok) {
  throw new Error(`Unable to load VNC viewer configuration (${configResponse.status})`);
}

const config = await configResponse.json() as ViewerConfig;
const fallback = `${location.protocol}//${location.hostname}:6080/browser.html`;
const url = config.vncUrl || fallback;
const separator = url.includes('?') ? '&' : '?';
frame.src = `${url}${separator}autoconnect=true&resize=scale&show_dot=false&view_only=false&bell=false&clipboard=false&cache=${Date.now()}`;
