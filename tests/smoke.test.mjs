import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from '../scripts/lib.mjs';

test('context/claude.md exists and is not empty', async () => {
  const text = await readFile(path.join(ROOT, 'context', 'claude.md'), 'utf8');
  assert.ok(text.trim().length > 0);
});
