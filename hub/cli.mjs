#!/usr/bin/env node
// agent-os hub lifecycle: start (detached), run (foreground), status, stop, open (panel in the browser).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agentOsHome } from '../scripts/hooks/state.mjs';
import { createHub, hubPort, sendJson, readJson, ensureToken, HOST } from './server.mjs';
import { route, normalizeTask, recordDecision } from './router.mjs';
import { readAllQuota } from '../scripts/quota.mjs';
import { createWorkers } from './workers.mjs';
import { apiRoutes, createStream } from './api.mjs';
import { openDb, getMeta, setMeta } from './db.mjs';
import { ingestSpool } from './ingest.mjs';
import { collectTranscripts } from './collector.mjs';
import { pollQuota, pruneEvents, pruneRuns } from './quota-poll.mjs';
import { createQuotaProbe } from './quota-probe.mjs';
import { similarRunsAsync } from './retrieval.mjs';
import { embedPending } from './embed.mjs';

const INGEST_MS = 5000;
const SLOW_MS = 60000;
const PRUNE_MS = 24 * 3600 * 1000;

const SELF = fileURLToPath(import.meta.url);

export function pidPath(home = agentOsHome()) {
  return path.join(home, 'hub.pid');
}

export function readPidFile(home = agentOsHome()) {
  try {
    const info = JSON.parse(fs.readFileSync(pidPath(home), 'utf8'));
    return Number.isInteger(info.pid) && Number.isInteger(info.port) ? info : null;
  } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

async function health(port) {
  try {
    const r = await fetch(`http://${HOST}:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// A pid file only counts when that pid is alive and answers /health as itself.
export async function runningHub(home = agentOsHome()) {
  const info = readPidFile(home);
  if (!info || !alive(info.pid)) return null;
  const h = await health(info.port);
  return h && h.pid === info.pid ? info : null;
}

const RUN_ACTION = /^\/runs\/([A-Za-z0-9_:-]{1,120})\/(approve|reject|stop)$/;
const RUN_ONE = /^\/runs\/([A-Za-z0-9_:-]{1,120})$/;

function workerRoutes(db, workers, onShutdown) {
  return [
    {
      method: 'POST',
      path: '/dispatch',
      handler: async (req, res) => {
        const body = await readJson(req);
        let out;
        try { out = workers.dispatch(body); } catch (err) {
          if (err instanceof TypeError) return sendJson(res, 400, { error: err.message });
          throw err;
        }
        sendJson(res, 200, out);
      },
    },
    {
      method: 'GET',
      path: '/approvals',
      handler: (req, res) => sendJson(res, 200, db.prepare(`SELECT a.id, a.run_id, a.risk, a.created_at, r.task, r.target, r.project, r.reason
        FROM approvals a JOIN runs r ON r.id = a.run_id WHERE a.status = 'pending' ORDER BY a.id`).all()),
    },
    {
      method: 'POST',
      path: RUN_ACTION,
      handler: async (req, res, m) => {
        const body = req.headers['content-type'] ? await readJson(req) : null;
        const note = typeof body?.note === 'string' ? body.note : null;
        const out = m[2] === 'stop' ? workers.stop(m[1]) : workers[m[2]](m[1], note);
        sendJson(res, out.ok ? 200 : out.error === 'run not found' ? 404 : 409, out);
      },
    },
    {
      method: 'POST',
      path: '/shutdown',
      handler: (req, res) => { sendJson(res, 200, { ok: true }); if (onShutdown) setImmediate(onShutdown); },
    },
  ];
}

export function baseRoutes(db, { readQuota = readAllQuota, workers = null, onShutdown = null, stream = null, home = null, probe = null } = {}) {
  return [
    ...(workers ? workerRoutes(db, workers, onShutdown) : []),
    ...apiRoutes(db, { readQuota, workers, stream, home, probe }),
    {
      method: 'POST',
      path: '/route',
      handler: async (req, res) => {
        const body = await readJson(req);
        let task;
        try { task = normalizeTask(body?.task); } catch (err) { return sendJson(res, 400, { error: err.message }); }
        const runId = typeof body.run_id === 'string' && body.run_id.length <= 200 ? body.run_id : null;
        let quota = [];
        try { quota = readQuota(); } catch { /* unknown quota is handled by the router */ }
        let similarRuns = null;
        try { similarRuns = await similarRunsAsync(db, task); } catch { /* retrieval is a hint, never a failure */ }
        const decision = route(task, { quota, similarRuns });
        sendJson(res, 200, { ...decision, decision_id: recordDecision(db, task, decision, runId) });
      },
    },
    {
      method: 'GET',
      path: '/status',
      handler: (req, res) => {
        let ingest = null;
        try { ingest = JSON.parse(getMeta(db, 'ingest:last') || 'null'); } catch { /* corrupt meta */ }
        const pending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get().n;
        sendJson(res, 200, { pid: process.pid, ingest, pending_approvals: pending });
      },
    },
    {
      method: 'GET',
      path: '/runs',
      handler: (req, res, m, url) => {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 500);
        sendJson(res, 200, db.prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?').all(limit));
      },
    },
    {
      method: 'GET',
      path: RUN_ONE,
      handler: (req, res, m) => {
        const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(m[1]);
        if (!run) return sendJson(res, 404, { error: 'run not found' });
        const events = db.prepare('SELECT ts, event, data FROM events WHERE run_id = ? ORDER BY id DESC LIMIT 20').all(m[1]).reverse();
        sendJson(res, 200, { run, events });
      },
    },
    {
      method: 'GET',
      path: '/quota',
      handler: (req, res) => {
        let quota = [];
        try { quota = readQuota(); } catch { /* reported as empty */ }
        sendJson(res, 200, quota);
      },
    },
  ];
}

export async function runForeground({ home = agentOsHome(), port = hubPort() } = {}) {
  const db = await openDb(path.join(home, 'hub.db'));
  const spool = path.join(home, 'spool');
  const tick = () => {
    try { ingestSpool(db, spool); } catch (err) { process.stderr.write(`agent-os hub ingest: ${err?.stack || err}
`); }
  };
  let slowBusy = false;
  const slow = async () => {
    if (slowBusy) return;
    slowBusy = true;
    try {
      pollQuota(db);
      await collectTranscripts(db);
      await embedPending(db); // 0 and no error while Ollama is off
      if (Date.now() - Number(getMeta(db, 'prune:last') || 0) > PRUNE_MS) {
        pruneEvents(db);
        pruneRuns(db, { home });
        setMeta(db, 'prune:last', Date.now());
      }
    } catch (err) {
      process.stderr.write(`agent-os hub collect: ${err?.stack || err}
`);
    } finally { slowBusy = false; }
  };
  const workers = createWorkers({ db, home });
  const stream = createStream(db);
  const probe = createQuotaProbe({ home });
  let timer = null;
  let slowTimer = null;
  let waitTimer = null;
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    clearInterval(slowTimer);
    clearInterval(waitTimer);
    workers.shutdown();
    stream.close();
    hub.close().finally(() => { db.close(); process.exit(0); });
  };
  const hub = createHub({ home, port, routes: baseRoutes(db, { workers, onShutdown: shutdown, stream, home, probe }) });
  let bound;
  try { bound = await hub.listen(); } catch (err) {
    // Another hub owns the port: touch nothing in the shared database.
    stream.close();
    db.close();
    throw err;
  }
  workers.recover();
  tick();
  slow();
  timer = setInterval(tick, INGEST_MS);
  slowTimer = setInterval(slow, SLOW_MS);
  // Jobs waiting for a usage limit to reset start from here: no worker event may come before that.
  waitTimer = setInterval(() => {
    try { workers.pump(); } catch (err) { process.stderr.write(`agent-os hub pump: ${err?.stack || err}\n`); }
  }, SLOW_MS);
  const file = pidPath(home);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port: bound, started_at: new Date().toISOString() }));
  const cleanup = () => {
    try { if (readPidFile(home)?.pid === process.pid) fs.unlinkSync(file); } catch { /* ignore */ }
  };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    process.on(sig, shutdown);
  }
  return { hub, db, port: bound };
}

async function start(home) {
  const existing = await runningHub(home);
  if (existing) {
    console.log(`hub zaten calisiyor: http://${HOST}:${existing.port} (pid ${existing.pid})`);
    return 0;
  }
  try { fs.unlinkSync(pidPath(home)); } catch { /* none */ }
  fs.mkdirSync(home, { recursive: true });
  const log = fs.openSync(path.join(home, 'hub.log'), 'a');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SELF, 'run'], {
    detached: true, windowsHide: true, stdio: ['ignore', log, log], env: process.env,
  });
  child.unref();
  fs.closeSync(log);
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const info = await runningHub(home);
    if (info) {
      console.log(`hub basladi: http://${HOST}:${info.port} (pid ${info.pid})`);
      return 0;
    }
  }
  console.error(`hub baslamadi, log: ${path.join(home, 'hub.log')}`);
  return 1;
}

async function status(home) {
  const info = await runningHub(home);
  if (!info) {
    // A crash leaves hub.pid behind; drop it so the next start sees a clean home.
    if (fs.existsSync(pidPath(home))) {
      try { fs.unlinkSync(pidPath(home)); console.log('eski hub.pid silindi (hub cokmus)'); } catch { /* ignore */ }
    }
    console.log('hub calismiyor');
    return 1;
  }
  console.log(`hub calisiyor: http://${HOST}:${info.port} (pid ${info.pid}, baslangic ${info.started_at})`);
  try {
    const r = await fetch(`http://${HOST}:${info.port}/status`, {
      headers: { authorization: `Bearer ${ensureToken(home)}` }, signal: AbortSignal.timeout(1500),
    });
    const s = await r.json();
    const i = s.ingest;
    console.log(i ? `son iceri alma: ${i.ts} (${i.inserted} yeni, ${i.bad} bozuk satir)` : 'son iceri alma: yok');
    console.log(`bekleyen onay: ${s.pending_approvals}`);
  } catch { console.log('durum okunamadi'); }
  return 0;
}

async function stop(home) {
  const info = await runningHub(home);
  if (!info) {
    try { fs.unlinkSync(pidPath(home)); } catch { /* none */ }
    console.log('hub zaten calismiyor');
    return 0;
  }
  // Ask first so the hub can stop its workers; on Windows process.kill is a hard kill.
  try {
    await fetch(`http://${HOST}:${info.port}/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${ensureToken(home)}` }, signal: AbortSignal.timeout(2000) });
  } catch { /* fall back to kill */ }
  for (let i = 0; i < 30 && alive(info.pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (alive(info.pid)) {
    try { process.kill(info.pid); } catch { /* already gone */ }
    for (let i = 0; i < 30 && alive(info.pid); i++) await new Promise((r) => setTimeout(r, 100));
  }
  try { fs.unlinkSync(pidPath(home)); } catch { /* removed by the hub */ }
  console.log(`hub durduruldu (pid ${info.pid})`);
  return 0;
}

// The code rides in the fragment: the browser never sends it to the server and it is not in any query string.
export function panelUrl(port, code) {
  return `http://${HOST}:${port}/#code=${code}`;
}

/** Asks the running hub for a one-time code. The token itself never goes on a command line. */
export async function openUrl(home, port) {
  const r = await fetch(`http://${HOST}:${port}/open-code`, {
    method: 'POST', headers: { authorization: `Bearer ${ensureToken(home)}` }, signal: AbortSignal.timeout(5000),
  });
  if (r.status === 404) throw new Error('hub eski surumde calisiyor; npm run hub:stop, sonra npm run hub');
  if (!r.ok) throw new Error(`hub acilis kodu vermedi (HTTP ${r.status})`);
  return panelUrl(port, (await r.json()).code);
}

async function open(home) {
  if (!(await runningHub(home)) && (await start(home)) !== 0) return 1;
  const info = await runningHub(home);
  const url = await openUrl(home, info.port);
  const [cmd, args] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/c', 'start', '""', `"${url}"`]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
  // Only the address is printed; the code stays out of terminal logs.
  console.log(`panel acildi: http://${HOST}:${info.port}/`);
  return 0;
}

async function main() {
  const cmd = process.argv[2] || 'status';
  const home = agentOsHome();
  if (cmd === 'run') { await runForeground({ home }); return; }
  const fn = { start, status, stop, open }[cmd];
  if (!fn) { console.error('kullanim: hub/cli.mjs start|status|stop|open|run'); process.exit(2); }
  process.exitCode = await fn(home);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
}
