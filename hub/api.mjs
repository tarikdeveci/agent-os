// Panel API under /api: filtered runs, run detail, quota, approvals, run actions and a live SSE stream.
// Every route needs the bearer token. The panel reads the stream with fetch(), so the token stays in
// a header and never lands in a URL.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sendJson, readJson } from './server.mjs';
import { readAllQuota } from '../scripts/quota.mjs';
import { worktreeDir, projectsRoot } from './worktree.mjs';
import { threadOf } from './thread.mjs';
import { pollQuota } from './quota-poll.mjs';

const execFileP = promisify(execFile);
const MAX_BUFFERED = 1024 * 1024; // a stalled SSE client is dropped past this
const PANEL_DIR = fileURLToPath(new URL('./panel/', import.meta.url));

export const STATUSES = ['queued', 'awaiting_approval', 'running', 'done', 'failed', 'stopped'];
const ACTIVE = ['queued', 'awaiting_approval', 'running'];
const RUN_ID = '([A-Za-z0-9_:-]{1,120})';
const LIST_COLS = `id, source, account, target, model, method, status, reason, project, parent_id, session_id, agent_id,
  agent_type, transcript, branch, task, summary, score, cwd, sandbox, exit_code, not_before, created_at, started_at, ended_at`;

function bad(msg, status = 400) { throw Object.assign(new Error(msg), { status }); }

// Workers throw TypeError for bad input: 404 for an unknown run, 409 while it still runs, else 400.
function workerCall(res, fn) {
  let out;
  try { out = fn(); } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    const msg = err.message.replace(/^(dispatch|route task): /, '');
    const code = /not found/.test(msg) ? 404 : /wait until it ends/.test(msg) ? 409 : 400;
    return sendJson(res, code, { error: msg });
  }
  sendJson(res, 200, out);
}

const clip = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}...` : s);

/** Filters: status, account (account or routed target), project, limit (1..500, default 100). */
export function listRuns(db, q) {
  const where = [];
  const args = [];
  const status = q.get('status');
  if (status) {
    if (!STATUSES.includes(status)) bad('status gecersiz');
    where.push('status = ?');
    args.push(status);
  }
  for (const [key, col] of [['account', 'COALESCE(account, target)'], ['project', 'project']]) {
    const v = q.get(key);
    if (!v) continue;
    if (v.length > 500) bad(`${key} cok uzun`);
    where.push(`${col} = ?`);
    args.push(v);
  }
  const limit = Math.min(Math.max(Number(q.get('limit')) || 100, 1), 500);
  const sql = `SELECT ${LIST_COLS} FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY COALESCE(started_at, created_at) DESC LIMIT ?`;
  return db.prepare(sql).all(...args, limit);
}

/**
 * Changed files in a writing worker's worktree: diff --stat against HEAD plus untracked files.
 * Async so a slow git never blocks the hub's event loop (stream, pings, other requests).
 */
export async function diffStat(home, run) {
  if (!home || !run.branch) return null;
  const dir = worktreeDir(home, run.id);
  if (!fs.existsSync(dir)) return null;
  const git = async (args) => (await execFileP('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true, timeout: 5000 })).stdout;
  try {
    const [others, stat] = await Promise.all([git(['ls-files', '--others', '--exclude-standard']), git(['diff', '--stat', 'HEAD'])]);
    return { stat: clip(stat.trim(), 8000), untracked: others.split('\n').filter(Boolean).slice(0, 100) };
  } catch { return null; }
}

export async function runDetail(db, id, home = null) {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
  if (!run) return null;
  const events = db.prepare(`SELECT id, ts, account, event, data FROM events
    WHERE run_id = ? OR (agent_id IS NOT NULL AND session_id = ? AND agent_id = ?) ORDER BY id DESC LIMIT 50`)
    .all(id, run.session_id, run.agent_id).reverse()
    .map((e) => ({ ...e, data: clip(e.data, 2000) }));
  const route = db.prepare('SELECT ts, target, model, method, rule_id, reason FROM route_decisions WHERE run_id = ? ORDER BY id DESC LIMIT 1')
    .get(id) ?? null;
  const approvals = db.prepare('SELECT id, risk, status, note, created_at, decided_at FROM approvals WHERE run_id = ? ORDER BY id').all(id);
  const children = db.prepare(`SELECT ${LIST_COLS} FROM runs WHERE parent_id = ? ORDER BY started_at`).all(id);
  return { run: { ...run, prompt: clip(run.prompt, 20000) }, events, route, approvals, children, transcript: run.transcript, branch: run.branch,
    diff: await diffStat(home, run), thread: threadOf(db, id) };
}

/**
 * Folders the panel offers for a new request: recent working folders first, then git repos one or
 * two levels under the projects root (AGENT_OS_PROJECTS_ROOT, default ~/Desktop/uygulamalar).
 */
export function knownFolders(db, root = projectsRoot()) {
  // One entry per folder: runs may store C:\x and C:/x, or differ only in case on Windows.
  const out = new Map();
  const add = (p) => {
    const full = path.resolve(p);
    const key = process.platform === 'win32' ? full.toLowerCase() : full;
    if (!out.has(key)) out.set(key, full);
  };
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  for (const r of db.prepare("SELECT cwd FROM runs WHERE source = 'hub' AND cwd IS NOT NULL GROUP BY cwd ORDER BY MAX(created_at) DESC LIMIT 20").all()) {
    if (isDir(r.cwd)) add(r.cwd);
  }
  const subdirs = (p) => {
    try {
      return fs.readdirSync(p, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules').map((d) => path.join(p, d.name));
    } catch { return []; }
  };
  for (const a of subdirs(root)) {
    if (fs.existsSync(path.join(a, '.git'))) add(a);
    else for (const b of subdirs(a)) if (fs.existsSync(path.join(b, '.git'))) add(b);
  }
  return [...out.values()].slice(0, 100);
}

export function pendingApprovals(db) {
  return db.prepare(`SELECT a.id, a.run_id, a.risk, a.created_at, r.task, r.target, r.model, r.project, r.cwd, r.reason,
      substr(r.prompt, 1, 4000) AS prompt
    FROM approvals a JOIN runs r ON r.id = a.run_id WHERE a.status = 'pending' ORDER BY a.id`).all();
}

const actionStatus = (out) => (out.ok ? 200 : out.error === 'run not found' ? 404 : 409);

/**
 * Live changes since the first client connected: new events, run status changes, quota snapshots.
 * One shared DB poll serves every client and stops when the last one leaves.
 */
export function createStream(db, { intervalMs = 1000, pingMs = 15000, maxClients = 20 } = {}) {
  const clients = new Set();
  const active = new Map();
  let timers = [];
  let lastEvent = 0;
  let lastRow = 0;
  let lastQuota = 0;
  const q = {
    events: db.prepare('SELECT id, ts, account, event, session_id, agent_id, run_id, data FROM events WHERE id > ? ORDER BY id LIMIT 200'),
    newRuns: db.prepare('SELECT rowid AS rid, id, status, account, target, project, parent_id FROM runs WHERE rowid > ? ORDER BY rowid LIMIT 200'),
    status: db.prepare('SELECT status FROM runs WHERE id = ?'),
    active: db.prepare(`SELECT id, status FROM runs WHERE rowid <= ? AND status IN (${ACTIVE.map(() => '?').join(', ')})`),
    quota: db.prepare('SELECT id, ts, account, window, used_pct, resets_at FROM quota_snapshots WHERE id > ? ORDER BY id LIMIT 200'),
  };

  // A client that stops reading would make its buffer grow without bound; drop it instead.
  function push(res, chunk) {
    if (res.writableLength > MAX_BUFFERED) {
      clients.delete(res);
      res.destroy();
      if (!clients.size) stopTimers();
      return;
    }
    res.write(chunk);
  }
  function write(res, name, data) { push(res, `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); }
  function send(name, data) { for (const res of clients) write(res, name, data); }

  function reset() {
    const max = (sql) => db.prepare(sql).get().n;
    lastEvent = max('SELECT COALESCE(MAX(id), 0) AS n FROM events');
    lastRow = max('SELECT COALESCE(MAX(rowid), 0) AS n FROM runs');
    lastQuota = max('SELECT COALESCE(MAX(id), 0) AS n FROM quota_snapshots');
    active.clear();
    for (const r of q.active.all(lastRow, ...ACTIVE)) active.set(r.id, r.status);
  }

  function poll() {
    try {
      for (const e of q.events.all(lastEvent)) {
        lastEvent = e.id;
        send('event', { ...e, data: clip(e.data, 2000) });
      }
      for (const { rid, ...r } of q.newRuns.all(lastRow)) {
        lastRow = rid;
        if (ACTIVE.includes(r.status)) active.set(r.id, r.status);
        send('run', { ...r, new: true });
      }
      for (const [id, was] of active) {
        const now = q.status.get(id)?.status ?? null;
        if (now === was) continue;
        if (now && ACTIVE.includes(now)) active.set(id, now);
        else active.delete(id);
        send('run', { id, status: now });
      }
      // A finished session that gets a new message goes back to running.
      for (const r of q.active.all(lastRow, ...ACTIVE)) {
        if (active.has(r.id)) continue;
        active.set(r.id, r.status);
        send('run', r);
      }
      const rows = q.quota.all(lastQuota);
      if (rows.length) {
        lastQuota = rows.at(-1).id;
        send('quota', rows);
      }
    } catch (err) {
      process.stderr.write(`agent-os hub stream: ${err?.stack || err}\n`);
    }
  }

  function stopTimers() { for (const t of timers) clearInterval(t); timers = []; }

  return {
    clients: () => clients.size,
    poll,
    attach(req, res) {
      if (clients.size >= maxClients) return sendJson(res, 503, { error: 'cok fazla canli baglanti acik' });
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
      if (!clients.size) {
        reset();
        timers = [setInterval(poll, intervalMs), setInterval(() => { for (const c of clients) push(c, ': ping\n\n'); }, pingMs)];
      }
      clients.add(res);
      res.write('retry: 3000\n\n');
      write(res, 'hello', { ts: new Date().toISOString() });
      req.on('close', () => {
        clients.delete(res);
        if (!clients.size) stopTimers();
      });
    },
    close() {
      stopTimers();
      for (const res of clients) res.end();
      clients.clear();
    },
  };
}

const STATIC = { '/': ['index.html', 'text/html'], '/panel/app.js': ['app.js', 'text/javascript'], '/panel/style.css': ['style.css', 'text/css'], '/panel/favicon.svg': ['favicon.svg', 'image/svg+xml'] };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The panel's static files. They hold no data, so they load without the token; the API calls need it. */
export function panelRoutes(dir = PANEL_DIR) {
  return Object.entries(STATIC).map(([p, [file, type]]) => ({
    method: 'GET',
    path: p,
    auth: false,
    handler: (req, res) => {
      let body;
      try { body = fs.readFileSync(path.join(dir, file)); } catch { return sendJson(res, 404, { error: 'panel not found' }); }
      res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'content-security-policy': CSP, 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
      res.end(body);
    },
  }));
}

export function apiRoutes(db, { readQuota = readAllQuota, workers = null, stream = null, home = null, probe = null } = {}) {
  // A finished probe lands in quota_snapshots, so the live stream tells the panel at once.
  const probeThen = (opts) => probe.refresh(opts).then((r) => { pollQuota(db, readQuota); return r; }, () => ({ probed: [], updated: [] }));
  const needWorkers = (res) => {
    if (workers) return false;
    sendJson(res, 503, { error: 'workers are not running' });
    return true;
  };
  return [
    { method: 'GET', path: '/api/runs', handler: (req, res, m, url) => sendJson(res, 200, listRuns(db, url.searchParams)) },
    {
      method: 'GET',
      path: new RegExp(`^/api/runs/${RUN_ID}$`),
      handler: async (req, res, m) => {
        const d = await runDetail(db, m[1], home);
        sendJson(res, d ? 200 : 404, d ?? { error: 'run not found' });
      },
    },
    {
      method: 'POST',
      path: new RegExp(`^/api/runs/${RUN_ID}/stop$`),
      handler: (req, res, m) => {
        if (needWorkers(res)) return;
        const run = db.prepare('SELECT source FROM runs WHERE id = ?').get(m[1]);
        if (!run) return sendJson(res, 404, { error: 'run not found' });
        if (run.source !== 'hub') return sendJson(res, 409, { error: 'sadece hubin baslattigi isler durdurulabilir' });
        const out = workers.stop(m[1]);
        sendJson(res, actionStatus(out), out);
      },
    },
    {
      method: 'GET',
      path: '/api/quota',
      handler: (req, res) => {
        let quota = [];
        try { quota = readQuota(); } catch { /* reported as empty */ }
        if (probe) probeThen({ force: false }); // stale accounts only, throttled; the answer does not wait
        sendJson(res, 200, quota);
      },
    },
    {
      method: 'POST',
      path: '/api/quota/refresh',
      handler: async (req, res) => {
        if (!probe) return sendJson(res, 503, { error: 'kota yoklamasi yok' });
        const r = await probeThen({ force: true });
        let quota = [];
        try { quota = readQuota(); } catch { /* reported as empty */ }
        sendJson(res, 200, { ...r, quota });
      },
    },
    { method: 'GET', path: '/api/approvals', handler: (req, res) => sendJson(res, 200, pendingApprovals(db)) },
    { method: 'GET', path: '/api/folders', handler: (req, res) => sendJson(res, 200, { folders: knownFolders(db) }) },
    {
      method: 'POST',
      path: '/api/runs',
      handler: async (req, res) => {
        const b = await readJson(req);
        if (!b || typeof b !== 'object') bad('body must be an object');
        if (b.writes !== undefined && typeof b.writes !== 'boolean') bad('writes must be boolean');
        if (needWorkers(res)) return;
        const task = { writes: b.writes ? 'cwd' : 'none', ...(b.kind ? { kind: b.kind } : {}) };
        workerCall(res, () => workers.dispatch({ prompt: b.prompt, cwd: b.cwd, target: b.target ?? 'auto', task, fallback: true }));
      },
    },
    {
      method: 'POST',
      path: new RegExp(`^/api/runs/${RUN_ID}/reply$`),
      handler: async (req, res, m) => {
        const b = await readJson(req);
        if (needWorkers(res)) return;
        workerCall(res, () => workers.reply(m[1], b?.prompt));
      },
    },

    {
      method: 'POST',
      path: /^\/api\/approvals\/(\d{1,12})$/,
      handler: async (req, res, m) => {
        const body = await readJson(req);
        const action = body?.action;
        if (action !== 'approve' && action !== 'reject') bad("action 'approve' ya da 'reject' olmali");
        const note = body.note ?? null;
        if (note !== null && (typeof note !== 'string' || note.length > 500)) bad('note en fazla 500 karakterlik metin olmali');
        if (needWorkers(res)) return;
        const a = db.prepare('SELECT run_id, status FROM approvals WHERE id = ?').get(Number(m[1]));
        if (!a) return sendJson(res, 404, { error: 'approval not found' });
        if (a.status !== 'pending') return sendJson(res, 409, { error: `approval is ${a.status}` });
        const out = workers[action](a.run_id, note);
        sendJson(res, actionStatus(out), { ...out, run_id: a.run_id });
      },
    },
    ...(stream ? [{ method: 'GET', path: '/api/stream', handler: (req, res) => stream.attach(req, res) }] : []),
    ...panelRoutes(),
  ];
}
