import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHub, ensureToken } from '../hub/server.mjs';
import { openDb } from '../hub/db.mjs';
import { baseRoutes, panelUrl } from '../hub/cli.mjs';
import { createStream, diffStat } from '../hub/api.mjs';
import { ingestSpool } from '../hub/ingest.mjs';
import { worktreeDir } from '../hub/worktree.mjs';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'agent-os-api-'));

async function withApi(fn) {
  const home = tmp();
  const db = await openDb(':memory:');
  const calls = [];
  const workers = {
    approve: (id, note) => { calls.push(['approve', id, note]); return { ok: true, status: 'queued' }; },
    reject: (id, note) => { calls.push(['reject', id, note]); return { ok: true, status: 'stopped' }; },
    stop: (id) => { calls.push(['stop', id]); return { ok: true, status: 'stopping' }; },
  };
  const stream = createStream(db, { intervalMs: 40 });
  const quota = () => [{ account: 'claude', five_hour: 90, seven_day: 40, resets_at: null, age_min: 2 }];
  const hub = createHub({ home, port: 0, routes: baseRoutes(db, { readQuota: quota, workers, stream }) });
  const port = await hub.listen();
  const token = ensureToken(home);
  const call = async (p, { method = 'GET', body, auth = true } = {}) => {
    const headers = auth ? { authorization: `Bearer ${token}` } : {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try { await fn({ home, db, port, token, call, calls, stream }); } finally {
    stream.close();
    await hub.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const insertRun = (db, r) => db.prepare(`INSERT INTO runs (id, source, account, target, status, project, parent_id, session_id, agent_id, transcript, branch, prompt, started_at)
  VALUES (:id, :source, :account, :target, :status, :project, :parent_id, :session_id, :agent_id, :transcript, :branch, :prompt, :started_at)`)
  .run({ source: 'hub', account: null, target: null, project: 'p', parent_id: null, session_id: null, agent_id: null, transcript: null, branch: null, prompt: null, ...r });

test('every /api route needs the token', () => withApi(async ({ call }) => {
  for (const p of ['/api/runs', '/api/runs/x', '/api/quota', '/api/approvals', '/api/stream']) {
    assert.equal((await call(p, { auth: false })).status, 401, p);
  }
  assert.equal((await call('/api/approvals/1', { method: 'POST', body: { action: 'approve' }, auth: false })).status, 401);
}));

test('runs: filters, detail with events, route reason and approvals', () => withApi(async ({ db, call }) => {
  insertRun(db, { id: 'h1', target: 'codex', status: 'awaiting_approval', branch: 'agent-os/h1', prompt: 'yap', started_at: '2026-11-28T10:00:00Z' });
  insertRun(db, { id: 'c1', source: 'collector', account: 'claude2', status: 'done', project: 'q', session_id: 's', transcript: 'C:\\t.jsonl', started_at: '2026-11-28T11:00:00Z' });
  insertRun(db, { id: 'c2', source: 'collector', account: 'claude', status: 'running', parent_id: 'c1', session_id: 's', agent_id: 'a1', started_at: '2026-11-28T12:00:00Z' });
  db.prepare("INSERT INTO events (ts, event, run_id, data) VALUES ('2026-11-28T10:00:01Z', 'worker:queued', 'h1', '{}')").run();
  db.prepare("INSERT INTO events (ts, event, session_id, agent_id) VALUES ('2026-11-28T12:00:01Z', 'SubagentStart', 's', 'a1')").run();
  db.prepare("INSERT INTO route_decisions (ts, run_id, input, target, rule_id, reason) VALUES ('t', 'h1', '{}', 'codex', 'review', 'inceleme kodexe')").run();
  db.prepare("INSERT INTO approvals (run_id, risk, status, created_at) VALUES ('h1', 'destructive', 'pending', 't')").run();

  assert.deepEqual((await call('/api/runs')).body.map((r) => r.id), ['c2', 'c1', 'h1']);
  assert.deepEqual((await call('/api/runs?status=done')).body.map((r) => r.id), ['c1']);
  assert.deepEqual((await call('/api/runs?account=codex')).body.map((r) => r.id), ['h1']);
  assert.deepEqual((await call('/api/runs?project=q')).body.map((r) => r.id), ['c1']);
  assert.equal((await call('/api/runs?status=magic')).status, 400);
  assert.equal('prompt' in (await call('/api/runs')).body[0], false);

  const h1 = (await call('/api/runs/h1')).body;
  assert.deepEqual([h1.run.prompt, h1.branch, h1.route.reason, h1.approvals[0].risk, h1.events[0].event], ['yap', 'agent-os/h1', 'inceleme kodexe', 'destructive', 'worker:queued']);
  const c1 = (await call('/api/runs/c1')).body;
  assert.deepEqual([c1.transcript, c1.children.map((r) => r.id)], ['C:\\t.jsonl', ['c2']]);
  assert.equal((await call('/api/runs/c2')).body.events[0].event, 'SubagentStart');
  assert.equal((await call('/api/runs/yok')).status, 404);
  assert.equal((await call('/api/quota')).body[0].five_hour, 90);
}));

test('approvals and stop: validation, 404/409 and hub-only stop', () => withApi(async ({ db, call, calls }) => {
  insertRun(db, { id: 'h1', status: 'awaiting_approval', prompt: 'x'.repeat(5000), started_at: 't' });
  insertRun(db, { id: 'c1', source: 'collector', status: 'running', started_at: 't' });
  db.prepare("INSERT INTO approvals (run_id, risk, status, created_at) VALUES ('h1', 'files', 'pending', 't'), ('h1', 'files', 'rejected', 't')").run();

  const list = (await call('/api/approvals')).body;
  assert.deepEqual([list.length, list[0].id, list[0].prompt.length], [1, 1, 4000]);
  assert.equal((await call('/api/approvals/1', { method: 'POST', body: { action: 'maybe' } })).status, 400);
  assert.equal((await call('/api/approvals/1', { method: 'POST', body: { action: 'approve', note: 5 } })).status, 400);
  assert.equal((await call('/api/approvals/99', { method: 'POST', body: { action: 'approve' } })).status, 404);
  assert.equal((await call('/api/approvals/2', { method: 'POST', body: { action: 'approve' } })).status, 409);
  const ok = await call('/api/approvals/1', { method: 'POST', body: { action: 'reject', note: 'kapsam dar olsun' } });
  assert.deepEqual([ok.status, ok.body.run_id], [200, 'h1']);
  assert.deepEqual(calls[0], ['reject', 'h1', 'kapsam dar olsun']);

  assert.equal((await call('/api/runs/c1/stop', { method: 'POST' })).status, 409);
  assert.equal((await call('/api/runs/yok/stop', { method: 'POST' })).status, 404);
  assert.equal((await call('/api/runs/h1/stop', { method: 'POST' })).status, 200);
  assert.deepEqual(calls.at(-1), ['stop', 'h1']);
}));

test('stream: an ingested event, a run status change and a quota change reach the client', () => withApi(async ({ home, db, port, token, stream }) => {
  insertRun(db, { id: 'h1', status: 'running', started_at: 't' });
  const ctrl = new AbortController();
  const r = await fetch(`http://127.0.0.1:${port}/api/stream`, { headers: { authorization: `Bearer ${token}` }, signal: ctrl.signal });
  assert.equal(r.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const next = async (name) => {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(block)?.[1];
        if (ev === name) return JSON.parse(/^data: (.+)$/m.exec(block)[1]);
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      buf += dec.decode(value, { stream: true });
    }
  };
  try {
    await next('hello');
    assert.equal(stream.clients(), 1);
    mkdirSync(path.join(home, 'spool'));
    writeFileSync(path.join(home, 'spool', 'events-2026-11-28.jsonl'),
      JSON.stringify({ ts: '2026-11-28T10:00:00Z', account: 'claude', event: 'Stop', session_id: 's9' }) + '\n');
    ingestSpool(db, path.join(home, 'spool'));
    const ev = await next('event');
    assert.deepEqual([ev.event, ev.session_id], ['Stop', 's9']);
    db.prepare("UPDATE runs SET status = 'done' WHERE id = 'h1'").run();
    assert.deepEqual(await next('run'), { id: 'h1', status: 'done' });
    insertRun(db, { id: 'h2', status: 'queued', started_at: 't' });
    const fresh = await next('run');
    assert.deepEqual([fresh.id, fresh.status, fresh.new], ['h2', 'queued', true]);
    db.prepare("INSERT INTO quota_snapshots (ts, account, window, used_pct) VALUES ('t', 'claude', 'five_hour', 42)").run();
    assert.equal((await next('quota'))[0].used_pct, 42);
  } finally { ctrl.abort(); }
  for (let i = 0; i < 50 && stream.clients(); i++) await new Promise((res) => setTimeout(res, 20));
  assert.equal(stream.clients(), 0);
}));

test('panel files load without the token, with a strict CSP', () => withApi(async ({ port }) => {
  for (const [p, type] of [['/', 'text/html'], ['/panel/app.js', 'text/javascript'], ['/panel/style.css', 'text/css'], ['/panel/favicon.svg', 'image/svg+xml']]) {
    const r = await fetch(`http://127.0.0.1:${port}${p}`);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers.get('content-type'), `${type}; charset=utf-8`);
    assert.match(r.headers.get('content-security-policy'), /default-src 'none'; script-src 'self'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    const body = await r.text();
    assert.equal(/[0-9a-f]{64}/.test(body), false, `${p} holds no token`);
  }
  const js = await (await fetch(`http://127.0.0.1:${port}/panel/app.js`)).text();
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|eval\(/.test(js), false, 'panel builds DOM with textContent only');
  assert.equal(/\bstyle: /.test(js), false, 'no style attributes: the CSP blocks them');
  assert.equal((await fetch(`http://127.0.0.1:${port}/panel/yok.js`)).status, 401, 'only the panel files skip auth');
}));

test('diffStat reports changed and untracked files in a run worktree', async () => {
  const home = tmp();
  try {
    assert.equal(await diffStat(home, { id: 'r1', branch: null }), null);
    assert.equal(await diffStat(home, { id: 'r1', branch: 'agent-os/run-r1' }), null);
    const dir = worktreeDir(home, 'r1');
    mkdirSync(dir, { recursive: true });
    const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
    git('init', '-q');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    writeFileSync(path.join(dir, 'a.txt'), 'x\n');
    git('add', 'a.txt');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'a');
    writeFileSync(path.join(dir, 'a.txt'), 'y\n');
    writeFileSync(path.join(dir, 'b.txt'), 'new\n');
    const d = await diffStat(home, { id: 'r1', branch: 'agent-os/run-r1' });
    assert.match(d.stat, /a\.txt/);
    assert.deepEqual(d.untracked, ['b.txt']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('stream: a client that stops reading is dropped once its buffer passes 1 MB', async () => {
  const db = await openDb(':memory:');
  const stream = createStream(db, { intervalMs: 60000 });
  const req = new EventEmitter();
  const res = { writableLength: 0, destroyed: false, writeHead() {}, write() { return true; }, end() {}, destroy() { this.destroyed = true; } };
  try {
    stream.attach(req, res);
    assert.equal(stream.clients(), 1);
    res.writableLength = 2 * 1024 * 1024;
    db.prepare("INSERT INTO events (ts, event) VALUES ('t', 'Stop')").run();
    stream.poll();
    assert.equal(res.destroyed, true);
    assert.equal(stream.clients(), 0);
  } finally { stream.close(); db.close(); }
});

test('stream: a finished run that starts again is sent once', async () => {
  const db = await openDb(':memory:');
  const stream = createStream(db, { intervalMs: 60000 });
  const runs = [];
  const res = { writableLength: 0, writeHead() {}, end() {}, destroy() {}, write(c) { if (c.startsWith('event: run')) runs.push(JSON.parse(/^data: (.+)$/m.exec(c)[1])); } };
  try {
    insertRun(db, { id: 'c1', source: 'collector', status: 'done', started_at: 't' });
    stream.attach(new EventEmitter(), res);
    db.prepare("UPDATE runs SET status = 'running' WHERE id = 'c1'").run();
    insertRun(db, { id: 'h2', status: 'queued', started_at: 't' });
    stream.poll();
    stream.poll();
    assert.deepEqual(runs.map((r) => [r.id, r.status, r.new ?? false]), [['h2', 'queued', true], ['c1', 'running', false]]);
    db.prepare("UPDATE runs SET status = 'done' WHERE id = 'c1'").run();
    stream.poll();
    assert.deepEqual(runs.at(-1), { id: 'c1', status: 'done' });
  } finally { stream.close(); db.close(); }
});

test('stream: clients over the limit get 503, a closed one frees its place', async () => {
  const db = await openDb(':memory:');
  const stream = createStream(db, { intervalMs: 60000, maxClients: 1 });
  const fake = () => ({ code: null, writableLength: 0, writeHead(c) { this.code = c; return this; }, write() { return true; }, end() {}, destroy() {} });
  try {
    const first = new EventEmitter();
    const [a, b, c] = [fake(), fake(), fake()];
    stream.attach(first, a);
    stream.attach(new EventEmitter(), b);
    assert.deepEqual([a.code, b.code, stream.clients()], [200, 503, 1]);
    first.emit('close');
    stream.attach(new EventEmitter(), c);
    assert.deepEqual([c.code, stream.clients()], [200, 1]);
  } finally { stream.close(); db.close(); }
});

test('panelUrl keeps the code in the fragment', () => {
  const u = new URL(panelUrl(7077, 'ab'.repeat(32)));
  assert.deepEqual([u.host, u.pathname, u.search, u.hash], ['127.0.0.1:7077', '/', '', `#code=${'ab'.repeat(32)}`]);
});
