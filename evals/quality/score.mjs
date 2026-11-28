#!/usr/bin/env node
// Outcome scoring for finished hub runs.
//   npm run eval:quality [-- --dry-run]
// Samples score_share of done, unscored hub runs and asks `codex exec -s read-only` to grade
// each against rubric.md. At most max_daily_scores per UTC day (routing/rules.json "quality"),
// because every call spends Codex quota. The score goes to runs.score, the reason to an event.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../../hub/db.mjs';
import { loadRules } from '../../hub/router.mjs';
import { codexBin } from '../../hub/workers.mjs';

const RUBRIC = fileURLToPath(new URL('./rubric.md', import.meta.url));
const PROMPT_CHARS = 3000;
const DEFAULTS = { score_share: 0.2, max_daily_scores: 5, timeout_s: 180 };

export function qualitySettings(rules = loadRules()) {
  const q = { ...DEFAULTS, ...(rules.quality || {}) };
  if (!(q.score_share > 0 && q.score_share <= 1)) throw new TypeError('quality.score_share 0 ile 1 arası olmalı');
  if (!Number.isInteger(q.max_daily_scores) || q.max_daily_scores < 0) throw new TypeError('quality.max_daily_scores negatif olmayan tam sayı olmalı');
  return q;
}

const dayStart = (now) => `${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`;

/** Grader calls made today (UTC), failed ones included: each one spent Codex quota. */
export function scoredToday(db, now = Date.now()) {
  return db.prepare("SELECT COUNT(*) AS n FROM events WHERE event IN ('Score', 'ScoreError') AND ts >= ?").get(dayStart(now)).n;
}

/** A failed call counts against the cap, and the run goes back into the pool for a later call. */
export function saveFailure(db, run, error, now = Date.now()) {
  db.prepare("INSERT INTO events (ts, event, run_id, data) VALUES (?, 'ScoreError', ?, ?)")
    .run(new Date(now).toISOString(), run.id, JSON.stringify({ error: clip(error, 300) }));
  db.prepare('DELETE FROM meta WHERE key = ?').run(`drawn:${run.id}`);
}

/**
 * Picks runs to score. Each done, unscored hub run that was never sampled gets one draw; the draw
 * is recorded (meta) so a run left out once is not drawn again on the next call.
 */
export function pickRuns(db, { share, max, now = Date.now(), rand = Math.random }) {
  const left = Math.max(0, max - scoredToday(db, now));
  const rows = db.prepare(`SELECT id, target, model, prompt, task, summary, exit_code FROM runs
    WHERE source = 'hub' AND status = 'done' AND score IS NULL
      AND id NOT IN (SELECT substr(key, 7) FROM meta WHERE key LIKE 'drawn:%')
    ORDER BY ended_at`).all();
  const mark = db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)");
  const out = [];
  for (const r of rows) {
    if (out.length >= left) break;
    const hit = rand() < share;
    mark.run(`drawn:${r.id}`, hit ? 'yes' : 'no');
    if (hit) out.push(r);
  }
  return out;
}

const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n)}...` : s || '');

export function buildPrompt(rubric, run) {
  return [
    rubric.trim(),
    '',
    '--- İş ---',
    `Hedef: ${run.target}${run.model ? ` (${run.model})` : ''}`,
    `Çıkış kodu: ${run.exit_code ?? 'bilinmiyor'}`,
    'İstem:',
    clip(run.prompt || run.task, PROMPT_CHARS),
    'Özet:',
    clip(run.summary, PROMPT_CHARS) || '(özet yok)',
  ].join('\n');
}

/** Reads "PUAN: n" and "GEREKÇE: ..." from the grader's answer. Null when the format is wrong. */
export function parseScore(text) {
  const s = String(text ?? '');
  const m = /PUAN\s*:\s*([1-5])\b/i.exec(s);
  if (!m) return null;
  const reason = /GEREK[ÇC]E\s*:\s*(.+)/i.exec(s)?.[1]?.trim() || '';
  return { score: Number(m[1]), reason: clip(reason, 500) };
}

/** Runs codex read-only on the prompt (stdin) and returns its last agent message. */
export function codexGrade(prompt, { timeoutS = DEFAULTS.timeout_s, env = process.env } = {}) {
  const args = ['exec', '--json', '-s', 'read-only', '--skip-git-repo-check', '-C', os.tmpdir(), '-'];
  const r = spawnSync(codexBin(env), args, { input: prompt, encoding: 'utf8', windowsHide: true, timeout: timeoutS * 1000, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`codex çıkış kodu ${r.status}: ${clip(r.stderr?.trim(), 300)}`);
  let last = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    try {
      const o = JSON.parse(line);
      if (o.type === 'item.completed' && o.item?.type === 'agent_message' && typeof o.item.text === 'string') last = o.item.text;
    } catch { /* not json */ }
  }
  return last;
}

export function saveScore(db, run, { score, reason }, now = Date.now()) {
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE runs SET score = ? WHERE id = ?').run(score, run.id);
    db.prepare("INSERT INTO events (ts, event, run_id, data) VALUES (?, 'Score', ?, ?)")
      .run(new Date(now).toISOString(), run.id, JSON.stringify({ score, reason, by: 'codex' }));
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
}

export function scoreRuns(db, { settings = qualitySettings(), grade = codexGrade, rubric = fs.readFileSync(RUBRIC, 'utf8'), now = Date.now(), rand = Math.random, dryRun = false } = {}) {
  const runs = pickRuns(db, { share: settings.score_share, max: settings.max_daily_scores, now, rand });
  const results = [];
  for (const run of runs) {
    if (dryRun) { results.push({ id: run.id, dry: true }); continue; }
    try {
      const parsed = parseScore(grade(buildPrompt(rubric, run), { timeoutS: settings.timeout_s }));
      if (!parsed) {
        saveFailure(db, run, 'cevap biçimi tanınmadı', now);
        results.push({ id: run.id, error: 'cevap biçimi tanınmadı' });
        continue;
      }
      saveScore(db, run, parsed, now);
      results.push({ id: run.id, ...parsed });
    } catch (err) {
      const error = String(err?.message || err);
      saveFailure(db, run, error, now);
      results.push({ id: run.id, error });
    }
  }
  return results;
}

async function main() {
  const argv = process.argv.slice(2);
  for (const a of argv) if (a !== '--dry-run') throw new Error(`bilinmeyen argüman: ${a}`);
  const dryRun = argv.includes('--dry-run');
  const db = await openDb();
  try {
    // A dry run must not consume draws, so it works on a transaction that is rolled back.
    if (dryRun) db.exec('BEGIN');
    const res = scoreRuns(db, { dryRun });
    if (dryRun) db.exec('ROLLBACK');
    if (!res.length) console.log('puanlanacak iş yok (ya hepsi puanlı, ya örneklem dışı, ya günlük sınır doldu)');
    for (const r of res) {
      if (r.dry) console.log(`puanlanacak: ${r.id}`);
      else if (r.error) console.log(`${r.id}: hata, ${r.error}`);
      else console.log(`${r.id}: ${r.score}/5, ${r.reason}`);
    }
  } finally { db.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; });
}
