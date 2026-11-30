import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWED_MODELS, parseAgent, renderCodex, loadAgents } from '../scripts/lib.mjs';

const mk = (extra) => `---\nname: a\ndescription: d\n${extra}---\n\nbody\n`;
const file = '/x/agents/software/a.md';

test('parseAgent rejects a missing model', () => {
  assert.throws(() => parseAgent(mk(''), file), /Missing or invalid 'model'/);
});

test('parseAgent rejects an unknown model', () => {
  assert.throws(() => parseAgent(mk('model: gpt\n'), file), /Missing or invalid 'model'/);
});

test('parseAgent accepts an allowed model', () => {
  assert.equal(parseAgent(mk('model: sonnet\n'), file).fm.model, 'sonnet');
});

test('renderCodex writes model line from codex_model', () => {
  const out = renderCodex({ fm: { name: 'a', description: 'd', codex_model: 'gpt-5' }, body: 'b' });
  assert.match(out, /^model = "gpt-5"$/m);
});

test('renderCodex omits model line without codex_model', () => {
  const out = renderCodex({ fm: { name: 'a', description: 'd' }, body: 'b' });
  assert.doesNotMatch(out, /^model = /m);
});

test('every real agent has an allowed model', async () => {
  const agents = await loadAgents();
  assert.equal(agents.length, 21);
  for (const a of agents) assert.ok(ALLOWED_MODELS.includes(a.fm.model), a.fm.name);
});
