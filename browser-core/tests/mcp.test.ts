import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Page } from 'playwright';
import type { BrowserMcpRuntime } from '../mcp.js';
import { registerMcpImplementation } from '../mcp.js';

function firstText(result: unknown): string {
  assert(typeof result === 'object' && result !== null && 'content' in result);
  assert(Array.isArray(result.content));
  const block: unknown = result.content[0];
  assert(
    typeof block === 'object' &&
    block !== null &&
    'type' in block &&
    block.type === 'text' &&
    'text' in block &&
    typeof block.text === 'string',
  );
  return block.text;
}

test('Streamable HTTP exposes browser tools and routes calls to the shared runtime', async () => {
  const dialogResponses: Array<{ tabId: number; action: string; promptText?: string }> = [];
  const pageEvents = new EventEmitter();
  let resumeDialogClick: (() => void) | undefined;
  const triggerPrompt = (): Promise<void> => new Promise<void>((resolve) => {
    resumeDialogClick = resolve;
    pageEvents.emit('dialog', { type: () => 'prompt' });
  });
  const frame = {
    locator: () => ({ click: triggerPrompt }),
  };
  const page = Object.assign(pageEvents, {
    isClosed: () => false,
    screenshot: async () => Buffer.from('png'),
    locator: () => ({ click: triggerPrompt }),
    getByRole: () => ({ click: triggerPrompt }),
    mainFrame: () => frame,
    frames: () => [frame],
  }) as unknown as Page;
  const runtime: BrowserMcpRuntime = {
    async getTabs() {
      return [{ id: 'tab-7', title: 'Example', url: 'https://example.com', active: true }];
    },
    getPage() {
      return page;
    },
    async createTab() {
      return { tabId: 8, url: 'about:blank', title: '' };
    },
    async closeTab() {},
    async navigate(url, tabId) {
      return { tabId: tabId ?? 7, url, title: 'Example' };
    },
    async captureScreenshot() {
      return { url: '/screenshots/test.png', image: Buffer.from('png') };
    },
    async handleDialog(tabId, action, promptText) {
      dialogResponses.push({ tabId, action, promptText });
      resumeDialogClick?.();
      resumeDialogClick = undefined;
    },
    async recordVideo(action) {
      return action === 'start'
        ? { recordingId: 'recording-1' }
        : { recordingId: 'recording-1', url: '/recordings/recording-1' };
    },
  };
  const app = express();
  app.use(express.json());
  registerMcpImplementation(app, runtime);
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  assert(address && typeof address !== 'string');
  const client = new Client({ name: 'mcp-test', version: '1.0.0' }, { capabilities: {} });

  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)),
    );
    const { tools } = await client.listTools();
    const toolNames = new Set(tools.map((tool) => tool.name));
    for (const name of [
      'rbmcp-tabs_context_mcp', 'rbmcp-tabs_create_mcp', 'rbmcp-tabs_close_mcp',
      'rbmcp-navigate', 'rbmcp-read_page', 'rbmcp-get_page_text', 'rbmcp-find',
      'rbmcp-form_input', 'rbmcp-computer', 'rbmcp-read_console_messages',
      'rbmcp-read_network_requests', 'rbmcp-file_upload', 'rbmcp-resize_window',
      'rbmcp-javascript_tool', 'rbmcp-browser_batch',
      'get_network_request', 'login', 'wait_for', 'download', 'list_frames',
      'switch_frame', 'set_dialog_mode', 'last_dialog', 'run_recipe',
    ]) {
      assert(toolNames.has(name), `expected tool ${name}`);
    }
    const propertiesFor = (name: string): string[] => {
      const properties = tools.find((tool) => tool.name === name)?.inputSchema.properties;
      assert(typeof properties === 'object' && properties !== null, `missing schema for ${name}`);
      return Object.keys(properties).sort();
    };
    const requiredFor = (name: string): string[] => {
      const required = tools.find((tool) => tool.name === name)?.inputSchema.required;
      assert(Array.isArray(required), `missing required arguments for ${name}`);
      return required.sort();
    };
    assert.deepEqual(propertiesFor('rbmcp-navigate'), ['read', 'reason', 'tabId', 'url']);
    assert.deepEqual(requiredFor('rbmcp-navigate'), ['url']);
    assert.deepEqual(propertiesFor('rbmcp-read_page'), [
      'boxes', 'depth', 'filter', 'max_chars', 'ref_id', 'tabId',
    ]);
    assert.deepEqual(propertiesFor('rbmcp-computer'), [
      'action', 'coordinate', 'duration', 'modifiers', 'read', 'ref', 'region',
      'repeat', 'save_to_disk', 'scale', 'scroll_amount', 'scroll_direction',
      'start_coordinate', 'tabId', 'text',
    ]);
    assert.deepEqual(requiredFor('rbmcp-computer'), ['action', 'tabId']);
    assert.deepEqual(propertiesFor('rbmcp-file_upload'), ['paths', 'ref', 'tabId']);
    assert.deepEqual(requiredFor('rbmcp-file_upload'), ['paths', 'ref', 'tabId']);
    assert.deepEqual(propertiesFor('get_network_request'), [
      'index', 'part', 'path', 'raw_headers', 'reason', 'tabId',
    ]);
    assert.deepEqual(propertiesFor('run_recipe'), ['params', 'path', 'tabId']);
    assert(tools.some((tool) => tool.name === 'click_and_fill_prompt'));
    assert(tools.some((tool) => tool.name === 'screenshot'));
    assert(tools.some((tool) => tool.name === 'record_video'));
    assert(tools.some((tool) => tool.name === 'handle_dialog'));
    assert(tools.some((tool) => tool.name === 'rbmcp-browser_batch'));

    const tabs = await client.callTool({ name: 'rbmcp-tabs_context_mcp', arguments: {} });
    assert.match(firstText(tabs), /"tabId": 7/);

    const navigation = await client.callTool({
      name: 'rbmcp-navigate',
      arguments: { url: 'https://example.com', tabId: 7 },
    });
    assert.match(firstText(navigation), /"url": "https:\/\/example\.com"/);

    const batch = await client.callTool({
      name: 'rbmcp-browser_batch',
      arguments: {
        actions: [{
          name: 'rbmcp-navigate',
          input: { url: 'https://example.org', tabId: 7 },
        }],
      },
    });
    assert.match(JSON.stringify(batch), /example\.org/);

    const screenshot = await client.callTool({
      name: 'screenshot',
      arguments: { tabId: 7 },
    });
    assert(Array.isArray(screenshot.content));
    assert.equal(firstText(screenshot), 'Screenshot saved to /screenshots/test.png');
    assert.equal(
      screenshot.content.some((block) => block.type === 'image'),
      false,
    );

    const imageScreenshot = await client.callTool({
      name: 'screenshot',
      arguments: { tabId: 7, returnImage: true },
    });
    assert(Array.isArray(imageScreenshot.content));
    assert.deepEqual(imageScreenshot.content[1], {
      type: 'image',
      data: Buffer.from('png').toString('base64'),
      mimeType: 'image/png',
    });

    const computerScreenshot = await client.callTool({
      name: 'rbmcp-computer',
      arguments: { tabId: 7, action: 'screenshot' },
    });
    assert(Array.isArray(computerScreenshot.content));
    assert.equal(firstText(computerScreenshot), 'Screenshot saved to /screenshots/test.png');
    assert.equal(
      computerScreenshot.content.some((block) => block.type === 'image'),
      false,
    );

    const dialogTrigger = await client.callTool({
      name: 'rbmcp-computer',
      arguments: { tabId: 7, action: 'left_click', selector: 'a' },
    });
    assert.match(firstText(dialogTrigger), /A browser dialog opened/);

    const dialog = await client.callTool({
      name: 'handle_dialog',
      arguments: { tabId: 7, action: 'accept', text: 'approved' },
    });
    assert.match(firstText(dialog), /"action": "dialog_accept"/);

    await client.callTool({
      name: 'rbmcp-computer',
      arguments: { tabId: 7, action: 'left_click', selector: 'a' },
    });
    await client.callTool({
      name: 'handle_dialog',
      arguments: { tabId: 7, action: 'accept', promptText: 'legacy value' },
    });
    assert.deepEqual(dialogResponses, [
      { tabId: 7, action: 'accept', promptText: 'approved' },
      { tabId: 7, action: 'accept', promptText: 'legacy value' },
    ]);

    const directPrompt = await client.callTool({
      name: 'click_and_fill_prompt',
      arguments: { buttonName: 'Open Prompt', text: 'one-call value' },
    });
    assert.match(firstText(directPrompt), /"action": "dialog_accept"/);
    assert.deepEqual(dialogResponses[2], {
      tabId: 7,
      action: 'accept',
      promptText: 'one-call value',
    });

    const startedRecording = await client.callTool({
      name: 'record_video',
      arguments: { action: 'start', tabId: 7 },
    });
    assert.match(firstText(startedRecording), /"recordingId": "recording-1"/);

    const recording = await client.callTool({
      name: 'record_video',
      arguments: { action: 'stop', tabId: 7 },
    });
    assert.match(firstText(recording), /"url": "\/recordings\/recording-1"/);
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});
