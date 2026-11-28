import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../hub/db.mjs';
import { maskText, guessTask, observedLabel, modelFamily, extractCandidates, promote } from '../evals/routing/extract.mjs';
import { fieldFill, formatFill, readJsonl } from '../evals/routing/metrics.mjs';

test('maskText hides e-mails, tokens, phones, home-dir user names and given names', () => {
  const s = maskText('Ayşe ayse.k@example.com sk-abcdefghijklmnop 0532 123 45 67 C:\\Users\\ayse\\x ghp_' + 'a'.repeat(30), ['Ayşe']);
  assert.doesNotMatch(s, /example\.com|sk-abc|0532|\\ayse\\|ghp_a|Ayşe/);
  assert.match(s, /<email>/);
  assert.match(s, /<token>/);
  assert.match(s, /<tel>/);
  assert.match(s, /Users\\<user>/);
  assert.match(s, /<isim>/);
  assert.equal(maskText(null), '');
});

test('maskText also catches ASCII spellings of names and speakers in pasted chat logs', () => {
  const s = maskText('[10:53, 27.11.2026] Deniz Kaya: Isik gunaydin [9:01, 1/2/26] Can: tamam', ['Işık']);
  assert.equal(s, '[<zaman>] <kişi>: <isim> gunaydin [<zaman>] <kişi>: tamam');
  assert.equal(maskText('Tel: +90 (532) 123 45 67'), 'Tel: <tel>');
  assert.equal(maskText('tarih 27.11.2026, 3 dosya'), 'tarih 27.11.2026, 3 dosya', 'dates and small numbers stay');
});

test('guessTask fills kind, writes and the kind specific fields', () => {
  assert.deepEqual(guessTask('login sayfasını tarayıcıda aç'), { kind: 'browser', writes: 'none', needs_browser: true });
  assert.deepEqual(guessTask('Aşama 3 planını uygula', { subagents: 4 }), { kind: 'plan_multi', writes: 'cwd', independent_tasks: 4 });
  assert.equal(guessTask('bu PR için ikinci görüş').kind, 'review');
  assert.equal(guessTask('router.mjs içindeki hatayı düzelt').kind, 'code_scoped');
  assert.equal(guessTask('merhaba').kind, 'other');
});

test('observedLabel turns what happened into a label suggestion', () => {
  assert.deepEqual(observedLabel({ id: 'cx:1', model: null, subagents: 0 }), { target: 'codex', model: null, method: 'worker' });
  assert.deepEqual(observedLabel({ id: 'cs:1', model: 'x', subagents: 3 }), { target: 'claude', model: 'sonnet', method: 'subagent_driven' });
  assert.deepEqual(observedLabel({ id: 'cs:2', model: 'claude-opus-5-5', subagents: 1 }), { target: 'interactive', model: 'opus', method: 'single' });
  assert.equal(modelFamily(undefined), null);
});

test('extractCandidates reads collector sessions, skips known ids, masks text and counts child runs', async () => {
  const db = await openDb(':memory:');
  const ins = db.prepare(`INSERT INTO runs (id, source, method, account, model, task, parent_id, status, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'done', ?)`);
  ins.run('cs:a', 'collector', 'session', 'claude', 'claude-opus-5-5', 'mail me at x@y.com, fix the bug', null, '2026-11-28T10:00:00Z');
  ins.run('cs:b', 'collector', 'session', 'claude2', null, 'araştır: sqlite wal', null, '2026-11-28T09:00:00Z');
  ins.run('cs:c', 'collector', 'session', 'claude', null, 'known', null, '2026-11-28T08:00:00Z');
  ins.run('cs:d', 'collector', 'session', 'claude', null, null, null, '2026-11-28T07:00:00Z');
  ins.run('cs:e', 'collector', 'session', 'claude', null, 'araştır: sqlite wal ', null, '2026-11-28T06:00:00Z');
  ins.run('hub-1', 'hub', 'worker', 'claude', 'sonnet', 'not a session', null, '2026-11-28T11:00:00Z');
  for (const i of [1, 2, 3]) ins.run(`sa:a:${i}`, 'collector', 'subagent', 'claude', 'sonnet', 'child', 'cs:a', '2026-11-28T10:01:00Z');
  db.prepare("UPDATE runs SET project = 'Ayse-Yilmaz' WHERE id = 'cs:b'").run();
  const rows = extractCandidates(db, { skip: new Set(['cs:c']), names: ['Ayşe'], facts: () => ({ model: null, subagents: 0 }) });
  db.close();
  assert.deepEqual(rows.map((r) => r.id), ['cs:a', 'cs:b']);
  const [a, b] = rows;
  assert.equal(a.text, 'mail me at <email>, fix the bug');
  assert.equal(a.task.text, a.text);
  assert.equal(a.reviewed, false);
  assert.equal(a.observed.subagents, 3);
  assert.deepEqual(a.expect, { target: 'claude', model: 'sonnet', method: 'subagent_driven' });
  assert.equal(a.task_auto.kind, 'code_scoped');
  assert.equal(b.task.kind, 'research');
  assert.equal(b.observed.account, 'claude2');
  assert.equal(b.observed.project, '<isim>-Yilmaz', 'the project name is masked too');
});

test('promote moves reviewed rows to gold.local.jsonl and keeps the rest in weak.jsonl', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aos-extract-'));
  try {
    const mk = (id, reviewed) => ({ id, source: 'weak', reviewed, task: { kind: 'review' }, expect: { target: 'codex' } });
    writeFileSync(path.join(dir, 'weak.jsonl'), [mk('a', true), mk('b', false)].map((r) => JSON.stringify(r)).join('\n') + '\n');
    assert.equal(promote(dir), 1);
    assert.equal(promote(dir), 0);
    const gold = readJsonl(path.join(dir, 'gold.local.jsonl')).rows;
    assert.deepEqual(gold.map((r) => [r.id, r.source, 'reviewed' in r]), [['a', 'user', false]]);
    assert.deepEqual(readJsonl(path.join(dir, 'weak.jsonl')).rows.map((r) => r.id), ['b']);
    assert.equal(promote(path.join(dir, 'yok')), 0);
    assert.equal(existsSync(path.join(dir, 'yok')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fieldFill compares automatic fields with reviewed ones', () => {
  const res = fieldFill([
    { task: { kind: 'review', writes: 'none' }, task_auto: { kind: 'review', writes: 'none' } },
    { task: { kind: 'architecture', writes: 'none' }, task_auto: { kind: 'research', writes: 'none' } },
    { task: { kind: 'browser', needs_browser: true }, task_auto: { kind: 'browser', writes: 'none', needs_browser: true } },
    { task: { kind: 'x' } },
  ]);
  assert.equal(res.n, 3);
  assert.deepEqual([res.kind.hit, res.kind.n], [2, 3]);
  assert.deepEqual([res.writes.hit, res.writes.n], [2, 3]);
  assert.equal(res.needs_browser.acc, 1);
  assert.equal(res.independent_tasks.n, 0);
  assert.match(formatFill('weak', res), /kind\s+67%/);
  assert.doesNotMatch(formatFill('weak', res), /independent_tasks/);
});

test('real-session sets stay out of git', () => {
  const gi = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(gi, /^evals\/routing\/weak\.jsonl$/m);
  assert.match(gi, /^evals\/routing\/gold\.local\.jsonl$/m);
});
