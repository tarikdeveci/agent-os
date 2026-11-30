import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderContext, approxTokens, findBannedDashes } from '../scripts/context.mjs';

const ctx = { core: 'C', claude: 'X', codex: 'Y' };

test('renderContext claude carries marker, core and claude text only', () => {
  const out = renderContext('claude', ctx);
  assert.ok(out.split('\n')[0].includes('agent-os: managed file'));
  assert.ok(out.includes('C'));
  assert.ok(out.includes('X'));
  assert.ok(!out.includes('Y'));
});

test('renderContext codex carries codex text only', () => {
  const out = renderContext('codex', ctx);
  assert.ok(out.includes('Y'));
  assert.ok(!out.includes('X'));
});

test('approxTokens rounds up chars / 4', () => {
  assert.equal(approxTokens('abcd'), 1);
  assert.equal(approxTokens('abcde'), 2);
});

test('findBannedDashes returns 1-based line numbers', () => {
  assert.deepEqual(findBannedDashes('a\nb \u2014 c\nd \u2013'), [2, 3]);
});
