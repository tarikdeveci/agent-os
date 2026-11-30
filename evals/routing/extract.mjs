#!/usr/bin/env node
// Builds routing eval candidates from real sessions in hub.db.
//   node evals/routing/extract.mjs [--limit 50] [--dir <sets dir>]   append new candidates to weak.jsonl
//   node evals/routing/extract.mjs --promote                          move rows with "reviewed": true to gold.local.jsonl
// Text is the first real user message (200 chars, already in runs.task) with personal data masked.
// Fields are guessed from the text; labels are what actually happened (account, model, subagent count).
// weak.jsonl and gold.local.jsonl hold real session text, so both stay out of git.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../../hub/db.mjs';
import { readJsonl } from './metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HEAD_BYTES = 512 * 1024;

export function personalNames() {
  const names = new Set();
  try { names.add(os.userInfo().username); } catch { /* no user info */ }
  try {
    const n = execFileSync('git', ['config', 'user.name'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    for (const w of n.split(/\s+/)) names.add(w);
  } catch { /* no git name */ }
  return [...names].filter((w) => w && w.length >= 3);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TR_FOLD = { ı: 'i', İ: 'I', ş: 's', Ş: 'S', ğ: 'g', Ğ: 'G', ü: 'u', Ü: 'U', ö: 'o', Ö: 'O', ç: 'c', Ç: 'C' };
/** Turkish letters to ASCII, so a name typed without them is still masked. */
export const foldTr = (s) => s.replace(/[ıİşŞğĞüÜöÖçÇ]/g, (c) => TR_FOLD[c]);

/** Masks e-mails, tokens, phone numbers, home-dir user names and the given personal names. */
export function maskText(s, names = []) {
  let t = String(s ?? '')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>')
    .replace(/\b(sk-[\w-]{10,}|gh[pousr]_\w{20,}|[A-Fa-f0-9]{32,}|[A-Za-z0-9+/_-]{40,}={0,2})/g, '<token>')
    .replace(/\+?\(?\d[\d\s()-]{8,}\d/g, '<tel>')
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)[^\\/\s"']+/gi, '$1<user>')
    // pasted chat logs name third parties: "[10:53, 27.11.2026] Name Surname: ..."
    .replace(/\[\d{1,2}:\d{2}, \d{1,2}[./]\d{1,2}[./]\d{2,4}\] [^:\n\]]{1,40}:/g, '[<zaman>] <kişi>:');
  for (const n of new Set(names.flatMap((w) => [w, foldTr(w)]))) t = t.replace(new RegExp(escapeRe(n), 'giu'), '<isim>');
  return t;
}

// Order matters: the first match wins.
const KIND_RULES = [
  ['browser', /tarayıcı|browser|chrome|ekran görüntüsü|screenshot|siteye gir|sayfay[ıi] aç|tıkla/i],
  ['architecture', /mimari|architecture|tasarla|tasarım kararı|hangi(si)? .*(seç|kullan)|nasıl kur/i],
  ['plan_multi', /plan[ıi]? (uygula|yürüt)|task(lar)?[ıi] uygula|görevleri|aşama \d/i],
  ['review', /incele|review|ikinci görüş|denetle|gözden geçir|audit/i],
  ['code_scoped', /düzelt|\bfix|ekle|refactor|\bbug|hata|implement|kodla|fonksiyon|test yaz|\.(m?js|ts|py|css|html)\b/i],
  ['research', /araştır|research|karşılaştır|nedir|ne demek|nasıl çalışır|kaynak bul/i],
  ['content', /yazı|metin|e-?posta|blog|post|içerik|özet|cv|ön yazı|sunum/i],
];

/** Heuristic route_task fields from a task text. */
export function guessTask(text, { subagents = 0 } = {}) {
  const kind = KIND_RULES.find(([, re]) => re.test(text))?.[0] ?? 'other';
  const writes = ['code_scoped', 'plan_multi', 'content'].includes(kind) ? 'cwd' : 'none';
  const task = { kind, writes };
  if (kind === 'browser') task.needs_browser = true;
  if (kind === 'plan_multi') task.independent_tasks = subagents;
  return task;
}

export function modelFamily(m) {
  const s = String(m ?? '').toLowerCase();
  return ['opus', 'sonnet', 'haiku'].find((f) => s.includes(f)) ?? null;
}

/** What actually happened, as a label suggestion. */
export function observedLabel({ id, model, subagents }) {
  if (id.startsWith('cx:')) return { target: 'codex', model: null, method: 'worker' };
  if (subagents >= 3) return { target: 'claude', model: 'sonnet', method: 'subagent_driven' };
  return { target: 'interactive', model: modelFamily(model), method: 'single' };
}

// Only the model name and the subagent file count are read; no transcript content is kept.
function transcriptFacts(file) {
  const out = { model: null, subagents: 0 };
  if (!file || !file.endsWith('.jsonl')) return out;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, HEAD_BYTES));
      fs.readSync(fd, buf, 0, buf.length, 0);
      out.model = /"model":"(claude-[^"]+)"/.exec(buf.toString('utf8'))?.[1] ?? null;
    } finally { fs.closeSync(fd); }
  } catch { /* unreadable */ }
  try { out.subagents = fs.readdirSync(path.join(file.slice(0, -'.jsonl'.length), 'subagents')).filter((n) => n.endsWith('.jsonl')).length; } catch { /* none */ }
  return out;
}

export function extractCandidates(db, { limit = 50, skip = new Set(), names = personalNames(), facts = transcriptFacts } = {}) {
  const rows = db.prepare(`SELECT r.id, r.account, r.model, r.project, r.task, r.transcript, r.started_at,
      (SELECT COUNT(*) FROM runs c WHERE c.parent_id = r.id) AS children
    FROM runs r WHERE r.source = 'collector' AND r.method = 'session' AND r.task IS NOT NULL
    ORDER BY COALESCE(r.started_at, r.ended_at) DESC`).all();
  const out = [];
  const seen = new Set(); // test and worker sessions repeat the same prompt; keep the first
  for (const r of rows) {
    if (out.length >= limit) break;
    if (skip.has(r.id) || seen.has(r.task.trim())) continue;
    seen.add(r.task.trim());
    const f = facts(r.transcript);
    const subagents = Math.max(f.subagents, r.children);
    const model = r.model || f.model;
    const text = maskText(r.task, names);
    const auto = guessTask(text, { subagents });
    out.push({
      id: r.id,
      source: 'weak',
      reviewed: false,
      text,
      task: { ...auto, text },
      task_auto: auto,
      expect: observedLabel({ id: r.id, model, subagents }),
      observed: { account: r.account, model: modelFamily(model), subagents, project: r.project ? maskText(r.project, names) : null, started_at: r.started_at },
    });
  }
  return out;
}

const idsOf = (file) => (fs.existsSync(file) ? readJsonl(file).rows.map((r) => r.id) : []);
const toLines = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');

/** Moves reviewed weak rows to gold.local.jsonl. Returns the number moved. */
export function promote(dir = HERE) {
  const weakFile = path.join(dir, 'weak.jsonl');
  if (!fs.existsSync(weakFile)) return 0;
  const { rows } = readJsonl(weakFile);
  const done = rows.filter((r) => r.reviewed === true).map(({ reviewed, ...r }) => ({ ...r, source: 'user' }));
  if (!done.length) return 0;
  fs.appendFileSync(path.join(dir, 'gold.local.jsonl'), toLines(done));
  fs.writeFileSync(weakFile, toLines(rows.filter((r) => r.reviewed !== true)));
  return done.length;
}

async function main() {
  const argv = process.argv.slice(2);
  const dir = argv.includes('--dir') ? path.resolve(argv[argv.indexOf('--dir') + 1]) : HERE;
  if (argv.includes('--promote')) {
    console.log(`${promote(dir)} satır gold.local.jsonl dosyasına taşındı`);
    return;
  }
  const limit = argv.includes('--limit') ? Number(argv[argv.indexOf('--limit') + 1]) : 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('--limit 1 ile 500 arası olmalı');
  const weakFile = path.join(dir, 'weak.jsonl');
  const skip = new Set([...idsOf(weakFile), ...idsOf(path.join(dir, 'gold.local.jsonl'))]);
  const db = await openDb();
  try {
    const rows = extractCandidates(db, { limit, skip });
    fs.appendFileSync(weakFile, toLines(rows));
    const by = rows.reduce((m, r) => ((m[r.task.kind] = (m[r.task.kind] || 0) + 1), m), {});
    console.log(`${rows.length} aday eklendi: ${weakFile}`);
    console.log(`  tür dağılımı: ${Object.entries(by).map(([k, n]) => `${k} ${n}`).join(', ') || 'yok'}`);
    console.log('  düzelt: task alanları ve expect; bitince "reviewed": true yap, sonra --promote');
  } finally { db.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; });
}
