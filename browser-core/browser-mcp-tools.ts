import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Frame, Locator, Page, Request } from 'playwright';

const MAX_NETWORK_BODY = 256 * 1024;
const MAX_NETWORK_RECORDS = 500;
const MAX_CONSOLE_MESSAGES = 500;

interface PageNode {
  depth: number;
  role: string;
  name: string;
  ref?: string;
  interactive: boolean;
  box?: { x: number; y: number; width: number; height: number };
}

interface NetworkRecord {
  index: number;
  method: string;
  url: string;
  status: number;
  resource_type: string;
  size: number;
  content_type: string;
  request_headers: Record<string, string>;
  response_headers: Record<string, string>;
  request_body?: string;
  response_body?: string;
  body_truncated?: boolean;
}

interface PageToolState {
  frame: Frame;
  refAttribute: string;
  nextRef: number;
  refs: Map<string, Locator>;
  consoleMessages: Array<{ type: string; text: string }>;
  networkRecords: NetworkRecord[];
  requestRecords: Map<Request, NetworkRecord>;
  nextNetworkIndex: number;
}

const pageStates = new WeakMap<Page, PageToolState>();

function collectPageNodes(
  args: { nextRef: number; boxes: boolean; refAttribute: string },
): { nodes: PageNode[]; nextRef: number } {
  const nodes: PageNode[] = [];
  const refAttribute = args.refAttribute;
  const roles = new Set([
    'button', 'checkbox', 'combobox', 'iframe', 'link', 'listbox', 'menuitem',
    'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'searchbox', 'slider',
    'spinbutton', 'switch', 'tab', 'textbox', 'treeitem',
  ]);
  let nextRef = args.nextRef;

  const roleFor = (element: HTMLElement): string => {
    const explicitRole = element.getAttribute('role');
    if (explicitRole) return explicitRole.split(/\s+/)[0];
    const tag = element.tagName.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && element.hasAttribute('href')) return 'link';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return (element as HTMLSelectElement).multiple ? 'listbox' : 'combobox';
    if (tag === 'img') return 'img';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'main') return 'main';
    if (tag === 'nav') return 'navigation';
    if (tag === 'aside') return 'complementary';
    if (tag === 'form') return 'form';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'li') return 'listitem';
    if (tag === 'table') return 'table';
    if (tag === 'tr') return 'row';
    if (tag === 'th') return 'columnheader';
    if (tag === 'td') return 'cell';
    if (tag !== 'input') return '';

    const type = (element as HTMLInputElement).type.toLowerCase();
    if (type === 'hidden') return '';
    if (type === 'search') return 'searchbox';
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'range') return 'slider';
    if (type === 'number') return 'spinbutton';
    if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
    return 'textbox';
  };

  const accessibleName = (element: HTMLElement): string => {
    const labelledBy = (element.getAttribute('aria-labelledby') || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent || '')
      .join(' ');
    const labels = element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
      ? Array.from(element.labels || []).map((label) => label.innerText || label.textContent || '').join(' ')
      : '';
    const inputValue = element instanceof HTMLInputElement &&
      ['button', 'submit', 'reset'].includes(element.type.toLowerCase())
      ? element.value
      : '';
    return (
      element.getAttribute('aria-label') ||
      labelledBy ||
      labels ||
      element.getAttribute('alt') ||
      element.getAttribute('placeholder') ||
      element.getAttribute('title') ||
      inputValue ||
      element.innerText ||
      element.textContent ||
      ''
    ).replace(/\s+/g, ' ').trim().slice(0, 300);
  };

  const visible = (element: HTMLElement): boolean => {
    if (element.closest('[hidden], [aria-hidden="true"]')) return false;
    const style = window.getComputedStyle(element);
    return style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      style.opacity !== '0' &&
      element.getClientRects().length > 0;
  };

  const walk = (element: HTMLElement, depth: number): void => {
    if (!visible(element)) return;
    const role = roleFor(element);
    const name = accessibleName(element);
    const style = window.getComputedStyle(element);
    const interactive = !element.matches(':disabled, [aria-disabled="true"]') &&
      (roles.has(role) ||
      element.tabIndex >= 0 ||
      element.hasAttribute('onclick') ||
      style.cursor === 'pointer');
    const isMeaningful = Boolean(role) ||
      (interactive && name.length > 0) ||
      (name.length > 0 && element.children.length === 0);

    if (isMeaningful) {
      let ref: string | undefined;
      if (interactive) {
        ref = element.getAttribute(refAttribute) || undefined;
        if (!ref) {
          ref = `e${nextRef++}`;
          element.setAttribute(refAttribute, ref);
        }
      }
      const rect = args.boxes ? element.getBoundingClientRect() : undefined;
      nodes.push({
        depth,
        role: role || 'text',
        name: name || (role ? '' : '[text]'),
        ref,
        interactive,
        box: rect
          ? {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            }
          : undefined,
      });
    }

    const childDepth = isMeaningful ? depth + 1 : depth;
    for (const child of Array.from(element.children)) {
      if (child instanceof HTMLElement) walk(child, childDepth);
    }
  };

  if (document.body) walk(document.body, 0);
  return { nodes, nextRef };
}

function stateFor(page: Page): PageToolState {
  const existing = pageStates.get(page);
  if (existing) return existing;

  const state: PageToolState = {
    frame: page.mainFrame(),
    refAttribute: `data-remote-browser-ref-${randomUUID().replace(/-/g, '')}`,
    nextRef: 1,
    refs: new Map(),
    consoleMessages: [],
    networkRecords: [],
    requestRecords: new Map(),
    nextNetworkIndex: 1,
  };
  pageStates.set(page, state);

  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame() || frame === state.frame) {
      state.refs.clear();
      state.nextRef = 1;
      if (frame === page.mainFrame()) state.frame = frame;
    }
  });
  page.on('console', (message) => {
    state.consoleMessages.push({ type: message.type(), text: message.text() });
    if (state.consoleMessages.length > MAX_CONSOLE_MESSAGES) state.consoleMessages.shift();
  });
  page.on('pageerror', (error) => {
    state.consoleMessages.push({ type: 'error', text: error.message });
    if (state.consoleMessages.length > MAX_CONSOLE_MESSAGES) state.consoleMessages.shift();
  });
  page.on('request', (request) => {
    const record: NetworkRecord = {
      index: state.nextNetworkIndex++,
      method: request.method(),
      url: request.url(),
      status: 0,
      resource_type: request.resourceType(),
      size: 0,
      content_type: '',
      request_headers: {},
      response_headers: {},
    };
    state.requestRecords.set(request, record);
    state.networkRecords.push(record);
    if (state.networkRecords.length > MAX_NETWORK_RECORDS) {
      const removed = state.networkRecords.shift();
      if (removed) {
        for (const [key, value] of state.requestRecords) {
          if (value === removed) state.requestRecords.delete(key);
        }
      }
    }
    void request.allHeaders().then((headers) => {
      record.request_headers = headers;
      const postData = request.postData();
      if (postData !== null && postData !== undefined) {
        record.request_body = postData.slice(0, MAX_NETWORK_BODY);
        record.body_truncated = postData.length > MAX_NETWORK_BODY;
      }
    }).catch((error: unknown) => {
      console.warn('Unable to capture browser request headers', error);
    });
  });
  page.on('requestfailed', (request) => {
    const record = state.requestRecords.get(request);
    if (record) record.status = 0;
  });
  page.on('requestfinished', (request) => {
    void (async () => {
      const record = state.requestRecords.get(request);
      if (!record) return;
      const response = await request.response();
      if (!response) return;
      record.status = response.status();
      record.response_headers = await response.allHeaders();
      record.content_type = record.response_headers['content-type'] || '';
      const declaredSize = Number(record.response_headers['content-length']);
      record.size = Number.isFinite(declaredSize) ? declaredSize : 0;
      const isText = /(?:text\/|json|xml|javascript|x-www-form-urlencoded)/i.test(record.content_type);
      if (!isText || (Number.isFinite(declaredSize) && declaredSize > MAX_NETWORK_BODY)) {
        record.body_truncated = Number.isFinite(declaredSize) && declaredSize > MAX_NETWORK_BODY;
        return;
      }
      const body = await response.body();
      record.size = record.size || body.length;
      const text = body.subarray(0, MAX_NETWORK_BODY).toString('utf8');
      record.response_body = text;
      record.body_truncated = body.length > MAX_NETWORK_BODY;
    })().catch((error: unknown) => {
      console.warn(`Unable to capture response details for ${request.url()}`, error);
    });
  });
  return state;
}

export function initializeBrowserPage(page: Page): void {
  stateFor(page);
}

export function activeFrame(page: Page): Frame {
  const state = stateFor(page);
  if (!page.frames().includes(state.frame)) {
    state.frame = page.mainFrame();
    state.refs.clear();
    state.nextRef = 1;
  }
  return state.frame;
}

export function listBrowserFrames(page: Page): Array<{ index: number; name: string; url: string }> {
  return page.frames().map((frame, index) => ({
    index,
    name: frame.name(),
    url: frame.url(),
  }));
}

export function switchBrowserFrame(page: Page, target: string): boolean {
  const state = stateFor(page);
  const value = target.trim();
  if (!value || value.toLowerCase() === 'main' || value === '0') {
    state.frame = page.mainFrame();
    state.refs.clear();
    state.nextRef = 1;
    return true;
  }
  const index = /^\d+$/.test(value) ? Number(value) : -1;
  const frame = index >= 0
    ? page.frames()[index]
    : page.frames().find((candidate) => candidate.name() === value);
  if (!frame) return false;
  state.frame = frame;
  state.refs.clear();
  state.nextRef = 1;
  return true;
}

export async function readBrowserPage(
  page: Page,
  options: {
    filter?: 'interactive' | 'all';
    depth?: number;
    maxChars?: number;
    refId?: string;
    boxes?: boolean;
  } = {},
): Promise<string> {
  const state = stateFor(page);
  const frame = activeFrame(page);
  const result = await frame.evaluate(collectPageNodes, {
    nextRef: state.nextRef,
    boxes: options.boxes === true,
    refAttribute: state.refAttribute,
  });
  state.nextRef = result.nextRef;
  state.refs.clear();
  for (const node of result.nodes) {
    if (node.ref) {
      state.refs.set(node.ref, frame.locator(`[${state.refAttribute}="${node.ref}"]`));
    }
  }

  let nodes = result.nodes;
  if (options.refId) {
    const index = nodes.findIndex((node) => node.ref === options.refId);
    if (index < 0) throw new Error(`Unknown or stale ref ${options.refId}; call read_page again.`);
    const baseDepth = nodes[index].depth;
    nodes = nodes.slice(index).filter((node) => node.depth >= baseDepth);
    const end = nodes.findIndex((node, nodeIndex) => nodeIndex > 0 && node.depth <= baseDepth);
    if (end >= 0) nodes = nodes.slice(0, end);
  }
  if (options.filter === 'interactive') {
    nodes = nodes.filter((node) => node.interactive);
  }
  if (options.depth !== undefined) {
    const depth = options.depth;
    nodes = nodes.filter((node) => node.depth <= depth);
  }

  let output = nodes.map((node) => {
    const indent = '  '.repeat(Math.max(0, node.depth));
    const name = node.name ? ` "${node.name.replace(/"/g, '\\"')}"` : '';
    const ref = node.ref ? ` [ref=${node.ref}]` : '';
    const box = options.boxes && node.box
      ? ` [box=${node.box.x},${node.box.y},${node.box.width},${node.box.height}]`
      : '';
    return `${indent}- ${node.role}${name}${ref}${box}`;
  }).join('\n');

  const maxChars = options.maxChars ?? 50000;
  if (output.length > maxChars) {
    const head = output.slice(0, maxChars);
    const newline = head.lastIndexOf('\n');
    output = `${newline > 0 ? head.slice(0, newline) : head}\n[truncated at a line boundary; full tree is ${output.length} chars]`;
  }
  return output;
}

export function requireBrowserRef(page: Page, ref: string): Locator {
  const locator = stateFor(page).refs.get(ref);
  if (!locator) throw new Error(`Unknown or stale ref ${ref}; call read_page again.`);
  return locator;
}

export async function pageText(page: Page): Promise<string> {
  const frame = activeFrame(page);
  const body = await frame.locator('body').innerText();
  const text = `Title: ${await page.title()}\nURL: ${page.url()}\nSource element: body\n\n${body}`;
  const maxChars = 50000;
  if (text.length <= maxChars) return text;
  const head = text.slice(0, maxChars);
  const newline = head.lastIndexOf('\n');
  return `${newline > 0 ? head.slice(0, newline) : head}\n[truncated at a line boundary: showing ${maxChars} of ${text.length} chars]`;
}

export function findBrowserElements(page: Page, query: string): Promise<string> {
  return (async () => {
    const tree = await readBrowserPage(page, { filter: 'all' });
    const trimmed = query.trim();
    if (!trimmed) throw new Error('find needs a query.');
    let matcher: RegExp;
    try {
      matcher = new RegExp(trimmed, 'i');
    } catch {
      matcher = new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }
    const roleWords: Record<string, string[]> = {
      box: ['textbox', 'searchbox', 'combobox', 'checkbox', 'spinbutton'],
      field: ['textbox', 'searchbox', 'combobox', 'spinbutton'],
      input: ['textbox', 'searchbox', 'combobox', 'checkbox', 'radio'],
      button: ['button'],
      link: ['link'],
      dropdown: ['combobox', 'listbox'],
      select: ['combobox', 'listbox'],
    };
    const tokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
    const lines = tree.split('\n');
    const hits = lines.filter((line) => {
      if (!line.includes('[ref=')) return false;
      if (matcher.test(line)) return true;
      const role = /^\s*-\s+([a-z]+)/i.exec(line)?.[1]?.toLowerCase() || '';
      return tokens.every((token) =>
        roleWords[token] ? roleWords[token].includes(role) : line.toLowerCase().includes(token),
      );
    }).slice(0, 20);
    if (hits.length) return hits.join('\n');
    return 'No literal match in the rendered page tree (no model tier is configured). Try other words, scroll relevant containers, or use read_page.';
  })();
}

export function readConsoleMessages(
  page: Page,
  options: { pattern?: string; onlyErrors?: boolean; limit?: number; clear?: boolean },
): Array<{ type: string; text: string }> {
  const state = stateFor(page);
  let entries = [...state.consoleMessages];
  if (options.onlyErrors) entries = entries.filter((entry) => ['error', 'warning'].includes(entry.type));
  if (options.pattern) {
    const pattern = new RegExp(options.pattern, 'i');
    entries = entries.filter((entry) => pattern.test(entry.text));
  }
  const result = entries.slice(-Math.max(1, Math.min(options.limit ?? 100, MAX_CONSOLE_MESSAGES)));
  if (options.clear) state.consoleMessages.length = 0;
  return result;
}

export function readNetworkRequests(
  page: Page,
  options: { urlPattern?: string; limit?: number; clear?: boolean },
): Array<Omit<NetworkRecord, 'request_headers' | 'response_headers' | 'request_body' | 'response_body'>> {
  const state = stateFor(page);
  let entries = [...state.networkRecords];
  if (options.urlPattern) {
    const pattern = new RegExp(options.urlPattern, 'i');
    entries = entries.filter((entry) => pattern.test(entry.url));
  }
  const result = entries.slice(-Math.max(1, Math.min(options.limit ?? 100, MAX_NETWORK_RECORDS)));
  if (options.clear) {
    state.networkRecords.length = 0;
    state.requestRecords.clear();
  }
  return result.map(({ request_headers: _requestHeaders, response_headers: _responseHeaders,
    request_body: _requestBody, response_body: _responseBody, ...entry }) => entry);
}

function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const sensitive = /^(?:cookie|set-cookie|authorization|proxy-authorization)$/i;
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [
    name,
    sensitive.test(name) ? '<redacted>' : value,
  ]));
}

export function getNetworkRequest(
  page: Page,
  index: number,
  rawHeaders: boolean,
): NetworkRecord | undefined {
  const record = stateFor(page).networkRecords.find((entry) => entry.index === index);
  if (!record) return undefined;
  return {
    ...record,
    request_headers: rawHeaders ? record.request_headers : redactHeaders(record.request_headers),
    response_headers: rawHeaders ? record.response_headers : redactHeaders(record.response_headers),
  };
}

export function workspaceRoot(): string {
  return path.resolve(process.env.WORKSPACE_ROOT || process.cwd());
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function isCredentialPath(candidate: string): Promise<boolean> {
  const credentialsDir = process.env.CONNECTORS_CREDS_DIR;
  if (!credentialsDir) return false;
  try {
    return isWithinRoot(await fs.realpath(credentialsDir), candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function resolveWorkspaceRead(inputPath: string): Promise<string | null> {
  const root = await fs.realpath(workspaceRoot());
  const candidate = path.resolve(path.isAbsolute(inputPath) ? inputPath : path.join(root, inputPath));
  if (!isWithinRoot(root, candidate)) return null;
  const resolved = await fs.realpath(candidate);
  return isWithinRoot(root, resolved) && !await isCredentialPath(resolved) ? resolved : null;
}

export async function resolveWorkspaceWrite(inputPath: string): Promise<string | null> {
  const root = await fs.realpath(workspaceRoot());
  const candidate = path.resolve(path.isAbsolute(inputPath) ? inputPath : path.join(root, inputPath));
  if (!isWithinRoot(root, candidate)) return null;
  await fs.mkdir(path.dirname(candidate), { recursive: true });
  const parent = await fs.realpath(path.dirname(candidate));
  if (!isWithinRoot(root, parent) || await isCredentialPath(parent)) return null;
  try {
    const existing = await fs.realpath(candidate);
    if (!isWithinRoot(root, existing) || await isCredentialPath(existing)) return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return path.join(parent, path.basename(candidate));
}

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_INLINE_NETWORK_BODY = 10000;
export const MAX_CAPTURED_NETWORK_BODY = MAX_NETWORK_BODY;
