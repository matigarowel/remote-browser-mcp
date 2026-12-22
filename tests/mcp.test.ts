import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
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
  const runtime: BrowserMcpRuntime = {
    async getTabs() {
      return [{ id: 'tab-7', title: 'Example', url: 'https://example.com', active: true }];
    },
    getPage() {
      return null;
    },
    async createTab() {
      return { tabId: 8, url: 'about:blank', title: '' };
    },
    async closeTab() {},
    async navigate(url, tabId) {
      return { tabId: tabId ?? 7, url, title: 'Example' };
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
    assert(tools.some((tool) => tool.name === 'navigate'));
    assert(tools.some((tool) => tool.name === 'computer'));
    assert(tools.some((tool) => tool.name === 'browser_batch'));

    const tabs = await client.callTool({ name: 'tabs_context_mcp', arguments: {} });
    assert.match(firstText(tabs), /"tabId": 7/);

    const navigation = await client.callTool({
      name: 'navigate',
      arguments: { url: 'https://example.com', tabId: 7 },
    });
    assert.match(firstText(navigation), /"url": "https:\/\/example\.com"/);
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});
