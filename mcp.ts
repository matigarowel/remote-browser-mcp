import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Express } from 'express';
import type { Page } from 'playwright';
import { z } from 'zod';

export interface McpTab {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserMcpRuntime {
  getTabs(): Promise<McpTab[]>;
  getPage(tabId?: number): Page | null;
  createTab(): Promise<{ tabId: number; url: string; title: string }>;
  closeTab(tabId: number): Promise<void>;
  navigate(url: string, tabId?: number): Promise<{ tabId: number; url: string; title: string }>;
}

const navigateSchema = z.object({
  url: z.string().min(1),
  tabId: z.number().int().positive().optional(),
});

const computerSchema = z.object({
  action: z.enum([
    'left_click',
    'right_click',
    'double_click',
    'type',
    'key',
    'scroll',
    'scroll_to',
    'hover',
    'left_click_drag',
    'screenshot',
    'wait',
  ]),
  tabId: z.number().int().positive(),
  selector: z.string().optional(),
  coordinate: z.tuple([z.number(), z.number()]).optional(),
  start_coordinate: z.tuple([z.number(), z.number()]).optional(),
  text: z.string().optional(),
  scroll_direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  scroll_amount: z.number().int().positive().max(100).optional(),
  duration: z.number().min(0).max(10).optional(),
  read: z.enum(['interactive', 'all', 'text']).optional(),
});

type ComputerArguments = z.infer<typeof computerSchema>;

function textResult(value: unknown): CallToolResult {
  return {
    content: [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }],
  };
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
  return page;
}

async function readPage(page: Page, mode: 'interactive' | 'all' | 'text'): Promise<string> {
  return mode === 'text'
    ? page.locator('body').innerText()
    : page.locator('body').ariaSnapshot();
}

async function runComputer(
  runtime: BrowserMcpRuntime,
  args: ComputerArguments,
): Promise<CallToolResult> {
  const page = requirePage(runtime, args.tabId);
  const target = args.selector ? page.locator(args.selector) : null;
  const coordinate = args.coordinate;
  const requireTarget = (): void => {
    if (!target && !coordinate) {
      throw new Error('Provide either selector or coordinate for this action.');
    }
  };

  if (args.action === 'left_click' || args.action === 'right_click' ||
      args.action === 'double_click') {
    requireTarget();
    const button = args.action === 'right_click' ? 'right' : 'left';
    const clickCount = args.action === 'double_click' ? 2 : 1;
    if (target) await target.click({ button, clickCount });
    else await page.mouse.click(coordinate![0], coordinate![1], { button, clickCount });
  } else if (args.action === 'type') {
    if (args.text === undefined) throw new Error('type requires text.');
    if (target) await target.fill(args.text);
    else await page.keyboard.insertText(args.text);
  } else if (args.action === 'key') {
    if (!args.text) throw new Error('key requires a key or key combination in text.');
    await page.keyboard.press(args.text);
  } else if (args.action === 'scroll') {
    requireTarget();
    if (target) await target.hover();
    else await page.mouse.move(coordinate![0], coordinate![1]);
    const amount = (args.scroll_amount ?? 5) * 100;
    const direction = args.scroll_direction ?? 'down';
    await page.mouse.wheel(
      direction === 'left' ? -amount : direction === 'right' ? amount : 0,
      direction === 'up' ? -amount : direction === 'down' ? amount : 0,
    );
  } else if (args.action === 'scroll_to') {
    if (!target) throw new Error('scroll_to requires selector.');
    await target.scrollIntoViewIfNeeded();
  } else if (args.action === 'hover') {
    requireTarget();
    if (target) await target.hover();
    else await page.mouse.move(coordinate![0], coordinate![1]);
  } else if (args.action === 'left_click_drag') {
    if (!coordinate || !args.start_coordinate) {
      throw new Error('left_click_drag requires start_coordinate and coordinate.');
    }
    await page.mouse.move(args.start_coordinate[0], args.start_coordinate[1]);
    await page.mouse.down();
    await page.mouse.move(coordinate[0], coordinate[1]);
    await page.mouse.up();
  } else if (args.action === 'screenshot') {
    const image = await page.screenshot({ type: 'png' });
    const content: CallToolResult['content'] = [
      { type: 'image', data: image.toString('base64'), mimeType: 'image/png' },
    ];
    if (args.read) {
      content.unshift({ type: 'text', text: await readPage(page, args.read) });
    }
    return { content };
  } else if (args.action === 'wait') {
    await page.waitForTimeout((args.duration ?? 1) * 1000);
  }

  const content: CallToolResult['content'] = [{
    type: 'text',
    text: `Completed ${args.action} on tab ${args.tabId}.`,
  }];
  if (args.read) {
    content.push({ type: 'text', text: await readPage(page, args.read) });
  }
  return { content };
}

function createMcpServer(runtime: BrowserMcpRuntime): McpServer {
  const mcp = new McpServer({
    name: 'remote-browser-mcp',
    version: '1.0.0',
  });

  mcp.registerTool('tabs_context_mcp', {
    title: 'List browser tabs',
    description: 'List open tabs in the shared browser. Tab ids are used by other tools.',
  }, async () => {
    const tabs = await runtime.getTabs();
    return textResult({
      tabs: tabs.map((tab) => ({
        tabId: tabNumber(tab.id),
        title: tab.title,
        url: tab.url,
        active: tab.active,
      })),
    });
  });

  mcp.registerTool('tabs_create_mcp', {
    title: 'Create browser tab',
    description: 'Open a new tab in the shared browser.',
  }, async () => {
    return textResult(await runtime.createTab());
  });

  mcp.registerTool('tabs_close_mcp', {
    title: 'Close browser tab',
    description: 'Close a browser tab by the numeric tabId returned by tabs_context_mcp.',
    inputSchema: { tabId: z.number().int().positive() },
  }, async ({ tabId }) => {
    await runtime.closeTab(tabId);
    return textResult({ closed: true, tabId });
  });

  mcp.registerTool('navigate', {
    title: 'Navigate browser',
    description: 'Navigate the active tab or tabId to a URL. An initial navigation starts the browser.',
    inputSchema: navigateSchema.shape,
  }, async ({ url, tabId }) => textResult(await runtime.navigate(url, tabId)));

  mcp.registerTool('read_page', {
    title: 'Read page accessibility tree',
    description: 'Read the page as an accessibility snapshot. Use CSS selectors with computer for interaction.',
    inputSchema: {
      tabId: z.number().int().positive(),
      max_chars: z.number().int().positive().max(100000).optional(),
    },
  }, async ({ tabId, max_chars }) => {
    const snapshot = await readPage(requirePage(runtime, tabId), 'all');
    const limit = max_chars ?? 50000;
    return textResult(snapshot.length > limit ? `${snapshot.slice(0, limit)}\n[truncated]` : snapshot);
  });

  mcp.registerTool('get_page_text', {
    title: 'Read page text',
    description: 'Read visible text from the active page body.',
    inputSchema: { tabId: z.number().int().positive() },
  }, async ({ tabId }) => textResult(await readPage(requirePage(runtime, tabId), 'text')));

  mcp.registerTool('computer', {
    title: 'Interact with browser',
    description: 'Click, type, scroll, hover, wait, or capture a screenshot. Use CSS selector or coordinates for targets.',
    inputSchema: computerSchema.shape,
  }, async (args) => runComputer(runtime, args));

  mcp.registerTool('browser_batch', {
    title: 'Run browser actions in sequence',
    description: 'Run navigate, read_page, get_page_text, and computer actions in order. Stops at the first error.',
    inputSchema: {
      actions: z.array(z.object({
        name: z.enum(['navigate', 'read_page', 'get_page_text', 'computer']),
        input: z.record(z.string(), z.unknown()),
      })).min(1).max(20),
    },
  }, async ({ actions }) => {
    const content: CallToolResult['content'] = [];
    for (let index = 0; index < actions.length; index++) {
      const step = actions[index];
      try {
        let result: CallToolResult;
        if (step.name === 'navigate') {
          const input = navigateSchema.parse(step.input);
          result = textResult(await runtime.navigate(
            input.url,
            input.tabId,
          ));
        } else if (step.name === 'read_page') {
          const tabId = z.object({ tabId: z.number().int().positive() }).parse(step.input).tabId;
          result = textResult(await readPage(requirePage(runtime, tabId), 'all'));
        } else if (step.name === 'get_page_text') {
          const tabId = z.object({ tabId: z.number().int().positive() }).parse(step.input).tabId;
          result = textResult(await readPage(requirePage(runtime, tabId), 'text'));
        } else {
          result = await runComputer(runtime, computerSchema.parse(step.input));
        }
        content.push(...result.content);
      } catch (error) {
        content.push({
          type: 'text',
          text: `Step ${index + 1} (${step.name}) failed: ${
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
