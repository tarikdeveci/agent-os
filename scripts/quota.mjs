// Quota readers for both Claude accounts (written by the statusline) and Codex (rollout files).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { agentOsHome } from './hooks/state.mjs';

const MAX_ROLLOUTS_TRIED = 20;

const empty = (account) => ({ account, five_hour: null, seven_day: null, resets_at: null, seven_resets_at: null, age_min: null });
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
// Accept unix seconds or milliseconds; return seconds.
const toSeconds = (v) => { const n = num(v); return n === null ? null : (n > 1e12 ? Math.round(n / 1000) : n); };
const ageMin = (ms, now) => (Number.isFinite(ms) ? Math.max(0, Math.round((now - ms) / 60000)) : null);

export function readClaudeQuota(account, now = Date.now()) {
  const row = empty(account);
  try {
    const q = JSON.parse(fs.readFileSync(path.join(agentOsHome(), 'quota', `${account}.json`), 'utf8').replace(/^﻿/, ''));
    row.five_hour = num(q.five_hour && q.five_hour.used_percentage);
    row.seven_day = num(q.seven_day && q.seven_day.used_percentage);
    row.resets_at = toSeconds(q.five_hour && q.five_hour.resets_at);
    row.seven_resets_at = toSeconds(q.seven_day && q.seven_day.resets_at);
    row.age_min = ageMin(Number(q.ts), now);
  } catch { /* missing or corrupt: unknown */ }
  return row;
}

function listRollouts(dir) {
  const out = [];
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/^rollout-.*\.jsonl(\.zst)?$/.test(e.name)) {
        try { out.push({ p, mtime: fs.statSync(p).mtimeMs }); } catch { /* vanished */ }
      }
    }
  };
  walk(dir);
  return out.sort((a, b) => b.mtime - a.mtime);
}

// Last token_count event with rate_limits: { payload: { type, rate_limits: { primary, secondary } } }
function lastTokenCount(file) {
  let buf = fs.readFileSync(file);
  if (file.endsWith('.zst')) buf = zlib.zstdDecompressSync(buf);
  const lines = buf.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('token_count')) continue;
    try {
      const o = JSON.parse(lines[i]);
      const rl = o.payload && o.payload.type === 'token_count' && o.payload.rate_limits;
      if (rl && (rl.primary || rl.secondary)) return { rl, ts: Date.parse(o.timestamp) };
    } catch { /* partial or corrupt line */ }
  }
  return null;
}

export function readCodexQuota(sessionsDir = path.join(os.homedir(), '.codex', 'sessions'), now = Date.now()) {
  const row = empty('codex');
  for (const f of listRollouts(sessionsDir).slice(0, MAX_ROLLOUTS_TRIED)) {
    try {
      const hit = lastTokenCount(f.p);
      if (!hit) continue;
      row.five_hour = num(hit.rl.primary && hit.rl.primary.used_percent);
      row.seven_day = num(hit.rl.secondary && hit.rl.secondary.used_percent);
      row.resets_at = toSeconds(hit.rl.primary && hit.rl.primary.resets_at);
      row.seven_resets_at = toSeconds(hit.rl.secondary && hit.rl.secondary.resets_at);
      row.age_min = ageMin(Number.isFinite(hit.ts) ? hit.ts : f.mtime, now);
      return row;
    } catch { /* unreadable file: try the next one */ }
  }
  return row;
}

export function formatQuota(rows) {
  const show = (v) => (v === null || v === undefined ? 'bilinmiyor' : `${Math.round(v)}%`);
  return rows.map((r) => {
    const stale = r.age_min !== null && r.age_min > 60 ? ' (eski veri)' : '';
    return `${r.account}: 5h ${show(r.five_hour)}, 7d ${show(r.seven_day)}${stale}`;
  }).join('\n');
}

export function readAllQuota() {
  return [readClaudeQuota('claude'), readClaudeQuota('claude2'), readCodexQuota()];
}
