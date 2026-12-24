import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildElementSuggestions } from '../../element-suggestions.js';

test('builds browser and page suggestions without mutating the page cache', () => {
  const pageElements = [
    { name: 'Email', type: 'input' as const },
    { name: 'Submit', type: 'button' as const },
  ];

  const first = buildElementSuggestions(pageElements, 2);
  const second = buildElementSuggestions(pageElements, 2);

  assert.deepEqual(first, [
    { name: 'Email', type: 'input' },
    { name: 'Submit', type: 'button' },
    { name: 'tab', type: 'browser-switch-page' },
    { name: 'tab', type: 'browser-new-page' },
  ]);
  assert.deepEqual(second, first);
  assert.deepEqual(pageElements, [
    { name: 'Email', type: 'input' },
    { name: 'Submit', type: 'button' },
  ]);
});

test('filters suggestions by name or type and only offers tab switching for multiple pages', () => {
  assert.deepEqual(
    buildElementSuggestions([{ name: 'Email', type: 'input' }], 1, 'browser'),
    [{ name: 'tab', type: 'browser-new-page' }],
  );
  assert.deepEqual(
    buildElementSuggestions([{ name: 'Email', type: 'input' }], 2, 'tab'),
    [
      { name: 'tab', type: 'browser-switch-page' },
      { name: 'tab', type: 'browser-new-page' },
    ],
  );
});
