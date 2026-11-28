import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { planWrite, markSkill } from '../scripts/sync-context.mjs';
import { diffText } from '../scripts/diff.mjs';
import { ROOT, CONTEXT_MARKER } from '../scripts/lib.mjs';

async function withTmp(fn) {
  const d = await mkdtemp(path.join(os.tmpdir(), 'agent-os-test-'));
  try { await fn(d); } finally { await rm(d, { recursive: true, force: true }); }
}

test('planWrite: missing file is create', () => withTmp(async (d) => {
  const r = await planWrite(path.join(d, 'x.md'), 'new\n');
  assert.equal(r.action, 'create');
}));

test('planWrite: identical content is same with empty diff', () => withTmp(async (d) => {
  const f = path.join(d, 'x.md');
  const body = `<!-- ${CONTEXT_MARKER} -->\nbody\n`;
  await writeFile(f, body);
  const r = await planWrite(f, body);
  assert.equal(r.action, 'same');
  assert.equal(r.diff, '');
}));

test('planWrite: unmarked file is refused unless adopt', () => withTmp(async (d) => {
  const f = path.join(d, 'x.md');
  await writeFile(f, 'hand written\n');
  assert.equal((await planWrite(f, 'new\n')).action, 'refuse');
  assert.equal((await planWrite(f, 'new\n', { adopt: true })).action, 'update');
}));

test('planWrite: marked file with different content is update', () => withTmp(async (d) => {
  const f = path.join(d, 'x.md');
  await writeFile(f, `<!-- ${CONTEXT_MARKER} -->\nold\n`);
  assert.equal((await planWrite(f, `<!-- ${CONTEXT_MARKER} -->\nnew\n`)).action, 'update');
}));

test('diffText shows removed and added lines', async () => {
  const out = await diffText('a\n', 'b\n', 'x');
  assert.match(out, /^-a$/m);
  assert.match(out, /^\+b$/m);
});

test('markSkill puts the marker after frontmatter', () => {
  const out = markSkill('---\nname: x\n---\nbody\n');
  assert.ok(out.split('\n')[3].includes(CONTEXT_MARKER));
});

test('CLI writes only under AGENT_OS_TARGET_HOME and only with --yes', () => withTmp(async (d) => {
  const script = path.join(ROOT, 'scripts', 'sync-context.mjs');
  const env = { ...process.env, AGENT_OS_TARGET_HOME: d };
  const dry = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  assert.equal(dry.status, 0);
  await assert.rejects(readFile(path.join(d, '.claude', 'CLAUDE.md')));
  const real = spawnSync(process.execPath, [script, '--yes'], { env, encoding: 'utf8' });
  assert.equal(real.status, 0);
  assert.ok((await readFile(path.join(d, '.claude', 'CLAUDE.md'), 'utf8')).includes(CONTEXT_MARKER));
  assert.ok((await readFile(path.join(d, '.codex', 'AGENTS.md'), 'utf8')).includes(CONTEXT_MARKER));
}));
