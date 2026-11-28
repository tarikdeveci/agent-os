import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, utimesSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountName, enforceSpoolCap, markStart, markStop, runningCount } from '../scripts/hooks/state.mjs';

const EVENTS = fileURLToPath(new URL('../scripts/hooks/events.mjs', import.meta.url));

function tmp() { return mkdtempSync(path.join(os.tmpdir(), 'agent-os-hook-')); }

function run(home, input, env = {}) {
  return spawnSync('node', [EVENTS], {
    input,
    encoding: 'utf8',
    env: { ...process.env, AGENT_OS_HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), ...env },
  });
}

function spoolLines(home) {
  const dir = path.join(home, 'spool');
  return readdirSync(dir).flatMap((f) =>
    readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

test('SubagentStart is spooled with account claude', () => {
  const home = tmp();
  try {
    const r = run(home, JSON.stringify({ hook_event_name: 'SubagentStart', session_id: 's1', agent_id: 'a1', agent_type: 'implementer', cwd: '/x' }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    const lines = spoolLines(home);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].event, 'SubagentStart');
    assert.equal(lines[0].account, 'claude');
    assert.equal(lines[0].agent_type, 'implementer');
    assert.ok(!Number.isNaN(Date.parse(lines[0].ts)));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('CLAUDE_CONFIG_DIR ending in .claude-hesap2 gives claude2', () => {
  const home = tmp();
  try {
    run(home, JSON.stringify({ hook_event_name: 'SubagentStart', session_id: 's1', agent_id: 'a1', agent_type: 'x' }),
      { CLAUDE_CONFIG_DIR: path.join(home, '.claude-hesap2') });
    assert.equal(spoolLines(home)[0].account, 'claude2');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('last_assistant_message is truncated to 500 chars; StopFailure keeps error', () => {
  const home = tmp();
  try {
    run(home, JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 's1', agent_id: 'a1', agent_type: 'x', last_assistant_message: 'y'.repeat(800) }));
    run(home, JSON.stringify({ hook_event_name: 'StopFailure', session_id: 's1', error: 'rate_limit' }));
    const lines = spoolLines(home);
    assert.equal(lines[0].last_assistant_message.length, 500);
    assert.equal(lines[1].event, 'StopFailure');
    assert.equal(lines[1].error, 'rate_limit');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('runningCount tracks start/stop and ignores files older than 2 hours', () => {
  const home = tmp();
  const prev = process.env.AGENT_OS_HOME;
  process.env.AGENT_OS_HOME = home;
  try {
    for (const id of ['a', 'b']) {
      run(home, JSON.stringify({ hook_event_name: 'SubagentStart', session_id: 's1', agent_id: id, agent_type: 'x' }));
    }
    assert.equal(runningCount('s1'), 2);
    run(home, JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 's1', agent_id: 'a', agent_type: 'x' }));
    assert.equal(runningCount('s1'), 1);

    markStart('s2', 'old', 'x');
    const f = path.join(home, 'state', 'running', 's2', 'old.json');
    const old = new Date(Date.now() - 3 * 3600 * 1000);
    utimesSync(f, old, old);
    assert.equal(runningCount('s2'), 0);
    assert.equal(existsSync(f), false);
    markStop('s2', 'nope');
    assert.equal(existsSync(path.join(home, 'state', 'running', 's2')), false, 'empty session dir is removed');

    run(home, JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 's1', agent_id: 'b', agent_type: 'x' }));
    assert.equal(existsSync(path.join(home, 'state', 'running', 's1')), false, 'last stop removes the session dir');
  } finally {
    if (prev === undefined) delete process.env.AGENT_OS_HOME; else process.env.AGENT_OS_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test('enforceSpoolCap deletes oldest file first', () => {
  const d = tmp();
  try {
    const a = path.join(d, 'events-2026-01-01.jsonl');
    const b = path.join(d, 'events-2026-01-02.jsonl');
    writeFileSync(a, '12345678');
    writeFileSync(b, '12345678');
    utimesSync(a, new Date(Date.now() - 10000), new Date(Date.now() - 10000));
    enforceSpoolCap(d, 10);
    assert.deepEqual(readdirSync(d), ['events-2026-01-02.jsonl']);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('malformed or empty stdin exits 0 with empty stdout', () => {
  const home = tmp();
  try {
    for (const input of ['{nope', '']) {
      const r = run(home, input);
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '');
    }
    assert.equal(existsSync(path.join(home, 'spool')), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('empty agent_type is spooled but not tracked as running', () => {
  const home = tmp();
  try {
    run(home, JSON.stringify({ hook_event_name: 'SubagentStart', session_id: 's1', agent_id: 'a1', agent_type: '' }));
    assert.equal(spoolLines(home).length, 1);
    assert.equal(existsSync(path.join(home, 'state', 'running')), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('accountName handles backslash and trailing separator forms', () => {
  const bs = String.fromCharCode(92);
  const win = ['C:', 'Users', 'x', '.claude-hesap2'].join(bs);
  assert.equal(accountName({ CLAUDE_CONFIG_DIR: win }), 'claude2');
  assert.equal(accountName({ CLAUDE_CONFIG_DIR: win + bs }), 'claude2');
  assert.equal(accountName({ CLAUDE_CONFIG_DIR: 'C:/Users/x/.claude-hesap2/' }), 'claude2');
  assert.equal(accountName({ CLAUDE_CONFIG_DIR: ['C:', 'Users', 'x', '.claude'].join(bs) + bs }), 'claude');
  assert.equal(accountName({}), 'claude');
});

test('spool write failure still tracks running agent', () => {
  const home = tmp();
  try {
    writeFileSync(path.join(home, 'spool'), 'a file, so mkdir spool/ fails');
    const r = run(home, JSON.stringify({ hook_event_name: 'SubagentStart', session_id: 's1', agent_id: 'a1', agent_type: 'x' }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(readdirSync(path.join(home, 'state', 'running', 's1')).length, 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('enforceSpoolCap skips an unreadable entry instead of aborting', () => {
  const d = tmp();
  try {
    const a = path.join(d, 'events-2026-01-01.jsonl');
    const b = path.join(d, 'events-2026-01-02.jsonl');
    writeFileSync(a, '12345678');
    writeFileSync(b, '12345678');
    utimesSync(a, new Date(Date.now() - 10000), new Date(Date.now() - 10000));
    // a dangling symlink makes statSync throw ENOENT for that entry only
    try { symlinkSync(path.join(d, 'missing'), path.join(d, 'dangling')); } catch { return; }
    enforceSpoolCap(d, 10);
    assert.equal(existsSync(a), false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
