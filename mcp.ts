import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Express } from 'express';
import fs from 'node:fs/promises';
import type { Dialog, Frame, Page } from 'playwright';
import { z } from 'zod';
import {
  activeFrame,
  findBrowserElements,
  getNetworkRequest,
  initializeBrowserPage,
  listBrowserFrames,
  MAX_INLINE_NETWORK_BODY,
  MAX_UPLOAD_BYTES,
  pageText,
  readBrowserPage,
  readConsoleMessages,
  readNetworkRequests,
  requireBrowserRef,
  resolveWorkspaceRead,
  resolveWorkspaceWrite,
  switchBrowserFrame,
} from './browser-mcp-tools.js';

export interface McpTab {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    'code' in error && error.code === 'ENOENT';
}

export interface BrowserMcpRuntime {
  getTabs(): Promise<McpTab[]>;
  getPage(tabId?: number): Page | null;
  createTab(): Promise<{ tabId: number; url: string; title: string }>;
  closeTab(tabId: number): Promise<void>;
  navigate(url: string, tabId?: number): Promise<{
    tabId: number;
    url: string;
    title: string;
    page_state?: string;
  }>;
  captureScreenshot(
    tabId: number,
    fullPage?: boolean,
  ): Promise<{ url: string; image: Buffer }>;
  handleDialog?(tabId: number, action: 'accept' | 'dismiss', promptText?: string): Promise<void>;
  recordVideo?(
    action: 'start' | 'stop',
    tabId?: number,
  ): Promise<{ recordingId: string; url?: string }>;
  setDialogMode?(mode: 'accept' | 'dismiss'): void;
  setSecretValues?(tabId: number, values: string[]): void;
  getLastDialog?(tabId: number): {
    status: 'opened' | 'handled';
    kind: string;
    message: string;
    defaultValue: string | null;
    url: string;
    source: 'mcp' | 'manual';
    action?: 'accept' | 'dismiss';
  } | null;
  recordAction?(action: {
    tabId: number;
    action: string;
    selector?: string;
  }): void | Promise<void>;
  withActionSource?<T>(
    tabId: number,
    source: 'mcp' | 'manual',
    action: () => Promise<T>,
    retainForMs?: number,
  ): Promise<T>;
  notifySuggestions?(tabId: number): void | Promise<void>;
}

const injectedSecrets = new Map<number, string[]>();

const RBMCP_TOOL_NAMES = new Set([
  'tabs_context_mcp',
  'tabs_create_mcp',
  'tabs_close_mcp',
  'navigate',
  'read_page',
  'get_page_text',
  'find',
  'form_input',
  'computer',
  'read_console_messages',
  'read_network_requests',
  'file_upload',
  'resize_window',
  'javascript_tool',
  'browser_batch',
]);

function exposedToolName(name: string): string {
  return RBMCP_TOOL_NAMES.has(name) ? `rbmcp-${name}` : name;
}

const navigateSchema = z.object({
  url: z.string().min(1),
  tabId: z.number().int().positive().optional(),
  reason: z.string().optional(),
  read: z.enum(['interactive', 'all', 'text']).optional(),
});

const computerSchema = z.object({
  action: z.enum([
    'left_click',
    'right_click',
    'middle_click',
    'double_click',
    'triple_click',
    'type',
    'key',
    'focus',
    'clear',
    'select_option',
    'check',
    'uncheck',
    'scroll',
    'scroll_to',
    'hover',
    'left_click_drag',
    'zoom',
    'go_back',
    'go_forward',
    'reload',
    'screenshot',
    'wait',
  ]),
  tabId: z.number().int().positive(),
  ref: z.string().optional(),
  coordinate: z.tuple([z.number().int(), z.number().int()]).optional(),
  start_coordinate: z.tuple([z.number().int(), z.number().int()]).optional(),
  text: z.string().optional(),
  scale: z.number().min(0.1).max(2).optional(),
  region: z.tuple([
    z.number().int(), z.number().int(), z.number().int(), z.number().int(),
  ]).optional(),
  scroll_direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  scroll_amount: z.number().int().positive().max(100).optional(),
  modifiers: z.array(z.enum([
    'alt', 'ctrl', 'control', 'meta', 'shift',
    'Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift',
  ])).optional(),
  repeat: z.number().int().positive().max(100).optional(),
  duration: z.number().min(0).max(10).optional(),
  save_to_disk: z.boolean().optional(),
  read: z.enum(['interactive', 'all', 'text']).optional(),
}).passthrough();

type ComputerArguments = z.infer<typeof computerSchema>;

const clickAndFillPromptSchema = z.object({
  tabId: z.number().int().positive().optional(),
  buttonName: z.string(),
  text: z.string(),
});

type ClickAndFillPromptArguments = z.infer<typeof clickAndFillPromptSchema>;

async function reportComputerAction(
  runtime: BrowserMcpRuntime,
  args: ComputerArguments,
): Promise<void> {
  const legacySelector = recordValue(args)?.selector;
  await runtime.recordAction?.({
    tabId: args.tabId,
    action: args.action,
    selector: args.ref || (typeof legacySelector === 'string' ? legacySelector : undefined),
  });
  await runtime.notifySuggestions?.(args.tabId);
}

async function reportMcpAction(
  runtime: BrowserMcpRuntime,
  tabId: number,
  action: string,
  selector?: string,
): Promise<void> {
  await runtime.recordAction?.({ tabId, action, selector });
  await runtime.notifySuggestions?.(tabId);
}

function textResult(value: unknown): CallToolResult {
  return {
    content: [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }],
  };
}

function runWithMcpSource<T>(
  runtime: BrowserMcpRuntime,
  tabId: number,
  action: () => Promise<T>,
  retainForMs = 0,
): Promise<T> {
  return runtime.withActionSource
    ? runtime.withActionSource(tabId, 'mcp', action, retainForMs)
    : action();
}

function tabNumber(id: string): number {
  const match = /^tab-(\d+)$/.exec(id);
  if (!match) throw new Error(`Unexpected browser tab id: ${id}`);
  return Number(match[1]);
}

function requirePage(runtime: BrowserMcpRuntime, tabId: number): Page {
  const page = runtime.getPage(tabId);
  if (!page || page.isClosed()) {
    throw new Error(`No open browser tab ${tabId}; call tabs_context_mcp to list tabs.`);
  }
  initializeBrowserPage(page);
  return page;
}

async function readPage(
  page: Page,
  mode: 'interactive' | 'all' | 'text',
  options: {
    maxChars?: number;
    depth?: number;
    refId?: string;
    boxes?: boolean;
    secrets?: string[];
  } = {},
): Promise<string> {
  const result = mode === 'text'
    ? await pageText(page)
    : await readBrowserPage(page, {
        filter: mode,
        maxChars: options.maxChars,
        depth: options.depth,
        refId: options.refId,
        boxes: options.boxes,
      });
  return redactSecret(result, options.secrets || []);
}

function frameFor(page: Page): Frame {
  return activeFrame(page);
}

function clickModifiers(
  modifiers: ComputerArguments['modifiers'],
): Array<'Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift'> | undefined {
  if (!modifiers) return undefined;
  return modifiers.map((modifier): 'Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift' => {
    if (modifier === 'alt' || modifier === 'Alt') return 'Alt';
    if (modifier === 'ctrl' || modifier === 'control' || modifier === 'Control') return 'Control';
    if (modifier === 'meta' || modifier === 'Meta') return 'Meta';
    if (modifier === 'shift' || modifier === 'Shift') return 'Shift';
    return 'ControlOrMeta';
  });
}

async function clickAt(
  page: Page,
  coordinate: [number, number],
  button: 'left' | 'middle' | 'right',
  clickCount: number,
  modifiers?: ReturnType<typeof clickModifiers>,
): Promise<void> {
  const keys = (modifiers || []).map((modifier) =>
    modifier === 'ControlOrMeta' ? 'Control' : modifier,
  );
  for (const key of keys) await page.keyboard.down(key);
  try {
    await page.mouse.click(coordinate[0], coordinate[1], { button, clickCount });
  } finally {
    for (const key of keys.reverse()) await page.keyboard.up(key);
  }
}

async function classifyPageState(status: number | undefined, page: Page): Promise<string> {
  if (status === 401 || status === 403) return 'blocked_denied';
  if (status === 429) return 'rate_limited';
  if (status !== undefined && status >= 500) return 'server_error';
  try {
    const text = await page.locator('body').innerText();
    const content = `${page.url()} ${page.title()} ${text}`.toLowerCase();
    if (/captcha|verify you are human|unusual traffic|security challenge|bot detection/.test(content)) {
      return 'blocked_challenge';
    }
    return 'ok';
  } catch {
    return 'unknown';
  }
}

function redactSecret(text: string, secrets: string[]): string {
  return secrets.reduce((result, secret) => (
    secret.length >= 4 ? result.split(secret).join('<secret>') : result
  ), text);
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

async function readPortalCredentials(): Promise<Array<{
  portal_id: string;
  login_url: string;
  username: string;
  password: string;
}>> {
  const credentialsDir = process.env.CONNECTORS_CREDS_DIR;
  if (!credentialsDir) return [];
  const credentialsPath = `${credentialsDir}/PORTAL_CREDENTIALS_JSON`;
  let contents: string;
  try {
    contents = await fs.readFile(credentialsPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Unable to read configured portal credentials: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error('Configured portal credentials are not valid JSON.');
  }
  if (!Array.isArray(parsed)) throw new Error('Configured portal credentials must be a JSON array.');
  return parsed.flatMap((entry) => {
    const portal = recordValue(entry);
    if (
      !portal ||
      typeof portal.portal_id !== 'string' ||
      typeof portal.login_url !== 'string' ||
      typeof portal.username !== 'string' ||
      (portal.password !== undefined && typeof portal.password !== 'string')
    ) return [];
    return [{
      portal_id: portal.portal_id,
      login_url: portal.login_url,
      username: portal.username,
      password: typeof portal.password === 'string' ? portal.password : '',
    }];
  });
}

async function runWithDialogDetection<T>(
  page: Page,
  action: () => Promise<T>,
): Promise<{ dialogOpened: boolean; dialog?: Dialog; value?: T }> {
  let resolveDialog!: () => void;
  let detectedDialog: Dialog | undefined;
  const dialogOpened = new Promise<void>((resolve) => {
    resolveDialog = resolve;
  });
  const onDialog = (dialog: Dialog): void => {
    detectedDialog = dialog;
    resolveDialog();
  };
  page.on('dialog', onDialog);

  const actionResult = Promise.resolve().then(action).then(
    (value) => ({ type: 'complete' as const, value }),
    (error: unknown) => ({ type: 'error' as const, error }),
  );
  let outcome: Awaited<typeof actionResult> | { type: 'dialog' };
  try {
    outcome = await Promise.race([
      actionResult,
      dialogOpened.then(() => ({ type: 'dialog' as const })),
    ]);
  } finally {
    page.off('dialog', onDialog);
  }

  if (outcome.type === 'dialog') {
    void actionResult.then((result) => {
      if (result.type === 'error') {
        console.error('Browser action failed after opening a dialog', result.error);
      }
    });
    return { dialogOpened: true, dialog: detectedDialog };
  }
  if (outcome.type === 'error') throw outcome.error;
  return { dialogOpened: false, value: outcome.value };
}

async function clickAndFillPrompt(
  runtime: BrowserMcpRuntime,
  args: ClickAndFillPromptArguments,
): Promise<CallToolResult> {
  let tabId = args.tabId;
  if (tabId === undefined) {
    const activeTab = (await runtime.getTabs()).find((tab) => tab.active);
    if (!activeTab) {
      throw new Error('No active browser tab; navigate to a page before using this tool.');
    }
    tabId = tabNumber(activeTab.id);
  }
  const page = requirePage(runtime, tabId);
  const clickResult = await runWithDialogDetection(page, () => {
    return runWithMcpSource(runtime, tabId, () =>
      page.getByRole('button', { name: args.buttonName, exact: true }).click(),
    );
  });

  await runtime.recordAction?.({
    tabId,
    action: 'left_click',
  });

  if (!clickResult.dialogOpened) {
    await runtime.notifySuggestions?.(tabId);
    return textResult({ tabId, action: 'left_click', dialogOpened: false });
  }

  if (clickResult.dialog?.type() !== 'prompt') {
    await runtime.notifySuggestions?.(tabId);
    throw new Error('The click opened a non-prompt dialog; use handle_dialog to respond.');
  }
  if (!runtime.handleDialog) {
    throw new Error('Dialog handling is not available in this browser runtime.');
  }

  await runtime.handleDialog(tabId, 'accept', args.text);
  await runtime.notifySuggestions?.(tabId);
  return textResult({ tabId, action: 'dialog_accept', kind: 'prompt' });
}

async function scaleScreenshot(page: Page, image: Buffer, scale: number): Promise<Buffer> {
  if (scale === 1) return image;
  const dataUrl = await page.evaluate(async ({ base64, scaleValue }) => {
    const source = `data:image/png;base64,${base64}`;
    const bitmap = new Image();
    bitmap.src = source;
    await bitmap.decode();
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scaleValue));
    canvas.height = Math.max(1, Math.round(bitmap.height * scaleValue));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Unable to resize screenshot image.');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  }, { base64: image.toString('base64'), scaleValue: scale }).catch((error: unknown) => {
    throw new Error(`Unable to scale screenshot: ${error instanceof Error ? error.message : 'unknown error'}`);
  });
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  return Buffer.from(base64, 'base64');
}

async function runComputer(
  runtime: BrowserMcpRuntime,
  args: ComputerArguments,
  secrets: string[] = [],
): Promise<CallToolResult> {
  const page = requirePage(runtime, args.tabId);
  const frame = frameFor(page);
  const legacyArgs = recordValue(args) || {};
  const legacySelector = typeof legacyArgs.selector === 'string' ? legacyArgs.selector : undefined;
  const target = args.ref
    ? requireBrowserRef(page, args.ref)
    : legacySelector ? frame.locator(legacySelector) : null;
  const coordinate = args.coordinate;
  let dialogOpened = false;
  const perform = async (action: () => Promise<unknown>): Promise<void> => {
    const result = await runWithDialogDetection(page, () =>
      runWithMcpSource(
        runtime,
        args.tabId,
        action,
        ['type', 'key'].includes(args.action) ? 600 : 0,
      ),
    );
    if (result.dialogOpened) dialogOpened = true;
  };
  const requireTarget = (): void => {
    if (!target && !coordinate) {
      throw new Error('Provide either ref or coordinate for this action.');
    }
  };

  if (args.action === 'left_click' || args.action === 'right_click' ||
      args.action === 'middle_click' || args.action === 'double_click' ||
      args.action === 'triple_click') {
    requireTarget();
    const button = args.action === 'right_click'
      ? 'right'
      : args.action === 'middle_click' ? 'middle' : 'left';
    const clickCount = args.action === 'double_click' ? 2
      : args.action === 'triple_click' ? 3 : 1;
    if (target) await perform(() => target.click({
      button,
      clickCount,
      modifiers: clickModifiers(args.modifiers),
    }));
    else {
      await perform(() => clickAt(
        page,
        coordinate!,
        button,
        clickCount,
        clickModifiers(args.modifiers),
      ));
    }
  } else if (args.action === 'type') {
    if (args.text === undefined) throw new Error('type requires text.');
    if (target) await perform(() => target.pressSequentially(args.text!));
    else await perform(() => page.keyboard.insertText(args.text!));
  } else if (args.action === 'key') {
    if (!args.text) throw new Error('key requires a key or key combination in text.');
    const repeat = args.repeat ?? 1;
    await perform(async () => {
      for (let index = 0; index < repeat; index++) await page.keyboard.press(args.text!);
    });
  } else if (args.action === 'focus') {
    if (!target) throw new Error('focus requires ref.');
    await perform(() => target.focus());
  } else if (args.action === 'clear') {
    if (!target) throw new Error('clear requires selector.');
    await perform(() => target.fill(''));
  } else if (args.action === 'select_option') {
    if (!target) throw new Error('select_option requires selector.');
    if (args.text === undefined) throw new Error('select_option requires text.');
    await perform(() => target.selectOption(args.text!));
  } else if (args.action === 'check' || args.action === 'uncheck') {
    if (!target) throw new Error(`${args.action} requires selector.`);
    if (args.action === 'check') await perform(() => target.check());
    else await perform(() => target.uncheck());
  } else if (args.action === 'scroll') {
    requireTarget();
    const amount = (args.scroll_amount ?? 5) * 100;
    const direction = args.scroll_direction ?? 'down';
    await perform(async () => {
      if (target) await target.hover();
      else await page.mouse.move(coordinate![0], coordinate![1]);
      await page.mouse.wheel(
        direction === 'left' ? -amount : direction === 'right' ? amount : 0,
        direction === 'up' ? -amount : direction === 'down' ? amount : 0,
      );
    });
  } else if (args.action === 'scroll_to') {
    if (!target) throw new Error('scroll_to requires ref.');
    await perform(() => target.scrollIntoViewIfNeeded());
  } else if (args.action === 'hover') {
    requireTarget();
    if (target) await perform(() => target.hover());
    else await perform(() => page.mouse.move(coordinate![0], coordinate![1]));
  } else if (args.action === 'left_click_drag') {
    if (!coordinate || !args.start_coordinate) {
      throw new Error('left_click_drag requires start_coordinate and coordinate.');
    }
    await perform(async () => {
      await page.mouse.move(args.start_coordinate![0], args.start_coordinate![1]);
      await page.mouse.down();
      await page.mouse.move(coordinate![0], coordinate![1]);
      await page.mouse.up();
    });
  } else if (args.action === 'screenshot' || args.action === 'zoom') {
    if (args.action === 'zoom' && !args.region) {
      throw new Error('zoom requires region [x0, y0, x1, y1].');
    }
    let image: Buffer;
    let url: string | undefined;
    if (args.action === 'screenshot' && !args.region && args.scale === undefined) {
      const screenshot = await runtime.captureScreenshot(args.tabId, legacyArgs.full_page === true);
      image = screenshot.image;
      url = screenshot.url;
    } else {
      const clip = args.region
        ? {
            x: args.region[0],
            y: args.region[1],
            width: args.region[2] - args.region[0],
            height: args.region[3] - args.region[1],
          }
        : undefined;
      if (clip && (clip.width <= 0 || clip.height <= 0)) {
        throw new Error('region must have x1 > x0 and y1 > y0.');
      }
      image = await page.screenshot({ type: 'png', clip });
    }
    image = await scaleScreenshot(
      page,
      image,
      args.scale ?? (args.action === 'zoom' ? 2 : 1),
    );
    if (args.save_to_disk) {
      const destination = await resolveWorkspaceWrite(`artifacts/${args.action}-${Date.now()}.png`);
      if (!destination) throw new Error('Screenshot path is outside the configured workspace.');
      await fs.writeFile(destination, image);
      url = destination;
    }
    const content: CallToolResult['content'] = [{
      type: 'text',
      text: url
        ? `${args.action === 'zoom' ? 'Zoom' : 'Screenshot'} saved to ${url}`
        : `${args.action === 'zoom' ? 'Zoom' : 'Screenshot'} captured.`,
    }];
    if (args.read) {
      content.unshift({ type: 'text', text: await readPage(page, args.read, { secrets }) });
    }
    if (legacyArgs.return_image === true) {
      content.push({
        type: 'image',
        data: image.toString('base64'),
        mimeType: 'image/png',
      });
    }
    await reportComputerAction(runtime, args);
    return { content };
  } else if (args.action === 'wait') {
    await perform(() => page.waitForTimeout((args.duration ?? 1) * 1000));
  } else if (args.action === 'go_back') {
    await perform(() => page.goBack());
  } else if (args.action === 'go_forward') {
    await perform(() => page.goForward());
  } else if (args.action === 'reload') {
    await perform(() => page.reload());
  }

  const content: CallToolResult['content'] = [{
    type: 'text',
    text: dialogOpened
      ? `Completed ${args.action} on tab ${args.tabId}. A browser dialog opened; for a prompt call handle_dialog with action 'accept' and text (or promptText) to enter the value and press OK, or action 'dismiss' to cancel.`
      : `Completed ${args.action} on tab ${args.tabId}.`,
  }];
  if (args.read && !dialogOpened) {
    content.push({ type: 'text', text: await readPage(page, args.read, { secrets }) });
  }
  await reportComputerAction(runtime, args);
  return { content };
}

function createMcpServer(runtime: BrowserMcpRuntime): McpServer {
  const mcp = new McpServer({
    name: 'remote-browser-mcp',
    version: '1.0.0',
  });
  type ToolHandler = (input: unknown) => Promise<CallToolResult>;
  const dispatch = new Map<string, ToolHandler>();
  const secretsFor = (tabId: number): string[] => injectedSecrets.get(tabId) || [];
  const safeRead = (
    page: Page,
    mode: 'interactive' | 'all' | 'text',
    options: { maxChars?: number; depth?: number; refId?: string; boxes?: boolean } = {},
    tabId?: number,
  ): Promise<string> => readPage(page, mode, {
    ...options,
    secrets: tabId === undefined ? [] : secretsFor(tabId),
  });

  function register<T extends z.ZodRawShape>(
    name: string,
    title: string,
    description: string,
    schema: z.ZodObject<T>,
    handler: (args: z.infer<z.ZodObject<T>>) => Promise<CallToolResult> | CallToolResult,
  ): void {
    const execute: ToolHandler = async (input) => handler(schema.parse(input));
    dispatch.set(name, execute);
    mcp.registerTool<never, z.ZodObject<T>>(exposedToolName(name), {
      title,
      description,
      inputSchema: schema,
    }, async (input) => execute(input));
  }

  const emptySchema = z.object({});
  register('tabs_context_mcp', 'List browser tabs',
    'List open tabs. Every tab-specific tool takes the numeric tabId returned here.',
    z.object({ createIfEmpty: z.boolean().optional() }), async () => {
      const tabs = await runtime.getTabs();
      return textResult({
        tabs: tabs.map((tab) => ({
          tabId: tabNumber(tab.id),
          title: tab.title,
          url: tab.url,
          active: tab.active,
          loaded: true,
        })),
      });
    });

  register('tabs_create_mcp', 'Create browser tab',
    'Open a blank tab and return its numeric tabId and URL.', emptySchema,
    async () => textResult(await runtime.createTab()));

  register('tabs_close_mcp', 'Close browser tab',
    'Close the tab identified by its numeric tabId.', z.object({ tabId: z.number().int().positive() }),
    async ({ tabId }) => {
      await runtime.closeTab(tabId);
      injectedSecrets.delete(tabId);
      return textResult({ closed: true, tabId });
    });

  register('navigate', 'Navigate browser',
    'Navigate to a URL, or use "back"/"forward". Returns the landed URL and page_state; optional read returns the page in this same response.',
    navigateSchema, async ({ url, tabId, read }) => {
      let output: { tabId: number; url: string; title: string; page_state?: string };
      if (url === 'back' || url === 'forward') {
        const active = tabId === undefined
          ? (await runtime.getTabs()).find((tab) => tab.active)
          : undefined;
        const resolvedTabId = tabId ?? (active ? tabNumber(active.id) : undefined);
        if (resolvedTabId === undefined) throw new Error('No active browser tab to navigate history.');
        const page = requirePage(runtime, resolvedTabId);
        const response = await runWithMcpSource(runtime, resolvedTabId, () =>
          url === 'back' ? page.goBack() : page.goForward(),
        );
        output = {
          tabId: resolvedTabId,
          url: page.url(),
          title: await page.title(),
          page_state: await classifyPageState(response?.status(), page),
        };
        await reportMcpAction(runtime, resolvedTabId, `navigate_${url}`);
      } else {
        output = await runtime.navigate(url, tabId);
        const page = requirePage(runtime, output.tabId);
        output.page_state ||= await classifyPageState(undefined, page);
      }
      const result = textResult(output);
      if (!read) return result;
      const page = requirePage(runtime, output.tabId);
      return {
        content: [
          { type: 'text', text: JSON.stringify(output, null, 2) },
          { type: 'text', text: await safeRead(page, read, {}, output.tabId) },
        ],
      };
    });

  register('read_page', 'Read page accessibility tree',
    'Read the page as an accessibility tree with document-scoped refs. Re-read after navigation; stale refs are rejected.',
    z.object({
      tabId: z.number().int().positive(),
      filter: z.enum(['interactive', 'all']).default('interactive'),
      depth: z.number().int().nonnegative().optional(),
      max_chars: z.number().int().positive().max(100000).default(50000),
      ref_id: z.string().optional(),
      boxes: z.boolean().default(false),
    }), async ({ tabId, filter, depth, max_chars, ref_id, boxes }) => {
      const page = requirePage(runtime, tabId);
      return textResult(await safeRead(page, filter, {
        depth, maxChars: max_chars, refId: ref_id, boxes,
      }, tabId));
    });

  register('get_page_text', 'Get readable page text',
    'Read the page’s readable text with its title and URL.', z.object({
      tabId: z.number().int().positive(),
    }), async ({ tabId }) => textResult(await safeRead(requirePage(runtime, tabId), 'text', {}, tabId)));

  register('find', 'Find page elements',
    'Find rendered elements by their role and accessible name. Returns refs ready for computer or form_input.',
    z.object({
      tabId: z.number().int().positive(),
      query: z.string().min(1),
    }), async ({ tabId, query }) => {
      const result = await findBrowserElements(requirePage(runtime, tabId), query);
      return textResult(redactSecret(result, secretsFor(tabId)));
    });

  register('computer', 'Interact with browser',
    'Click, type, key, scroll, hover, drag, wait, screenshot, or zoom. Target by a fresh ref from read_page/find or by coordinate.',
    computerSchema, async (args) => runComputer(runtime, args, secretsFor(args.tabId)));

  register('form_input', 'Set form input',
    'Set a text field, select option, checkbox, or radio button by a fresh read_page ref.',
    z.object({
      tabId: z.number().int().positive(),
      ref: z.string().min(1),
      value: z.union([z.string(), z.boolean(), z.number()]),
      read: z.enum(['interactive', 'all', 'text']).optional(),
    }), async ({ tabId, ref, value, read }) => {
      const page = requirePage(runtime, tabId);
      const locator = requireBrowserRef(page, ref);
      const secrets = secretsFor(tabId);
      const field = await locator.evaluate((element) => ({
        tag: element.tagName.toLowerCase(),
        type: element instanceof HTMLInputElement ? element.type.toLowerCase() : '',
      }));
      const operation = async (): Promise<void> => {
        if (typeof value === 'boolean') {
          if (value) await locator.check();
          else await locator.uncheck();
        } else if (field.tag === 'select') {
          await locator.selectOption(String(value));
        } else {
          await locator.fill(String(value));
        }
      };
      await runWithMcpSource(runtime, tabId, operation, 600);
      await reportMcpAction(runtime, tabId, 'form_input', ref);
      const result = field.type === 'password'
        ? `Set ${ref} to a password value.`
        : typeof value === 'boolean'
          ? `Set ${ref} to ${value}.`
          : `Set ${ref} to a ${String(value).length}-character value.`;
      return textResult(read
        ? `${result}\n\n${await safeRead(page, read, {}, tabId)}`
        : redactSecret(result, secrets));
    });

  register('javascript_tool', 'Run page JavaScript',
    'Run JavaScript in the page and return the result. The script runs with page privileges; use only for the user-requested browser task.',
    z.object({
      tabId: z.number().int().positive(),
      text: z.string(),
      action: z.literal('javascript_exec').default('javascript_exec'),
    }), async ({ tabId, text }) => {
      const page = requirePage(runtime, tabId);
      try {
        const value = await runWithMcpSource(
          runtime,
          tabId,
          () => frameFor(page).evaluate((source) => (0, eval)(source), text),
          600,
        );
        await reportMcpAction(runtime, tabId, 'javascript_tool');
        const result = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
        return textResult({ result: redactSecret(result, secretsFor(tabId)) });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown page script error';
        return textResult({ error: redactSecret(message, secretsFor(tabId)) });
      }
    });

  register('file_upload', 'Upload workspace files',
    'Attach files from the configured workspace to a file input or upload button. Paths outside the workspace are refused; total size is limited to 10 MiB.',
    z.object({
      tabId: z.number().int().positive(),
      ref: z.string().min(1),
      paths: z.array(z.string().min(1)).min(1),
    }), async ({ tabId, ref, paths }) => {
      const page = requirePage(runtime, tabId);
      const resolved: string[] = [];
      let totalBytes = 0;
      for (const filePath of paths) {
        let resolvedPath: string | null;
        try {
          resolvedPath = await resolveWorkspaceRead(filePath);
        } catch (error) {
          if (isMissingFile(error)) return textResult({ status: 'not_found', path: filePath });
          throw error;
        }
        if (!resolvedPath) return textResult({ status: 'path_not_allowed', path: filePath });
        const stat = await fs.stat(resolvedPath);
        if (!stat.isFile()) return textResult({ status: 'not_found', path: filePath });
        totalBytes += stat.size;
        resolved.push(resolvedPath);
      }
      if (totalBytes > MAX_UPLOAD_BYTES) {
        return textResult({ status: 'too_large', bytes: totalBytes, limit: MAX_UPLOAD_BYTES });
      }
      const locator = requireBrowserRef(page, ref);
      await runWithMcpSource(runtime, tabId, async () => {
        const isFileInput = await locator.evaluate((element) =>
          element instanceof HTMLInputElement && element.type === 'file',
        );
        if (isFileInput) {
          await locator.setInputFiles(resolved);
          return;
        }
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser'),
          locator.click(),
        ]);
        await chooser.setFiles(resolved);
      });
      await reportMcpAction(runtime, tabId, 'file_upload', ref);
      return textResult({ status: 'attached', paths });
    });

  register('resize_window', 'Resize browser viewport',
    'Resize the viewport of every open tab in CSS pixels.',
    z.object({
      tabId: z.number().int().positive(),
      width: z.number().int().positive().max(16384),
      height: z.number().int().positive().max(16384),
    }), async ({ tabId, width, height }) => {
      requirePage(runtime, tabId);
      const tabs = await runtime.getTabs();
      for (const tab of tabs) {
        const page = requirePage(runtime, tabNumber(tab.id));
        await page.setViewportSize({ width, height });
      }
      await reportMcpAction(runtime, tabId, 'resize_window');
      return textResult({ status: 'resized', width, height });
    });

  register('read_console_messages', 'Read console messages',
    'Read recent browser console messages. Use pattern as a regular expression; onlyErrors includes errors and warnings.',
    z.object({
      tabId: z.number().int().positive(),
      pattern: z.string().optional(),
      onlyErrors: z.boolean().default(false),
      limit: z.number().int().positive().max(500).default(100),
      clear: z.boolean().default(false),
    }), async ({ tabId, pattern, onlyErrors, limit, clear }) => {
      const entries = readConsoleMessages(requirePage(runtime, tabId), {
        pattern, onlyErrors, limit, clear,
      });
      return textResult(entries.map((entry) => ({
        ...entry,
        text: redactSecret(entry.text, secretsFor(tabId)),
      })));
    });

  register('read_network_requests', 'Read network requests',
    'Read recent request metadata without headers or bodies. Use an index with get_network_request for details.',
    z.object({
      tabId: z.number().int().positive(),
      urlPattern: z.string().optional(),
      limit: z.number().int().positive().max(500).default(100),
      clear: z.boolean().default(false),
    }), async ({ tabId, urlPattern, limit, clear }) => textResult(
      readNetworkRequests(requirePage(runtime, tabId), { urlPattern, limit, clear }).map((entry) => ({
        ...entry,
        url: redactSecret(entry.url, secretsFor(tabId)),
      })),
    ));

  register('get_network_request', 'Read one network request',
    'Read one request by index. A stated reason is required and logged. Cookie and authorization headers are redacted by default; body reads are tagged source=network.',
    z.object({
      tabId: z.number().int().positive(),
      index: z.number().int().positive(),
      reason: z.string().min(1),
      part: z.enum(['request_body', 'response_body']).optional(),
      path: z.string().optional(),
      raw_headers: z.boolean().default(false),
    }), async ({ tabId, index, reason, part, path: requestedPath, raw_headers }) => {
      if (!reason.trim()) throw new Error('get_network_request needs a stated reason.');
      console.info(`network body/detail read tab=${tabId} index=${index} part=${part || 'headers'} reason=${reason.slice(0, 200)}`);
      const entry = getNetworkRequest(requirePage(runtime, tabId), index, raw_headers);
      if (!entry) return textResult({ status: 'unknown_index', index });
      const output: Record<string, unknown> = {
        ...entry,
        url: redactSecret(entry.url, secretsFor(tabId)),
        source: part ? 'network' : undefined,
      };
      for (const headerName of ['request_headers', 'response_headers']) {
        const headers = recordValue(output[headerName]);
        if (headers) {
          output[headerName] = Object.fromEntries(
            Object.entries(headers).map(([name, value]) => [
              name,
              typeof value === 'string' ? redactSecret(value, secretsFor(tabId)) : value,
            ]),
          );
        }
      }
      if (part) {
        const body = entry[part];
        if (body === undefined) {
          output.body = null;
          output.note = `No ${part.replace('_', ' ')} was captured (not textual, too large, or none sent).`;
        } else {
          const safeBody = redactSecret(body, secretsFor(tabId));
          if (safeBody.length > MAX_INLINE_NETWORK_BODY) {
            const destination = requestedPath
              ? await resolveWorkspaceWrite(requestedPath)
              : await resolveWorkspaceWrite(`artifacts/network-${tabId}-${index}.txt`);
            if (!destination) return textResult({ status: 'path_not_allowed', path: requestedPath });
            await fs.writeFile(destination, safeBody, 'utf8');
            output.body = null;
            output.path = destination;
            output.note = `Body is ${safeBody.length} chars and was written to the workspace.`;
          } else {
            output.body = safeBody;
          }
        }
      }
      delete output.request_body;
      delete output.response_body;
      return textResult(output);
    });

  register('login', 'Log in to configured portal',
    'Use a configured portal id; username and password are read server-side from CONNECTORS_CREDS_DIR/PORTAL_CREDENTIALS_JSON and never returned. If no password is configured, nothing is typed.',
    z.object({
      portal_id: z.string().min(1),
      ref: z.string().optional(),
      tabId: z.number().int().positive().optional(),
    }), async ({ portal_id, ref, tabId }) => {
      const credentials = await readPortalCredentials();
      const portal = credentials.find((entry) => entry.portal_id === portal_id);
      if (!portal) return textResult({ status: 'unknown_portal', portal_id });
      if (!portal.password) return textResult({ status: 'no_stored_password', portal_id });
      const active = tabId === undefined
        ? (await runtime.getTabs()).find((tab) => tab.active)
        : undefined;
      const resolvedTabId = tabId ?? (active ? tabNumber(active.id) : undefined);
      if (resolvedTabId === undefined) throw new Error('No active tab; open a portal before logging in.');
      const page = requirePage(runtime, resolvedTabId);
      if (!ref) await runtime.navigate(portal.login_url, resolvedTabId);
      const username = ref
        ? requireBrowserRef(page, ref)
        : frameFor(page).locator('input[type="email"], input[autocomplete="username"], input[name*="user" i], input[name*="email" i], input[type="text"]').first();
      const usernameVisible = await username.isVisible();
      if (!usernameVisible) {
        return textResult({
          status: 'no_login_form',
          portal_id,
          url: page.url(),
          tried: ref ? `ref:${ref}` : 'stored_login_url',
        });
      }
      const secrets = secretsFor(resolvedTabId);
      secrets.push(portal.password, portal.username);
      injectedSecrets.set(resolvedTabId, secrets);
      runtime.setSecretValues?.(resolvedTabId, secrets);
      let submitted = false;
      try {
        submitted = await runWithMcpSource(runtime, resolvedTabId, async () => {
          await username.fill(portal.username);
          let password = frameFor(page).locator('input[type="password"]').first();
          if (await password.isVisible()) {
            await password.fill(portal.password);
            await password.press('Enter');
            return true;
          }
          await username.press('Enter');
          password = frameFor(page).locator('input[type="password"]').first();
          try {
            await password.waitFor({ state: 'visible', timeout: 5000 });
          } catch (error) {
            if (error instanceof Error && /timeout/i.test(error.message)) return false;
            throw error;
          }
          await password.fill(portal.password);
          await password.press('Enter');
          return true;
        }, 600);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Login submission failed.';
        throw new Error(redactSecret(message, secrets));
      }
      if (!submitted) {
        return textResult({
          status: 'no_login_form',
          portal_id,
          url: page.url(),
          tried: ref ? `ref:${ref}` : 'stored_login_url',
        });
      }
      console.info(`portal credential injected portal_id=${portal_id} origin=${new URL(page.url()).origin}`);
      await reportMcpAction(runtime, resolvedTabId, 'login', ref);
      return textResult({ status: 'submitted', portal_id, url: page.url() });
    });

  register('wait_for', 'Wait for page condition',
    'Wait for text, selector, URL substring, response URL substring, or network idle; timeout returns ready=false. Optional read includes the resulting page.',
    z.object({
      tabId: z.number().int().positive(),
      text: z.string().optional(),
      selector: z.string().optional(),
      url: z.string().optional(),
      response: z.string().optional(),
      timeout_ms: z.number().int().positive().max(120000).default(8000),
      read: z.enum(['interactive', 'all', 'text']).optional(),
    }), async ({ tabId, text, selector, url, response, timeout_ms, read }) => {
      const page = requirePage(runtime, tabId);
      const frame = frameFor(page);
      try {
        if (text) await frame.getByText(text).first().waitFor({ state: 'visible', timeout: timeout_ms });
        else if (selector) await frame.locator(selector).waitFor({ state: 'visible', timeout: timeout_ms });
        else if (url) await page.waitForURL((value) => value.toString().includes(url), { timeout: timeout_ms });
        else if (response) await page.waitForResponse((value) => value.url().includes(response), { timeout: timeout_ms });
        else await page.waitForLoadState('networkidle', { timeout: timeout_ms });
        return textResult(read
          ? `{"ready":true}\n\n${await safeRead(page, read, {}, tabId)}`
          : { ready: true });
      } catch (error) {
        if (!(error instanceof Error) || !/timeout/i.test(error.message)) throw error;
        return textResult({ ready: false });
      }
    });

  register('download', 'Download file to workspace',
    'Click a download link/button by ref and save the resulting file under the configured workspace.',
    z.object({
      tabId: z.number().int().positive(),
      ref: z.string().min(1),
      path: z.string().min(1),
    }), async ({ tabId, ref, path: requestedPath }) => {
      const destination = await resolveWorkspaceWrite(requestedPath);
      if (!destination) return textResult({ status: 'path_not_allowed', path: requestedPath });
      const page = requirePage(runtime, tabId);
      const locator = requireBrowserRef(page, ref);
      const [download] = await runWithMcpSource(runtime, tabId, () =>
        Promise.all([page.waitForEvent('download'), locator.click()]),
      );
      await download.saveAs(destination);
      await reportMcpAction(runtime, tabId, 'download', ref);
      return textResult({ filename: download.suggestedFilename(), saved: destination });
    });

  register('list_frames', 'List browser frames',
    'List the page frames by index, name, and URL.', z.object({
      tabId: z.number().int().positive(),
    }), async ({ tabId }) => textResult(listBrowserFrames(requirePage(runtime, tabId))));

  register('switch_frame', 'Switch active frame',
    'Set the frame used by read_page, find, computer, and form_input. Use main/0 to return to the main document.',
    z.object({
      tabId: z.number().int().positive(),
      target: z.string(),
      read: z.enum(['interactive', 'all', 'text']).optional(),
    }), async ({ tabId, target, read }) => {
      const page = requirePage(runtime, tabId);
      const switched = switchBrowserFrame(page, target);
      const status = target.trim() === '' || target.toLowerCase() === 'main' || target === '0'
        ? 'reset'
        : switched ? 'switched' : 'unknown_frame';
      const result = { status, target };
      return textResult(read
        ? `${JSON.stringify(result)}\n\n${await safeRead(page, read, {}, tabId)}`
        : result);
    });

  register('set_dialog_mode', 'Set automatic dialog action',
    'Set the default action for browser dialogs opened later: accept or dismiss.',
    z.object({ mode: z.enum(['accept', 'dismiss']) }), async ({ mode }) => {
      if (!runtime.setDialogMode) throw new Error('Automatic dialog mode is unavailable.');
      runtime.setDialogMode(mode);
      return textResult({ status: 'set', mode });
    });

  register('last_dialog', 'Read last browser dialog',
    'Read the most recent native alert, confirm, or prompt on this tab.',
    z.object({ tabId: z.number().int().positive() }), async ({ tabId }) => {
      requirePage(runtime, tabId);
      return textResult(runtime.getLastDialog?.(tabId) || { status: 'none' });
    });

  register('click_and_fill_prompt', 'Click and fill prompt',
    'In one call, click a button by its accessible name that opens a JavaScript prompt, enter supplied text, and press OK.',
    clickAndFillPromptSchema, async (args) => clickAndFillPrompt(runtime, args));

  register('screenshot', 'Capture browser screenshot',
    'Save a PNG screenshot and return its URL. Return image data only when explicitly requested.',
    z.object({
      tabId: z.number().int().positive(),
      fullPage: z.boolean().optional(),
      read: z.enum(['interactive', 'all', 'text']).optional(),
      returnImage: z.boolean().optional(),
    }), async ({ tabId, fullPage, read, returnImage }) => {
      const page = requirePage(runtime, tabId);
      const content: CallToolResult['content'] = [];
      if (read) content.push({ type: 'text', text: await safeRead(page, read, {}, tabId) });
      const screenshot = await runtime.captureScreenshot(tabId, fullPage);
      content.push({ type: 'text', text: `Screenshot saved to ${screenshot.url}` });
      if (returnImage) {
        content.push({
          type: 'image',
          data: screenshot.image.toString('base64'),
          mimeType: 'image/png',
        });
      }
      await runtime.recordAction?.({ tabId, action: 'screenshot' });
      await runtime.notifySuggestions?.(tabId);
      return { content };
    });

  register('record_video', 'Record browser video',
    'Start or stop recording the browser viewport. The stopped recording is available at its returned URL.',
    z.object({
      action: z.enum(['start', 'stop']),
      tabId: z.number().int().positive().optional(),
    }), async ({ action, tabId }) => {
      if (!runtime.recordVideo) throw new Error('Video recording is not available in this browser runtime.');
      return textResult(await runtime.recordVideo(action, tabId));
    });

  register('handle_dialog', 'Respond to browser dialog',
    'For a JavaScript prompt, use accept with text/promptText to enter text and press OK; dismiss cancels.',
    z.object({
      tabId: z.number().int().positive(),
      action: z.enum(['accept', 'dismiss']),
      text: z.string().optional(),
      promptText: z.string().optional(),
    }), async ({ tabId, action, text, promptText }) => {
      if (!runtime.handleDialog) throw new Error('Dialog handling is not available in this browser runtime.');
      if (text !== undefined && promptText !== undefined && text !== promptText) {
        throw new Error('Provide either text or promptText, not conflicting values.');
      }
      await runtime.handleDialog(tabId, action, text ?? promptText);
      return textResult({
        tabId,
        action: action === 'accept' ? 'dialog_accept' : 'dialog_dismiss',
      });
    });

  register('run_recipe', 'Run saved browser recipe',
    'Run a stored, validated sequence from a workspace JSON file without model calls between steps. Recipes cannot execute JavaScript or move files.',
    z.object({
      path: z.string().min(1),
      params: z.record(z.string(), z.string()).default({}),
      tabId: z.number().int().positive().optional(),
    }), async ({ path: recipePath, params, tabId }) => {
      let resolved: string | null;
      try {
        resolved = await resolveWorkspaceRead(recipePath);
      } catch (error) {
        if (isMissingFile(error)) return textResult({ status: 'not_found', path: recipePath });
        throw error;
      }
      if (!resolved) return textResult({ status: 'path_not_allowed', path: recipePath });
      const stat = await fs.stat(resolved);
      if (!stat.isFile() || stat.size > 1024 * 1024) {
        return textResult({ status: 'invalid_recipe', reason: 'recipe must be a file no larger than 1 MiB' });
      }
      let recipe: unknown;
      try {
        recipe = JSON.parse(await fs.readFile(resolved, 'utf8'));
      } catch (error) {
        return textResult({
          status: 'invalid_recipe',
          reason: error instanceof Error ? `not valid JSON: ${error.message}` : 'not valid JSON',
        });
      }
      const recipeDocument = recordValue(recipe);
      if (!recipeDocument || !Array.isArray(recipeDocument.steps) || recipeDocument.steps.length === 0) {
        return textResult({ status: 'invalid_recipe', reason: "recipe needs a non-empty 'steps' list" });
      }
      const allowedTools = new Set([
        'navigate', 'computer', 'read_page', 'get_page_text', 'find',
        'form_input', 'wait_for', 'login',
      ]);
      const steps = recipeDocument.steps;
      const rawParams = recipeDocument.params ?? [];
      if (!Array.isArray(rawParams) || rawParams.some((value) => typeof value !== 'string')) {
        return textResult({ status: 'invalid_recipe', reason: "'params' must be a list of names" });
      }
      const declaredParams = rawParams as string[];
      const missing = declaredParams.filter((name) => !(name in params));
      if (missing.length) return textResult({ status: 'missing_params', missing, steps_run: 0 });
      let lastTree: string | undefined;
      const extracted: Array<{ tool: string; output: string }> = [];
      const interpolate = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(interpolate);
        if (typeof value === 'object' && value !== null) {
          return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, interpolate(child)]));
        }
        if (typeof value === 'string' && value.startsWith('param:')) {
          const key = value.slice('param:'.length);
          if (!(key in params)) throw new Error(`Recipe needs parameter '${key}', which was not supplied.`);
          return params[key];
        }
        return value;
      };
      let resolvedTabId = tabId;
      if (resolvedTabId === undefined) {
        const active = (await runtime.getTabs()).find((entry) => entry.active);
        if (!active) throw new Error('No active tab to run the recipe.');
        resolvedTabId = tabNumber(active.id);
      }
      for (let index = 0; index < steps.length; index++) {
        const step = steps[index];
        const stepRecord = recordValue(step);
        if (!stepRecord) {
          return textResult({ status: 'step_failed', failed_at: index, reason: 'step must be an object', steps_run: index, extracted });
        }
        const name = stepRecord.name;
        if (typeof name !== 'string') {
          return textResult({ status: 'step_failed', failed_at: index, reason: 'step must have a name', steps_run: index, extracted });
        }
        const input = stepRecord.input ?? {};
        if (!allowedTools.has(name) || !dispatch.has(name) || name === 'browser_batch') {
          return textResult({ status: 'step_failed', failed_at: index, tool: name, reason: 'tool is not allowed in a recipe', steps_run: index, extracted });
        }
        if (typeof input !== 'object' || input === null || Array.isArray(input)) {
          return textResult({ status: 'step_failed', failed_at: index, tool: name, reason: 'input must be an object', steps_run: index, extracted });
        }
        try {
          const substituted = interpolate(input);
          const args = recordValue(substituted);
          if (!args) throw new Error('input must be an object.');
          args.tabId ??= resolvedTabId;
          delete args.read;
          const target = stepRecord.target;
          if (target !== undefined) {
            if (!['computer', 'form_input', 'login'].includes(name) || !lastTree ||
                typeof target !== 'object' || target === null) {
              throw new Error('target requires a supported tool and a prior read_page step.');
            }
            const wanted = recordValue(target);
            if (!wanted || Object.keys(wanted).some((key) => !['role', 'name', 'nth'].includes(key)) ||
                (!('role' in wanted) && !('name' in wanted))) {
              throw new Error('target must name role and/or name, with optional nth.');
            }
            const matches = lastTree.split('\n').filter((line) => {
              const roleMatch = /^\s*-\s+([^\s"]+)/.exec(line)?.[1];
              const nameMatch = /"((?:[^"\\]|\\.)*)"/.exec(line)?.[1]?.replace(/\\"/g, '"');
              return (!wanted.role || wanted.role === roleMatch) &&
                (wanted.name === undefined || wanted.name === nameMatch) &&
                /\[ref=e\d+\]/.test(line);
            });
            const nth = wanted.nth === undefined
              ? (matches.length === 1 ? 0 : -1)
              : typeof wanted.nth === 'number' ? wanted.nth : -1;
            if (!Number.isInteger(nth) || nth < 0 || !matches[nth]) {
              throw new Error('target was missing or ambiguous; refine role/name/nth.');
            }
            const ref = /\[ref=(e\d+)\]/.exec(matches[nth])?.[1];
            if (!ref) throw new Error('target has no current ref.');
            args.ref = ref;
          }
          if (name === 'computer') {
            const action = args.action;
            if (!['left_click', 'type', 'key', 'scroll', 'wait', 'scroll_to'].includes(String(action))) {
              throw new Error('computer action is not allowed in a recipe.');
            }
          }
          const handler = dispatch.get(name);
          if (!handler) throw new Error(`Recipe step '${name}' has no executor.`);
          const result = await handler(args);
          if (result.isError) throw new Error(result.content.map((block) => block.type === 'text' ? block.text : '').join('\n'));
          const text = result.content.map((block) => block.type === 'text' ? block.text : '').join('\n');
          if (name === 'read_page') lastTree = text;
          if (['read_page', 'get_page_text', 'find'].includes(name)) extracted.push({ tool: name, output: text });
          if (name === 'wait_for' && text.includes('"ready": false')) {
            throw new Error('waited for the page to change and it did not');
          }
          if (name === 'navigate' && /"page_state":\s*"(?!ok")[^"]+"/.test(text)) {
            throw new Error('navigation landed on a bot wall');
          }
        } catch (error) {
          return textResult({
            status: 'step_failed',
            failed_at: index,
            tool: name,
            reason: error instanceof Error ? error.message : 'Unknown recipe step error',
            steps_run: index,
            extracted,
          });
        }
      }
      return textResult({ status: 'ok', steps_run: steps.length, extracted });
    });

  register('browser_batch', 'Run browser actions in sequence',
    'Run any other registered browser tool as {name, input}, in order and in one round trip. Stops at the first error.',
    z.object({
      actions: z.array(z.object({
        name: z.string().min(1),
        input: z.record(z.string(), z.unknown()).default({}),
      })).min(1).max(50),
    }), async ({ actions }) => {
      const content: CallToolResult['content'] = [];
      for (let index = 0; index < actions.length; index++) {
        const step = actions[index];
        const name = (step.name.split('__').pop() || step.name).replace(/^rbmcp-/, '');
        const handler = name === 'browser_batch' ? undefined : dispatch.get(name);
        if (!handler) {
          content.push({ type: 'text', text: `Step ${index + 1} (${name}) failed: unknown tool or nested browser_batch.` });
          return { content, isError: true };
        }
        try {
          const result = await handler(step.input);
          content.push({ type: 'text', text: `#${index + 1} ${name}` }, ...result.content);
          if (result.isError) return { content, isError: true };
        } catch (error) {
          content.push({
            type: 'text',
            text: `Step ${index + 1} (${name}) failed: ${
              error instanceof Error ? error.message : 'Unknown browser action error'
            }`,
          });
          return { content, isError: true };
        }
      }
      return { content };
    });

  return mcp;
}

export function registerMcpImplementation(app: Express, runtime: BrowserMcpRuntime): void {
  app.post('/mcp', async (req, res) => {
    const mcp = createMcpServer(runtime);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('MCP request failed', error);
      if (!res.headersSent) {
        res.status(500).json({
          error: error instanceof Error ? error.message : 'MCP request failed',
        });
      }
    } finally {
      await mcp.close();
    }
  });

  app.get('/mcp', (_req, res) => {
    res.set('Allow', 'POST').status(405).json({ error: 'MCP endpoint accepts POST requests only.' });
  });

  app.delete('/mcp', (_req, res) => {
    res.set('Allow', 'POST').status(405).json({ error: 'MCP endpoint is stateless.' });
  });
}
