import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

test('Laya core implementation is present', () => {
  assert.equal(existsSync(new URL('../src/server.ts', import.meta.url)), true);
  assert.equal(existsSync(new URL('../src/laya/engine.ts', import.meta.url)), true);
  assert.equal(existsSync(new URL('../src/browser.ts', import.meta.url)), true);
});
