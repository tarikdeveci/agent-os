// Records quota changes into quota_snapshots; one row per (account, window) change. Also holds the daily pruning.
import fs from 'node:fs';
import { worktreeDir } from './worktree.mjs';
import { readAllQuota } from '../scripts/quota.mjs';

const WINDOWS = ['five_hour', 'seven_day'];

export function recordQuota(db, rows, now = Date.now()) {
  const last = db.prepare(`SELECT used_pct, resets_at FROM quota_snapshots
    WHERE account = ? AND window = ? ORDER BY id DESC LIMIT 1`);
  const ins = db.prepare('INSERT INTO quota_snapshots (ts, account, window, used_pct, resets_at) VALUES (?, ?, ?, ?, ?)');
  let added = 0;
  for (const r of rows) {
    const observed = new Date(r.age_min === null ? now : now - r.age_min * 60000).toISOString();
    for (const w of WINDOWS) {
      const pct = r[w];
      if (pct === null || pct === undefined) continue;
      const resets = w === 'five_hour' && r.resets_at ? new Date(r.resets_at * 1000).toISOString() : null;
      const prev = last.get(r.account, w);
      if (prev && prev.used_pct === pct && prev.resets_at === resets) continue;
      ins.run(observed, r.account, w, pct, resets);
      added++;
    }
  }
  return added;
}

export function pollQuota(db, read = readAllQuota) {
  try { return recordQuota(db, read()); } catch { return 0; }
}

export function latestQuota(db) {
  return db.prepare(`SELECT q.* FROM quota_snapshots q
    JOIN (SELECT account, window, MAX(id) AS id FROM quota_snapshots GROUP BY account, window) m ON q.id = m.id
    ORDER BY q.account, q.window`).all();
}

/** Deletes events older than `days` (design: 90-day retention). */
export function pruneEvents(db, days = 90, now = Date.now()) {
  const cutoff = new Date(now - days * 86400000).toISOString();
  return db.prepare('DELETE FROM events WHERE ts < ?').run(cutoff).changes;
}

/**
 * Deletes finished runs older than `days` with their approvals, embeddings and route decisions.
 * Runs linked by parent_id (a conversation, a session with its subagents) go together or stay
 * together. A run whose worktree still exists stays, so its branch can be found in the panel.
 */
export function pruneRuns(db, { home = null, days = 180, now = Date.now() } = {}) {
  const cutoff = new Date(now - days * 86400000).toISOString();
  const rows = new Map(db.prepare('SELECT id, parent_id, status, branch, created_at, started_at, ended_at FROM runs').all().map((r) => [r.id, r]));
  const rootOf = (r) => {
    const seen = new Set();
    while (r.parent_id && rows.has(r.parent_id) && !seen.has(r.id)) { seen.add(r.id); r = rows.get(r.parent_id); }
    return r.id;
  };
  const keep = (r) => {
    const last = [r.created_at, r.started_at, r.ended_at].filter(Boolean).sort().pop();
    return !['done', 'failed', 'stopped'].includes(r.status) || !last || last >= cutoff
      || Boolean(home && r.branch && fs.existsSync(worktreeDir(home, r.id)));
  };
  const groups = new Map();
  for (const r of rows.values()) {
    const root = rootOf(r);
    const g = groups.get(root) ?? { ids: [], keep: false };
    g.ids.push(r.id);
    g.keep = g.keep || keep(r);
    groups.set(root, g);
  }
  const old = [...groups.values()].filter((g) => !g.keep).flatMap((g) => g.ids);
  const approvals = db.prepare('DELETE FROM approvals WHERE run_id = ?');
  const embeddings = db.prepare('DELETE FROM run_embeddings WHERE run_id = ?');
  const run = db.prepare('DELETE FROM runs WHERE id = ?');
  db.exec('BEGIN');
  try {
    for (const id of old) { approvals.run(id); embeddings.run(id); run.run(id); }
    // Covers deleted runs and decisions that never had a run (POST /route).
    db.prepare('DELETE FROM route_decisions WHERE ts < ? AND (run_id IS NULL OR run_id NOT IN (SELECT id FROM runs))').run(cutoff);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return old.length;
}
