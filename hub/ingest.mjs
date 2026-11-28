// Reads hook spool files (~/.agent-os/spool/events-*.jsonl) into hub.db.
// Resumes from a per-file byte offset kept in `meta`, so repeated passes never
// duplicate rows; only complete lines (ending in \n) are consumed.
import fs from 'node:fs';
import path from 'node:path';
import { getMeta, setMeta } from './db.mjs';

const SPOOL_RE = /^events-\d{4}-\d{2}-\d{2}\.jsonl$/;
const MAX_TEXT = 500;
const MAX_READ = 8 * 1024 * 1024;
const POLICY_LINK_MS = 2 * 60 * 1000;

function clip(s, n = MAX_TEXT) {
  return typeof s === 'string' ? s.slice(0, n) : null;
}

function str(v) {
  return typeof v === 'string' && v ? v : null;
}

function projectOf(cwd) {
  const c = str(cwd);
  return c ? path.basename(c.replace(/[\\/]+$/, '')) : null;
}

export function subagentRunId(sessionId, agentId) {
  return `sa:${sessionId}:${agentId}`;
}

function readComplete(file, offset) {
  const size = fs.statSync(file).size;
  if (size < offset) offset = 0; // file was replaced: start over, source_key dedups
  if (size === offset) return { text: '', start: offset, end: offset };
  const len = Math.min(size - offset, MAX_READ);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, len, offset); } finally { fs.closeSync(fd); }
  const last = buf.lastIndexOf(0x0a);
  if (last < 0) return { text: '', start: offset, end: offset };
  return { text: buf.subarray(0, last + 1).toString('utf8'), start: offset, end: offset + last + 1 };
}

function statements(db) {
  return {
    insertEvent: db.prepare(`INSERT INTO events (ts, account, event, session_id, agent_id, run_id, source_key, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source_key) DO NOTHING`),
    startRun: db.prepare(`INSERT INTO runs (id, source, account, method, status, project, session_id, agent_id, agent_type, transcript, started_at)
      VALUES (?, 'collector', ?, 'subagent', 'running', ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET started_at = COALESCE(runs.started_at, excluded.started_at)`),
    stopRun: db.prepare(`INSERT INTO runs (id, source, account, method, status, project, session_id, agent_id, agent_type, transcript, summary, ended_at)
      VALUES (?, 'collector', ?, 'subagent', 'done', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET status = 'done', ended_at = excluded.ended_at,
        summary = COALESCE(excluded.summary, runs.summary), transcript = COALESCE(runs.transcript, excluded.transcript)`),
    findPolicy: db.prepare(`SELECT id, data FROM events WHERE event = 'PolicyDecision' AND run_id IS NULL
      AND session_id = ? AND json_extract(data, '$.subagent_type') = ? AND json_extract(data, '$.decision') = 'allow'
      AND ts <= ? AND ts >= ? ORDER BY ts DESC LIMIT 1`),
    linkPolicy: db.prepare('UPDATE events SET run_id = ? WHERE id = ?'),
    setParent: db.prepare("UPDATE runs SET parent_id = 'cs:' || session_id WHERE id = ? AND parent_id IS NULL AND session_id IS NOT NULL"),
    setReason: db.prepare('UPDATE runs SET model = COALESCE(model, ?), reason = COALESCE(reason, ?) WHERE id = ?'),
  };
}

function applyEvent(st, e, key) {
  const session = str(e.session_id);
  const agent = str(e.agent_id);
  const runId = session && agent && (e.event === 'SubagentStart' || e.event === 'SubagentStop')
    ? subagentRunId(session, agent) : null;
  const data = { ...e };
  if ('last_assistant_message' in data) data.last_assistant_message = clip(data.last_assistant_message);
  const ts = str(e.ts) || new Date(0).toISOString();
  const res = st.insertEvent.run(ts, str(e.account), String(e.event), session, agent, runId, key, JSON.stringify(data));
  if (res.changes === 0) return false; // already ingested
  if (!runId) return true;
  const common = [runId, str(e.account), projectOf(e.cwd), session, agent, str(e.agent_type), str(e.agent_transcript_path)];
  if (e.event === 'SubagentStart') {
    st.startRun.run(...common, ts);
    const since = new Date(Date.parse(ts) - POLICY_LINK_MS).toISOString();
    const pol = st.findPolicy.get(session, str(e.agent_type), ts, since);
    if (pol) {
      st.linkPolicy.run(runId, pol.id);
      const d = JSON.parse(pol.data);
      st.setReason.run(str(d.model), clip(str(d.reason) && `policy: ${d.reason}`), runId);
    }
  } else {
    st.stopRun.run(...common, clip(e.last_assistant_message), ts);
  }
  st.setParent.run(runId); // the panel tree nests a subagent under its main session

  return true;
}

/** One pass over every spool file. Returns counts; never throws on a bad line. */
export function ingestSpool(db, spoolDir) {
  const stats = { files: 0, lines: 0, inserted: 0, bad: 0 };
  let names;
  try { names = fs.readdirSync(spoolDir).filter((n) => SPOOL_RE.test(n)).sort(); } catch { return stats; }
  const st = statements(db);
  for (const name of names) {
    const file = path.join(spoolDir, name);
    const metaKey = `spool:${name}`;
    let chunk;
    try { chunk = readComplete(file, Number(getMeta(db, metaKey) || 0)); } catch { continue; }
    stats.files++;
    if (!chunk.text) continue;
    db.exec('BEGIN');
    try {
      let pos = chunk.start;
      for (const line of chunk.text.split('\n')) {
        const lineStart = pos;
        pos += Buffer.byteLength(line, 'utf8') + 1;
        if (!line.trim()) continue;
        stats.lines++;
        let e;
        try { e = JSON.parse(line); } catch { stats.bad++; continue; }
        if (!e || typeof e !== 'object' || typeof e.event !== 'string') { stats.bad++; continue; }
        if (applyEvent(st, e, `${name}:${lineStart}`)) stats.inserted++;
      }
      setMeta(db, metaKey, chunk.end);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  setMeta(db, 'ingest:last', JSON.stringify({ ts: new Date().toISOString(), ...stats }));
  return stats;
}
