import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { evaluate, regressions, costOf, readJsonl, targetClass, formatReport } from '../evals/routing/metrics.mjs';
import { runEval } from '../evals/routing/run.mjs';

const W = { opus: 5, sonnet: 1, haiku: 0.3, codex: 1, interactive: 1 };
const row = (id, kind, expect) => ({ id, task: { kind }, expect });

test('evaluate scores each field, folds claude2 into claude, fills the confusion matrix and cost', () => {
  const predict = (t) => ({
    review: { target: 'codex', model: null, method: 'worker', approval: false, rule_id: 'review' },
    research: { target: 'claude2', model: 'sonnet', method: 'worker', approval: false, rule_id: 'rc' },
    architecture: { target: 'claude', model: 'sonnet', method: 'worker', approval: true, rule_id: 'default' },
  })[t.kind];
  const res = evaluate([
    row('a', 'review', { target: 'codex', model: null, method: 'worker', approval: false }),
    row('b', 'research', { target: 'claude', model: 'sonnet' }),
    row('c', 'architecture', { target: 'interactive', model: 'opus', method: 'single', approval: false }),
  ], predict, W);
  assert.deepEqual([res.target.hit, res.target.n], [2, 3]);
  assert.deepEqual([res.model.hit, res.model.n], [2, 3]);
  assert.deepEqual([res.method.hit, res.method.n], [1, 2], 'b has no method label, so it is not scored');
  assert.equal(res.approval.acc, 0.5);
  assert.equal(res.confusion.claude.claude, 1);
  assert.equal(res.confusion.interactive.claude, 1);
  assert.deepEqual(res.cost, { predicted: 3, expected: 7 });
  assert.equal(res.misses.length, 1);
  assert.deepEqual(res.misses[0].wrong, ['target', 'model', 'method', 'approval']);
  assert.match(formatReport('gold', res), /ıska c \[default\]: target interactive yerine claude/);
});

test('a throwing predict is an error, not a crash', () => {
  const res = evaluate([row('x', 'bad', { target: 'codex' })], () => { throw new TypeError('kind'); }, W);
  assert.deepEqual(res.errors, [{ id: 'x', error: 'kind' }]);
  assert.equal(res.target.acc, 0, 'an error counts as a miss');
  assert.equal(res.model.n, 0, 'unlabelled fields stay unscored');
});

test('costOf, targetClass and regressions', () => {
  assert.equal(costOf({ target: 'codex', model: 'opus' }, W), 1);
  assert.equal(costOf({ target: 'interactive', model: 'opus' }, W), 5);
  assert.equal(costOf({ target: 'claude', model: 'haiku' }, W), 0.3);
  assert.equal(costOf({ target: 'claude', model: 'yeni' }, W), 1);
  assert.equal(targetClass('claude2'), 'claude');
  assert.deepEqual(regressions(null, { target: { acc: 0 } }), []);
  assert.deepEqual(regressions({ target: { acc: 1 }, model: { acc: 0.5 } }, { target: { acc: 0.9 }, model: { acc: 0.6 } }),
    [{ field: 'target', was: 1, now: 0.9 }]);
});

test('readJsonl skips bad lines and rows without a target', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-os-eval-'));
  try {
    const f = path.join(dir, 'gold.jsonl');
    writeFileSync(f, '{bad\n{"task":{}}\n{"task":{"kind":"review"},"expect":{"target":"codex"}}\r\n\n');
    const { rows, bad } = readJsonl(f);
    assert.equal(rows.length, 1);
    assert.equal(bad, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the shipped gold set matches routing/rules.json', () => {
  const { gold } = runEval();
  assert.ok(gold.n >= 15);
  assert.deepEqual(gold.errors, []);
  assert.deepEqual(gold.misses, []);
});

test('cli: exit 1 when gold accuracy drops, --accept stores the lower score', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-os-eval-'));
  const env = { ...process.env, AGENT_OS_HOME: dir };
  const cli = path.resolve('evals/routing/run.mjs');
  const gold = path.join(dir, 'gold.jsonl');
  const line = (target) => JSON.stringify({ id: 'r', task: { kind: 'review' }, expect: { target } });
  try {
    writeFileSync(gold, `${line('codex')}\n`);
    const ok = JSON.parse(execFileSync(process.execPath, [cli, '--dir', dir, '--json'], { env, encoding: 'utf8' }));
    assert.equal(ok.sets.gold.target.acc, 1);
    writeFileSync(gold, `${line('claude')}\n`);
    const bad = spawnSync(process.execPath, [cli, '--dir', dir], { env, encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /UYARI: altın sette target isabeti %100 -> %0/);
    assert.equal(spawnSync(process.execPath, [cli, '--dir', dir, '--accept'], { env }).status, 0);
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'eval', 'routing-last.json'), 'utf8')).target.acc, 0);
    assert.equal(spawnSync(process.execPath, [cli, '--dir', dir], { env }).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('retrievalPredict leaves the row out of its own neighbours and compareLines shows both runs', async () => {
  const { openDb } = await import('../hub/db.mjs');
  const { retrievalPredict, compareLines } = await import('../evals/routing/run.mjs');
  const db = await openDb(':memory:');
  const ins = db.prepare(`INSERT INTO runs (id, source, method, target, status, task, score) VALUES (?, 'hub', 'worker', 'codex', 'done', ?, ?)`);
  for (const i of [1, 2, 3, 4]) ins.run(`hub-${i}`, 'modül tara ve bulgu çıkar', 5);
  const predict = retrievalPredict(db);
  const d = predict({ kind: 'other', text: 'modül tara' }, { id: 'hub-1', text: 'modül tara' });
  assert.deepEqual([d.target, d.rule_id], ['codex', 'similar']);
  assert.ok(!d.similar_runs.some((r) => r.id === 'hub-1'));
  db.close();
  const off = { gold: { target: { acc: 0.5 }, model: { acc: 1 }, method: { acc: null } } };
  const on = { gold: { target: { acc: 0.75 }, model: { acc: 1 }, method: { acc: null } } };
  assert.match(compareLines(off, on), /gold\s+%50 %100\s+-\s+\|\s+%75 %100\s+-/);
});
