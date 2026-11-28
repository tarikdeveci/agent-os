import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide } from '../scripts/hooks/policy.mjs';
import { markStart } from '../scripts/hooks/state.mjs';

const HOOK = fileURLToPath(new URL('../scripts/hooks/policy-agent.mjs', import.meta.url));
const registry = new Map([['implementer', 'sonnet'], ['researcher', 'sonnet'], ['tech-lead', 'opus'], ['drifter', 'inherit']]);
const ctx = (running = 0) => ({ running, registry });
const base = { description: 'do thing', prompt: 'please do the thing', subagent_type: 'implementer' };

const table = [
  ['fork bypasses everything', { ...base, subagent_type: 'fork', model: 'opus' }, 5, 'allow'],
  ['one running is fine', { ...base }, 1, 'allow'],
  ['two running denies', { ...base }, 2, 'deny', /en fazla 2 Claude/],
  ['rule order: running beats opus', { ...base, model: 'opus' }, 2, 'deny', /en fazla 2 Claude/],
  ['opus without marker denies', { ...base, model: 'opus' }, 0, 'deny', /\[opus-onayli\]/],
  ['opus with marker allows', { ...base, model: 'opus', prompt: 'x [opus-onayli]' }, 0, 'allow'],
  ['registry opus without model and marker denies', { ...base, subagent_type: 'tech-lead' }, 0, 'deny', /\[opus-onayli\]/],
  ['registry opus with marker allows', { ...base, subagent_type: 'tech-lead', prompt: 'x [opus-onayli]' }, 0, 'allow'],
  ['registry sonnet without model allows', { ...base, subagent_type: 'implementer' }, 0, 'allow'],
  ['sonnet explicit allows', { ...base, subagent_type: 'general-purpose', model: 'sonnet' }, 0, 'allow'],
  ['registry agent without model allows', { ...base }, 0, 'allow'],
  ['general-purpose without model denies', { ...base, subagent_type: 'general-purpose' }, 0, 'deny', /sabit modeli yok/],
  ['missing subagent_type without model denies', { description: 'd', prompt: 'p' }, 0, 'deny', /sabit modeli yok/],
  ['registry inherit without model denies', { ...base, subagent_type: 'drifter' }, 0, 'deny', /sabit modeli yok/],
  ['registry inherit with sonnet allows', { ...base, subagent_type: 'drifter', model: 'sonnet' }, 0, 'allow'],
  ['Explore without model allows', { ...base, subagent_type: 'Explore' }, 0, 'allow'],
  ['risky prompt denies', { ...base, prompt: 'then git push to origin' }, 0, 'deny', /\[onayli\]/],
  ['risky description denies', { ...base, description: 'sil old files' }, 0, 'deny', /Riskli/],
  ['risky with marker allows', { ...base, prompt: 'git push [onayli]' }, 0, 'allow'],
  ['word boundary: "deleted" is not risky', { ...base, prompt: 'the deleted flag' }, 0, 'allow'],
  ['model rule precedes risk rule', { ...base, subagent_type: 'general-purpose', prompt: 'rm -rf x' }, 0, 'deny', /sabit modeli yok/],
];
for (const [name, input, running, decision, re] of table) {
  test(`decide: ${name}`, () => {
    const r = decide(input, ctx(running));
    assert.equal(r.decision, decision);
    if (re) assert.match(r.reason, re);
  });
}

test('decide: tolerates garbage input', () => {
  assert.equal(decide(null, ctx()).decision, 'deny');
  assert.equal(decide({}, { running: 0, registry: new Map() }).decision, 'deny');
});

function tmp() { return mkdtempSync(path.join(os.tmpdir(), 'agent-os-policy-')); }
function run(home, input) {
  return spawnSync('node', [HOOK], {
    input, encoding: 'utf8',
    env: { ...process.env, AGENT_OS_HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
  });
}
function spool(home) {
  const dir = path.join(home, 'spool');
  return readdirSync(dir).flatMap((f) =>
    readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}

for (const bad of ['', '   ', 'not json', '[1,2']) {
  test(`hook: bad stdin ${JSON.stringify(bad)} exits 0 with empty stdout`, () => {
    const home = tmp();
    try {
      const r = run(home, bad);
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
}

test('hook: non-Agent tool is ignored', () => {
  const home = tmp();
  try {
    const r = run(home, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 's' }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('hook: deny prints PreToolUse decision JSON and logs PolicyDecision', () => {
  const home = tmp();
  try {
    const r = run(home, JSON.stringify({
      tool_name: 'Agent', session_id: 's1',
      tool_input: { description: 'd', prompt: 'p', subagent_type: 'general-purpose' },
    }));
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /sabit modeli yok/);
    const ev = spool(home).find((e) => e.event === 'PolicyDecision');
    assert.equal(ev.decision, 'deny');
    assert.equal(ev.session_id, 's1');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('hook: legacy Task name works; allow prints nothing', () => {
  const home = tmp();
  try {
    const r = run(home, JSON.stringify({
      tool_name: 'Task', session_id: 's1',
      tool_input: { description: 'd', prompt: 'p', subagent_type: 'Explore' },
    }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('hook: running count from state files triggers the concurrency deny', () => {
  const home = tmp();
  try {
    process.env.AGENT_OS_HOME = home;
    markStart('s2', 'a1', 'implementer');
    markStart('s2', 'a2', 'implementer');
    const r = run(home, JSON.stringify({
      tool_name: 'Agent', session_id: 's2',
      tool_input: { description: 'd', prompt: 'p', subagent_type: 'implementer' },
    }));
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /en fazla 2/);
  } finally { delete process.env.AGENT_OS_HOME; rmSync(home, { recursive: true, force: true }); }
});
