// Records quota changes into quota_snapshots; one row per (account, window) change.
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
