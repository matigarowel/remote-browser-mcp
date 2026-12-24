import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveWorkspaceRead, resolveWorkspaceWrite } from '../browser-mcp-tools.js';

test('workspace paths reject traversal and the mounted credential directory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-browser-mcp-'));
  const workspace = path.join(root, 'workspace');
  const credentials = path.join(workspace, 'secrets');
  const previousWorkspace = process.env.WORKSPACE_ROOT;
  const previousCredentials = process.env.CONNECTORS_CREDS_DIR;

  try {
    await fs.mkdir(credentials, { recursive: true });
    await fs.writeFile(path.join(workspace, 'allowed.txt'), 'allowed');
    await fs.writeFile(path.join(credentials, 'portal.json'), 'secret');
    process.env.WORKSPACE_ROOT = workspace;
    process.env.CONNECTORS_CREDS_DIR = credentials;

    assert.equal(await resolveWorkspaceRead('allowed.txt'), path.join(workspace, 'allowed.txt'));
    assert.equal(await resolveWorkspaceRead('../outside.txt'), null);
    assert.equal(await resolveWorkspaceRead('secrets/portal.json'), null);
    assert.equal(await resolveWorkspaceWrite('../outside.txt'), null);
    assert.equal(
      await resolveWorkspaceWrite('artifacts/result.txt'),
      path.join(workspace, 'artifacts', 'result.txt'),
    );
    assert.equal(await resolveWorkspaceWrite('secrets/new-secret.txt'), null);
  } finally {
    if (previousWorkspace === undefined) delete process.env.WORKSPACE_ROOT;
    else process.env.WORKSPACE_ROOT = previousWorkspace;
    if (previousCredentials === undefined) delete process.env.CONNECTORS_CREDS_DIR;
    else process.env.CONNECTORS_CREDS_DIR = previousCredentials;
    await fs.rm(root, { recursive: true, force: true });
  }
});
