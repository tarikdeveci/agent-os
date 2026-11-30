import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { route, normalizeTask, pickAccount, recordDecision, loadRules, KINDS, TARGETS, METHODS } from '../hub/router.mjs';
import { openDb } from '../hub/db.mjs';

const q = (account, five_hour, age_min = 5) => ({ account, five_hour, seven_day: 10, resets_at: null, age_min });
const roomy = [q('claude', 20), q('claude2', 40), q('codex', 10)];

test('rules.json is well formed', () => {
  const raw = JSON.parse(readFileSync(fileURLToPath(new URL('../routing/rules.json', import.meta.url)), 'utf8'));
  const ids = new Set();
  for (const r of [...raw.rules, raw.default]) {
    assert.ok(r.id && !ids.has(r.id), `unique id ${r.id}`);
    ids.add(r.id);
    assert.ok(['interactive', 'claude', 'codex'].includes(r.target), r.id);
    assert.ok(METHODS.includes(r.method), r.id);
    assert.ok(r.reason, r.id);
    for (const k of r.when?.kind || []) assert.ok(KINDS.includes(k), `${r.id}: ${k}`);
  }
  assert.equal(loadRules().full_pct, 85);
});

test('design table 6.1: every row routes as designed', () => {
  const cases = [
    [{ kind: 'architecture' }, 'interactive', 'opus', 'single', 'architecture'],
    [{ kind: 'plan_multi', independent_tasks: 4 }, 'claude', 'sonnet', 'subagent_driven', 'plan-multi'],
    [{ kind: 'code_scoped', files_estimate: 3, writes: 'cwd' }, 'codex', null, 'worker', 'code-scoped'],
    [{ kind: 'review' }, 'codex', null, 'worker', 'review'],
    [{ kind: 'research' }, 'claude', 'sonnet', 'worker', 'research-content'],
    [{ kind: 'content' }, 'claude', 'sonnet', 'worker', 'research-content'],
    [{ kind: 'browser' }, 'interactive', null, 'single', 'browser'],
    [{ kind: 'code_scoped', needs_browser: true }, 'interactive', null, 'single', 'browser'],
  ];
  for (const [task, target, model, method, rule] of cases) {
    const d = route(task, { quota: roomy });
    assert.deepEqual([d.target, d.model, d.method, d.rule_id], [target, model, method, rule], JSON.stringify(task));
    assert.ok(TARGETS.includes(d.target));
    assert.ok(d.reason);
  }
});

test('codex rules carry sandbox and worktree; subagent plans split 2 + rest', () => {
  const c = route({ kind: 'code_scoped', writes: 'cwd' }, { quota: roomy });
  assert.deepEqual([c.sandbox, c.worktree], ['workspace-write', true]);
  const r = route({ kind: 'review' }, { quota: roomy });
  assert.deepEqual([r.sandbox, r.worktree], ['read-only', false]);
  const p = route({ kind: 'plan_multi', independent_tasks: 5 }, { quota: roomy });
  assert.deepEqual(p.split, { claude: 2, codex: 3 });
  const small = route({ kind: 'plan_multi', independent_tasks: 2 }, { quota: roomy });
  assert.equal(small.rule_id, 'default');
});

test('quota boundary: 84% is usable, 85% is full, both full goes to Codex', () => {
  assert.equal(route({ kind: 'research' }, { quota: [q('claude', 84), q('claude2', 90)] }).target, 'claude');
  assert.equal(route({ kind: 'research' }, { quota: [q('claude', 85), q('claude2', 30)] }).target, 'claude2');
  const both = route({ kind: 'research' }, { quota: [q('claude', 85), q('claude2', 99), q('codex', 10)] });
  assert.equal(both.target, 'codex');
  assert.match(both.reason, /Codex/);
  const plan = route({ kind: 'plan_multi', independent_tasks: 3 }, { quota: [q('claude', 90), q('claude2', 90)] });
  assert.deepEqual([plan.target, plan.split], ['codex', { claude: 0, codex: 3 }]);
});

test('stale or missing quota is unknown: not full, but known accounts win', () => {
  assert.equal(pickAccount([q('claude', 10, 45), q('claude2', 50)]).account, 'claude2');
  assert.equal(pickAccount([q('claude', 100, 45), q('claude2', 90)]).account, 'claude');
  assert.equal(pickAccount([q('claude', null, null), q('claude2', null, null)]).account, 'claude');
  assert.equal(pickAccount([]).account, 'claude');
  assert.equal(pickAccount([q('claude', 95), q('claude2', 88)]).account, null);
});

test('a full Codex hands codex work to the emptiest Claude account', () => {
  const d = route({ kind: 'review' }, { quota: [q('claude', 50), q('claude2', 20), q('codex', 92)] });
  assert.equal(d.target, 'claude2');
  assert.equal(d.model, 'sonnet');
  const all = route({ kind: 'review' }, { quota: [q('claude', 90), q('claude2', 90), q('codex', 92)] });
  assert.equal(all.target, 'codex');
  assert.match(all.reason, /dolu/);
});

test('risk 6.3: many files, outside writes, destructive, external action', () => {
  assert.deepEqual(route({ kind: 'code_scoped', files_estimate: 10 }, { quota: roomy }).risk, []);
  const d = route({ kind: 'code_scoped', files_estimate: 11, writes: 'outside', destructive: true, external_action: true }, { quota: roomy });
  assert.deepEqual(d.risk, ['files', 'outside_cwd', 'destructive', 'external_action']);
  assert.equal(d.approval, true);
  const t = route({ kind: 'other', text: 'eski dalı temizle: git push --force ve rm -rf build' }, { quota: roomy });
  assert.deepEqual(t.risk, ['destructive', 'external_action']);
  assert.equal(route({ kind: 'research', text: 'push notification araştır' }, { quota: roomy }).approval, false);
});

test('the similar-work hook can decide before the quota default', () => {
  const similar = () => ({ target: 'codex', model: null, method: 'worker', reason: 'benzer iş Codex ile iyi gitti' });
  const d = route({ kind: 'other' }, { quota: roomy, similar });
  assert.deepEqual([d.target, d.rule_id], ['codex', 'similar']);
  assert.equal(route({ kind: 'review' }, { quota: roomy, similar }).rule_id, 'review');
  assert.equal(route({ kind: 'other' }, { quota: roomy, similar: () => null }).rule_id, 'default');
});

test('normalizeTask rejects bad input at the boundary', () => {
  assert.throws(() => normalizeTask(null), /task/);
  assert.throws(() => normalizeTask({ kind: 'magic' }), /kind/);
  assert.throws(() => normalizeTask({ kind: 'review', files_estimate: -1 }), /files_estimate/);
  assert.throws(() => normalizeTask({ kind: 'review', writes: 'everywhere' }), /writes/);
  assert.throws(() => normalizeTask({ kind: 'review', text: 'x'.repeat(5000) }), /text/);
  const t = normalizeTask({ kind: 'browser', writes: true });
  assert.deepEqual([t.needs_browser, t.writes, t.independent_tasks], [true, 'cwd', 0]);
});

test('recordDecision writes route_decisions', async () => {
  const db = await openDb(':memory:');
  try {
    const task = normalizeTask({ kind: 'review', text: 'diff incele' });
    const d = route(task, { quota: roomy });
    const id = recordDecision(db, task, d, 'run-1');
    const row = db.prepare('SELECT * FROM route_decisions WHERE id = ?').get(id);
    assert.deepEqual([row.run_id, row.target, row.rule_id, JSON.parse(row.input).kind], ['run-1', 'codex', 'review', 'review']);
  } finally { db.close(); }
});

test('a window at 100% stays full until it resets, even with old numbers', () => {
  const later = Math.round(Date.now() / 1000) + 3600;
  const weekFull = { account: 'claude', five_hour: null, seven_day: 100, resets_at: null, seven_resets_at: later, age_min: 600 };
  assert.equal(pickAccount([weekFull, q('claude2', 60)]).account, 'claude2');
  // Fresh numbers at 100% weekly are full without a reset time too.
  assert.equal(pickAccount([{ ...q('claude', 5), seven_day: 100 }, q('claude2', 60)]).account, 'claude2');
  // Once the reset time passes the old numbers are just stale again.
  assert.equal(pickAccount([{ ...weekFull, seven_resets_at: 1 }, q('claude2', null, null)]).account, 'claude');
  assert.equal(pickAccount([weekFull, { ...weekFull, account: 'claude2' }]).account, null);
});
