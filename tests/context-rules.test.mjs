import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadContext, renderContext, approxTokens, findBannedDashes, listContextFiles } from '../scripts/context.mjs';

const ctx = await loadContext();
const claude = renderContext('claude', ctx);
const codex = renderContext('codex', ctx);

// Task 2 measured the Claude render at 1653 tokens before the rewrite.
const BEFORE_CLAUDE_TOKENS = 1653;

test('claude render keeps every required rule', () => {
  for (const s of ['200k', 'docs/handoff', 'Uzun tire', 'Artifact', 'en fazla 2', 'subagent-driven',
    'codex skill', 'Junk kontrolü', 'graphify-out/', 'claude2',
    '%85', 'devretme', 'sonnet', 'Opus', 'devret durum']) {
    assert.ok(claude.includes(s), `claude render missing: ${s}`);
  }
});

test('claude render drops OmniRoute and the always-graphify block', () => {
  assert.ok(!claude.includes('OmniRoute'));
  assert.ok(!claude.includes('ALWAYS query the knowledge graph first'));
});

test('codex render has shared rules and no Claude-only content', () => {
  for (const s of ['200k', 'docs/handoff', 'Uzun tire', 'graphify-out/', 'Junk kontrolü']) {
    assert.ok(codex.includes(s), `codex render missing: ${s}`);
  }
  assert.ok(!codex.includes('~/.Codex'));
  assert.ok(!codex.includes('Artifact'));
});

test('no context file contains a banned dash', async () => {
  for (const f of await listContextFiles()) {
    assert.deepEqual(findBannedDashes(await readFile(f, 'utf8')), [], f);
  }
});

test('claude render is under 60% of the old token count', () => {
  const limit = Math.floor(BEFORE_CLAUDE_TOKENS * 0.6);
  assert.ok(approxTokens(claude) < limit, `${approxTokens(claude)} >= ${limit}`);
});
