import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { hookCommand, mergeHooks, mergeSettings, readSettings } from '../scripts/sync-hooks.mjs';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'sync-hooks.mjs');
const REPO = 'C:\\x\\agent-os';

// Shape mirrors the live files: gstack Stop hook and devir-otomatik StopFailure hook.
const fixture = () => ({
  permissions: { allow: ['Bash(ls)'] },
  hooks: {
    Stop: [{ hooks: [{ type: 'command', command: 'bash /c/u/.claude/skills/gstack/hosts/claude/hooks/timeline-stop-hook', timeout: 5 }] }],
    StopFailure: [{ matcher: 'rate_limit|billing_error', hooks: [{ type: 'command', command: 'node C:/u/.claude/fallback/devir-otomatik.mjs', timeout: 60 }] }],
  },
  theme: 'dark',
});

async function withTmp(fn) {
  const d = await mkdtemp(path.join(os.tmpdir(), 'agent-os-test-'));
  try { await fn(d); } finally { await rm(d, { recursive: true, force: true }); }
}
const run = (home, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], {
  encoding: 'utf8', env: { ...process.env, AGENT_OS_TARGET_HOME: home },
});

test('hookCommand: forward slashes, quoted path', () => {
  assert.equal(hookCommand('C:\\a\\agent-os', 'x.mjs'), 'node "C:/a/agent-os/scripts/hooks/x.mjs"');
});

test('mergeHooks: idempotent', () => {
  const once = mergeHooks(fixture(), REPO);
  assert.deepEqual(mergeHooks(once, REPO), once);
});

test('mergeHooks: foreign Stop and StopFailure entries survive, ours are added', () => {
  const out = mergeHooks(fixture(), REPO);
  assert.match(out.hooks.Stop[0].hooks[0].command, /timeline-stop-hook/);
  assert.match(out.hooks.StopFailure[0].hooks[0].command, /devir-otomatik\.mjs/);
  assert.equal(out.hooks.StopFailure[0].matcher, 'rate_limit|billing_error');
  for (const ev of ['SubagentStart', 'SubagentStop', 'Stop', 'StopFailure']) {
    const ours = out.hooks[ev].filter((g) => g.hooks.some((h) => h.command.includes('agent-os/scripts/hooks/events.mjs')));
    assert.equal(ours.length, 1, ev);
    assert.equal(ours[0].matcher, undefined);
    assert.equal(ours[0].hooks[0].timeout, 5);
  }
  const pre = out.hooks.PreToolUse;
  assert.equal(pre.length, 1);
  assert.equal(pre[0].matcher, 'Agent|Task');
  assert.match(pre[0].hooks[0].command, /policy-agent\.mjs"$/);
  assert.equal(out.theme, 'dark');
  assert.deepEqual(out.permissions, fixture().permissions);
});

test('mergeHooks: moved repo path replaces old entries, input not mutated', () => {
  const first = mergeHooks(fixture(), 'C:\\old\\agent-os');
  const snap = structuredClone(first);
  const out = mergeHooks(first, REPO);
  assert.deepEqual(first, snap);
  assert.equal(JSON.stringify(out).includes('C:/old/'), false);
});

test('statusLine: missing or ours is written, foreign is kept with warning', () => {
  const a = mergeSettings(fixture(), REPO);
  assert.equal(a.settings.statusLine.command, 'node "C:/x/agent-os/scripts/hooks/statusline.mjs"');
  assert.equal(a.warnings.length, 0);
  const foreign = { ...fixture(), statusLine: { type: 'command', command: 'bash my-line.sh' } };
  const b = mergeSettings(foreign, REPO);
  assert.deepEqual(b.settings.statusLine, foreign.statusLine);
  assert.equal(b.warnings.length, 1);
});

test('readSettings: BOM is stripped, broken JSON throws, missing is {}', () => withTmp(async (d) => {
  await writeFile(path.join(d, 'a.json'), '\uFEFF{"theme":"dark"}');
  assert.deepEqual(await readSettings(path.join(d, 'a.json')), { theme: 'dark' });
  await writeFile(path.join(d, 'b.json'), '{oops');
  await assert.rejects(readSettings(path.join(d, 'b.json')));
  assert.deepEqual(await readSettings(path.join(d, 'none.json')), {});
}));

test('CLI: dry run writes nothing, --yes writes both (missing file is created)', () => withTmp(async (d) => {
  await mkdir(path.join(d, '.claude'));
  const f1 = path.join(d, '.claude', 'settings.json');
  const f2 = path.join(d, '.claude-hesap2', 'settings.json');
  await writeFile(f1, JSON.stringify(fixture()));
  let r = run(d);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /settings\.json: update/);
  assert.match(r.stdout, /settings\.json: create/);
  assert.equal(await readFile(f1, 'utf8'), JSON.stringify(fixture()));
  r = run(d, '--yes');
  assert.equal(r.status, 0, r.stderr);
  const t1 = await readFile(f1, 'utf8');
  assert.ok(t1.endsWith('}\n'));
  assert.match(t1, /\n {2}"hooks"/);
  assert.equal(JSON.parse(await readFile(f2, 'utf8')).hooks.PreToolUse[0].matcher, 'Agent|Task');
  r = run(d);
  assert.match(r.stdout, /: same/);
}));

test('CLI: broken JSON exits nonzero and leaves every file untouched', () => withTmp(async (d) => {
  await mkdir(path.join(d, '.claude'));
  await mkdir(path.join(d, '.claude-hesap2'));
  const f1 = path.join(d, '.claude', 'settings.json');
  const f2 = path.join(d, '.claude-hesap2', 'settings.json');
  await writeFile(f1, JSON.stringify(fixture()));
  await writeFile(f2, '{broken');
  const r = run(d, '--yes');
  assert.notEqual(r.status, 0);
  assert.equal(await readFile(f1, 'utf8'), JSON.stringify(fixture()));
  assert.equal(await readFile(f2, 'utf8'), '{broken');
}));
