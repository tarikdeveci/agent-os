// Maps recent Claude and Codex session transcripts to `runs` rows.
// Stores the path, account, project, times and the first 200 chars of the first
// real user message; transcript content itself is never copied.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { getMeta, setMeta } from './db.mjs';

const MAX_READ = 2 * 1024 * 1024;
const TASK_CHARS = 200;
const WINDOW_DAYS = 7;
// A session counts as running only while its transcript keeps changing and its last hook
// event is not a turn end. Hub workers have their own run row, so their session is not listed.
const ACTIVE_MS = 5 * 60 * 1000;
const SUBAGENT_STALE_MS = 30 * 60 * 1000;
const TURN_END = "('Stop', 'SessionEnd', 'StopFailure')";

export function defaultSources(home = process.env.AGENT_OS_TARGET_HOME || os.homedir()) {
  return [
    { kind: 'claude', account: 'claude', dir: path.join(home, '.claude', 'projects') },
    { kind: 'claude', account: 'claude2', dir: path.join(home, '.claude-hesap2', 'projects') },
    { kind: 'codex', account: 'codex', dir: path.join(home, '.codex', 'sessions') },
  ];
}

// Harness-injected text (reminders, command wrappers, AGENTS.md dumps) is not the task.
function realText(t) {
  if (typeof t !== 'string') return null;
  const s = t.trim();
  if (!s || s.startsWith('<') || s.startsWith('# AGENTS.md') || s.startsWith('Caveat:')) return null;
  return s.replace(/\s+/g, ' ').slice(0, TASK_CHARS);
}

function textOf(content) {
  if (typeof content === 'string') return realText(content);
  if (!Array.isArray(content)) return null;
  for (const c of content) {
    const t = realText(c && (c.type === 'text' || c.type === 'input_text') ? c.text : null);
    if (t) return t;
  }
  return null;
}

function readHead(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, MAX_READ));
    fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

async function readZstdHead(file) {
  const chunks = [];
  let size = 0;
  const src = fs.createReadStream(file);
  const z = zlib.createZstdDecompress();
  src.pipe(z);
  try {
    for await (const c of z) {
      chunks.push(c);
      size += c.length;
      if (size >= MAX_READ) break;
    }
  } finally { src.destroy(); z.destroy(); }
  return Buffer.concat(chunks).subarray(0, MAX_READ).toString('utf8');
}

function lines(text) {
  const out = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* cut-off last line or junk */ }
  }
  return out;
}

export function parseClaude(text) {
  const info = { session: null, cwd: null, started: null, task: null };
  for (const e of lines(text)) {
    if (!info.session && typeof e.sessionId === 'string') info.session = e.sessionId;
    if (!info.cwd && typeof e.cwd === 'string') info.cwd = e.cwd;
    if (!info.started && typeof e.timestamp === 'string') info.started = e.timestamp;
    if (!info.task && e.type === 'user' && !e.isSidechain && e.message?.role === 'user') info.task = textOf(e.message.content);
    if (info.session && info.cwd && info.started && info.task) break;
  }
  return info;
}

export function parseCodex(text) {
  const info = { session: null, cwd: null, started: null, task: null };
  for (const e of lines(text)) {
    const p = e.payload || {};
    if (e.type === 'session_meta') {
      info.session = p.id || p.session_id || null;
      info.cwd = typeof p.cwd === 'string' ? p.cwd : null;
      info.started = p.timestamp || e.timestamp || null;
    }
    if (!info.task && e.type === 'response_item' && p.type === 'message' && p.role === 'user') info.task = textOf(p.content);
    if (info.session && info.task) break;
  }
  return info;
}

function listFiles(src, since) {
  const out = [];
  const walk = (dir, depth) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        // Claude: <project>/<session>.jsonl only (subagent transcripts live deeper).
        if (src.kind === 'codex' ? depth < 3 : depth === 0) walk(p, depth + 1);
        continue;
      }
      const ok = src.kind === 'codex' ? /^rollout-.*\.jsonl(\.zst)?$/.test(ent.name) : depth === 1 && ent.name.endsWith('.jsonl');
      if (!ok) continue;
      try {
        const mtime = fs.statSync(p).mtimeMs;
        if (mtime >= since) out.push({ p, mtime });
      } catch { /* vanished */ }
    }
  };
  walk(src.dir, 0);
  return out;
}

const projectOf = (cwd) => (cwd ? path.basename(String(cwd).replace(/[\\/]+$/, '')) : null);

/** One pass over all sources; only files changed since the last pass are read. */
export async function collectTranscripts(db, sources = defaultSources(), now = Date.now()) {
  const stats = { seen: 0, updated: 0, errors: 0 };
  const upsert = db.prepare(`INSERT INTO runs (id, source, account, target, method, status, project, cwd, session_id, transcript, task, started_at, ended_at)
    VALUES (?, 'collector', ?, ?, 'session', ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET status = excluded.status, ended_at = excluded.ended_at,
      account = excluded.account, target = excluded.target,
      task = COALESCE(runs.task, excluded.task), project = COALESCE(runs.project, excluded.project),
      cwd = COALESCE(runs.cwd, excluded.cwd)`);
  // Hook events know the real account; the dir does not when accounts share one.
  const accountOf = db.prepare(`SELECT account FROM events WHERE session_id = ? AND account IS NOT NULL
    ORDER BY ts DESC LIMIT 1`);
  const hubOwned = db.prepare("SELECT 1 FROM runs WHERE source = 'hub' AND (session_id = ? OR resume_session = ?) LIMIT 1");
  const since = now - WINDOW_DAYS * 86400000;
  const dirs = new Set();
  for (const src of sources) {
    // ~/.claude-hesap2/projects may be a junction to ~/.claude/projects: read it once.
    let real;
    try { real = fs.realpathSync(src.dir).toLowerCase(); } catch { continue; }
    if (dirs.has(real)) continue;
    dirs.add(real);
    for (const f of listFiles(src, since)) {
      stats.seen++;
      const key = `collect:${f.p}`;
      if (Number(getMeta(db, key) || 0) === f.mtime) continue;
      try {
        const text = f.p.endsWith('.zst') ? await readZstdHead(f.p) : readHead(f.p);
        const info = src.kind === 'codex' ? parseCodex(text) : parseClaude(text);
        const session = info.session || path.basename(f.p).replace(/\.jsonl(\.zst)?$/, '');
        const id = src.kind === 'codex' ? `cx:${session}` : `cs:${session}`;
        if (hubOwned.get(session, session)) { setMeta(db, key, f.mtime); continue; }
        const account = src.kind === 'codex' ? 'codex' : (accountOf.get(session)?.account || src.account);
        const status = now - f.mtime < ACTIVE_MS ? 'running' : 'done';
        upsert.run(id, account, account, status, projectOf(info.cwd), info.cwd, session, f.p, info.task,
          info.started, new Date(f.mtime).toISOString());
        setMeta(db, key, f.mtime);
        stats.updated++;
      } catch { stats.errors++; }
    }
  }
  // A file only gets re-read when it changes, so a session that went quiet would stay "running".
  db.prepare(`UPDATE runs SET status = 'done' WHERE source = 'collector' AND method = 'session' AND status = 'running'
    AND (ended_at < ? OR (SELECT e.event FROM events e WHERE e.session_id = runs.session_id AND e.agent_id IS NULL
      ORDER BY e.ts DESC, e.id DESC LIMIT 1) IN ${TURN_END})`).run(new Date(now - ACTIVE_MS).toISOString());
  // Rows mirrored before their hub run learned the session id.
  db.prepare(`DELETE FROM runs WHERE source = 'collector' AND method = 'session' AND session_id IN
    (SELECT session_id FROM runs WHERE source = 'hub' AND session_id IS NOT NULL)`).run();
  // A subagent whose SubagentStop never came (killed, limit hit) must not stay "running" forever.
  db.prepare(`UPDATE runs SET status = 'stopped', summary = COALESCE(summary, 'bitis olayi gelmedi')
    WHERE method = 'subagent' AND status = 'running' AND started_at < ?
    AND NOT EXISTS (SELECT 1 FROM runs p WHERE p.id = runs.parent_id AND p.status = 'running')`).run(new Date(now - SUBAGENT_STALE_MS).toISOString());
  // Subagent rows ingested before parents were linked.
  db.prepare(`UPDATE runs SET parent_id = 'cs:' || session_id WHERE method = 'subagent' AND parent_id IS NULL
    AND session_id IS NOT NULL`).run();
  setMeta(db, 'collect:last', JSON.stringify({ ts: new Date(now).toISOString(), ...stats }));
  return stats;
}
