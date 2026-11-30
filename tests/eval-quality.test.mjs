import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../hub/db.mjs';
import { loadRules } from '../hub/router.mjs';
import { qualitySettings, pickRuns, parseScore, buildPrompt, scoreRuns, scoredToday } from '../evals/quality/score.mjs';

const NOW = Date.parse('2026-11-28T12:00:00Z');

async function seed(n) {
  const db = await openDb(':memory:');
  const ins = db.prepare(`INSERT INTO runs (id, source, status, target, model, prompt, summary, exit_code, score, ended_at)
    VALUES (?, ?, ?, 'codex', null, 'incele', 'iki sorun buldum', 0, ?, ?)`);
  for (let i = 0; i < n; i++) ins.run(`hub-${i}`, 'hub', 'done', null, `2026-11-28T0${i % 10}:00:00Z`);
  ins.run('hub-failed', 'hub', 'failed', null, '2026-11-28T01:00:00Z');
  ins.run('hub-scored', 'hub', 'done', 4, '2026-11-28T01:00:00Z');
  ins.run('cs:x', 'collector', 'done', null, '2026-11-28T01:00:00Z');
  return db;
}

test('shipped rules carry valid quality settings and bad ones throw', () => {
  const q = qualitySettings(loadRules());
  assert.equal(q.score_share, 0.2);
  assert.equal(q.max_daily_scores, 5);
  assert.throws(() => qualitySettings({ quality: { score_share: 0 } }), /score_share/);
  assert.throws(() => qualitySettings({ quality: { max_daily_scores: 1.5 } }), /max_daily_scores/);
});

test('parseScore reads the two line answer and rejects anything else', () => {
  assert.deepEqual(parseScore('PUAN: 4\nGEREKÇE: doğrulama belirsiz'), { score: 4, reason: 'doğrulama belirsiz' });
  assert.deepEqual(parseScore('puan:5'), { score: 5, reason: '' });
  assert.equal(parseScore('PUAN: 7'), null);
  assert.equal(parseScore('harika iş'), null);
  assert.equal(parseScore(null), null);
});

test('buildPrompt includes the rubric, prompt and summary', () => {
  const p = buildPrompt('RUBRIK', { target: 'claude', model: 'sonnet', prompt: 'x'.repeat(5000), summary: null, exit_code: 0 });
  assert.match(p, /^RUBRIK/);
  assert.match(p, /Hedef: claude \(sonnet\)/);
  assert.match(p, /\(özet yok\)/);
  assert.ok(p.length < 3300, 'long prompts are clipped');
});

test('pickRuns samples only done unscored hub runs, draws each once, and keeps the daily cap', async () => {
  const db = await seed(10);
  let i = 0;
  const rand = () => (i++ % 2 ? 0.9 : 0.1); // every other run is in the sample
  const first = pickRuns(db, { share: 0.2, max: 3, now: NOW, rand });
  assert.equal(first.length, 3);
  assert.ok(first.every((r) => r.id.startsWith('hub-') && r.id !== 'hub-failed' && r.id !== 'hub-scored'));
  const second = pickRuns(db, { share: 0.2, max: 3, now: NOW, rand: () => 0 });
  assert.ok(second.every((r) => !first.some((f) => f.id === r.id)), 'drawn runs are not drawn again');
  db.close();
});

test('scoreRuns writes the score and an event, skips bad answers, and stops at the daily cap', async () => {
  const db = await seed(6);
  const answers = ['PUAN: 5\nGEREKÇE: tam', 'olmadı', 'PUAN: 2\nGEREKÇE: eksik'];
  const settings = { score_share: 1, max_daily_scores: 2, timeout_s: 1 };
  const prompts = [];
  const grade = (p) => { prompts.push(p); return answers.shift(); };
  const res = scoreRuns(db, { settings, grade, rubric: 'R', now: NOW, rand: () => 0 });
  assert.equal(res.length, 2);
  assert.deepEqual(res.map((r) => r.score ?? r.error), [5, 'cevap biçimi tanınmadı']);
  assert.equal(scoredToday(db, NOW), 2, 'the failed call spent quota too');
  assert.deepEqual(scoreRuns(db, { settings, grade: () => { throw new Error('çağrılmamalı'); }, rubric: 'R', now: NOW, rand: () => 0 }), []);
  const tomorrow = NOW + 24 * 3600000;
  const again = scoreRuns(db, { settings, grade, rubric: 'R', now: tomorrow, rand: () => 0 });
  assert.equal(again[0].id, res[1].id, 'the run whose answer was unreadable is tried again');
  assert.equal(again[0].score, 2);
  const ev = db.prepare("SELECT run_id, data FROM events WHERE event = 'Score' ORDER BY id").all();
  assert.equal(JSON.parse(ev[0].data).reason, 'tam');
  assert.equal(db.prepare('SELECT score FROM runs WHERE id = ?').get(ev[0].run_id).score, 5);
  assert.equal(scoredToday(db, tomorrow), 2);
  assert.equal(scoredToday(db, NOW + 48 * 3600000), 0, 'the cap resets at UTC midnight');
  db.close();
});

test('a grader failure is reported per run, counted against the cap, and the run stays unscored', async () => {
  const db = await seed(1);
  const res = scoreRuns(db, { settings: { score_share: 1, max_daily_scores: 5 }, grade: () => { throw new Error('kota bitti'); }, rubric: 'R', now: NOW, rand: () => 0 });
  assert.deepEqual(res, [{ id: 'hub-0', error: 'kota bitti' }]);
  assert.equal(scoredToday(db, NOW), 1, 'counted against the daily cap');
  assert.equal(db.prepare('SELECT score FROM runs WHERE id = ?').get('hub-0').score, null);
  assert.equal(pickRuns(db, { share: 1, max: 5, now: NOW, rand: () => 0 })[0].id, 'hub-0', 'back in the pool');
  db.close();
});
