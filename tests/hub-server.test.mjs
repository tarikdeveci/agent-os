import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub, createOpenCodes, ensureToken, tokenPath, hubPort, DEFAULT_PORT } from '../hub/server.mjs';
import { openDb } from '../hub/db.mjs';
import { baseRoutes, openUrl } from '../hub/cli.mjs';

const CLI = fileURLToPath(new URL('../hub/cli.mjs', import.meta.url));

function tmp() { return mkdtempSync(path.join(os.tmpdir(), 'agent-os-hubsrv-')); }

function request(port, p, { host, token } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: host || `127.0.0.1:${port}` };
    if (token) headers.authorization = `Bearer ${token}`;
    http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: body ? JSON.parse(body) : null }));
    }).on('error', reject);
  });
}

function post(port, p, body, { token, type = 'application/json' } = {}) {
  return new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const headers = { host: `127.0.0.1:${port}`, 'content-type': type, 'content-length': Buffer.byteLength(data) };
    if (token) headers.authorization = `Bearer ${token}`;
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out ? JSON.parse(out) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

const fakeQuota = () => [
  { account: 'claude', five_hour: 90, seven_day: 50, resets_at: null, age_min: 2 },
  { account: 'claude2', five_hour: 30, seven_day: 50, resets_at: null, age_min: 2 },
];

async function withHub(fn) {
  const home = tmp();
  const db = await openDb(':memory:');
  const hub = createHub({ home, port: 0, routes: baseRoutes(db, { readQuota: fakeQuota }) });
  const port = await hub.listen();
  try { await fn({ home, port, token: ensureToken(home), db }); } finally {
    await hub.close(); db.close(); rmSync(home, { recursive: true, force: true });
  }
}

test('ensureToken creates a 64-hex token once and reuses it', () => {
  const home = tmp();
  try {
    const a = ensureToken(home);
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(ensureToken(home), a);
    assert.equal(readFileSync(tokenPath(home), 'utf8').trim(), a);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('hubPort reads AGENT_OS_HUB_PORT and falls back on bad values', () => {
  assert.equal(hubPort({ AGENT_OS_HUB_PORT: '7100' }), 7100);
  assert.equal(hubPort({ AGENT_OS_HUB_PORT: 'abc' }), DEFAULT_PORT);
  assert.equal(hubPort({}), DEFAULT_PORT);
});

test('/health answers without a token', () => withHub(async ({ port }) => {
  const r = await request(port, '/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
}));

test('/runs needs the bearer token', () => withHub(async ({ port, token, db }) => {
  assert.equal((await request(port, '/runs')).status, 401);
  assert.equal((await request(port, '/runs', { token: 'f'.repeat(64) })).status, 401);
  db.prepare("INSERT INTO runs (id, source, status, started_at) VALUES ('r1', 'hub', 'queued', '2026-11-28T10:00:00Z')").run();
  const ok = await request(port, '/runs', { token });
  assert.equal(ok.status, 200);
  assert.equal(ok.body[0].id, 'r1');
}));

test('unknown paths stay 401 without a token, 404 with one', () => withHub(async ({ port, token }) => {
  assert.equal((await request(port, '/nope')).status, 401);
  assert.equal((await request(port, '/nope', { token })).status, 404);
}));

test('a foreign Host header is refused (DNS rebinding guard)', () => withHub(async ({ port, token }) => {
  assert.equal((await request(port, '/health', { host: `evil.example:${port}` })).status, 421);
  assert.equal((await request(port, '/runs', { host: `localhost:${port}`, token })).status, 200);
}));

test('POST /route decides, records and validates', () => withHub(async ({ port, token, db }) => {
  assert.equal((await post(port, '/route', { task: { kind: 'research' } })).status, 401);
  const ok = await post(port, '/route', { task: { kind: 'research', files_estimate: 12 }, run_id: 'r9' }, { token });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.target, ok.body.rule_id, ok.body.approval], ['claude2', 'research-content', true]);
  const row = db.prepare('SELECT run_id, target FROM route_decisions WHERE id = ?').get(ok.body.decision_id);
  assert.deepEqual({ ...row }, { run_id: 'r9', target: 'claude2' });
  assert.equal((await post(port, '/route', { task: { kind: 'magic' } }, { token })).status, 400);
  assert.equal((await post(port, '/route', '{nope', { token })).status, 400);
  assert.equal((await post(port, '/route', 'x', { token, type: 'text/plain' })).status, 415);
  assert.equal((await post(port, '/route', { task: { kind: 'review', text: 'x'.repeat(70000) } }, { token })).status, 413);
}));

test('worker endpoints: dispatch, approvals, run actions, shutdown', async () => {
  const home = tmp();
  const db = await openDb(':memory:');
  const calls = [];
  let down = 0;
  const workers = {
    dispatch: (b) => { if (!b?.prompt) throw new TypeError('dispatch: prompt'); calls.push(['dispatch', b.prompt]); return { run_id: 'r1', status: 'queued' }; },
    approve: (id, note) => { calls.push(['approve', id, note]); return { ok: true, status: 'queued' }; },
    reject: (id) => ({ ok: false, error: id === 'gone' ? 'run not found' : 'run is done' }),
    stop: (id) => { calls.push(['stop', id]); return { ok: true, status: 'stopping' }; },
  };
  const hub = createHub({ home, port: 0, routes: baseRoutes(db, { workers, onShutdown: () => { down++; } }) });
  const port = await hub.listen();
  const token = ensureToken(home);
  try {
    assert.equal((await post(port, '/dispatch', { prompt: 'x' })).status, 401);
    assert.deepEqual((await post(port, '/dispatch', { prompt: 'x' }, { token })).body, { run_id: 'r1', status: 'queued' });
    assert.equal((await post(port, '/dispatch', {}, { token })).status, 400);
    db.prepare("INSERT INTO runs (id, source, status, task) VALUES ('r2', 'hub', 'awaiting_approval', 'sil')").run();
    db.prepare("INSERT INTO approvals (run_id, risk, status, created_at) VALUES ('r2', 'destructive', 'pending', '2026-11-28T10:00:00Z')").run();
    const ap = await request(port, '/approvals', { token });
    assert.deepEqual([ap.body.length, ap.body[0].run_id, ap.body[0].task], [1, 'r2', 'sil']);
    assert.equal((await post(port, '/runs/r2/approve', { note: 'olur' }, { token })).status, 200);
    assert.equal((await post(port, '/runs/r2/reject', {}, { token })).status, 409);
    assert.equal((await post(port, '/runs/gone/reject', {}, { token })).status, 404);
    assert.equal((await post(port, '/runs/r2/stop', {}, { token })).status, 200);
    assert.equal((await post(port, '/runs/a%2Fb/stop', {}, { token })).status, 404);
    assert.deepEqual(calls.slice(1), [['approve', 'r2', 'olur'], ['stop', 'r2']]);
    assert.equal((await post(port, '/shutdown', {}, { token })).status, 200);
    await new Promise((r) => setImmediate(r));
    assert.equal(down, 1);
  } finally { await hub.close(); db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('cli start, status and stop manage a detached hub', () => {
  const home = tmp();
  const env = { ...process.env, AGENT_OS_HOME: home, AGENT_OS_TARGET_HOME: home, AGENT_OS_HUB_PORT: String(17000 + (process.pid % 2000)) };
  const run = (cmd) => spawnSync(process.execPath, [CLI, cmd], { env, encoding: 'utf8', timeout: 15000 });
  try {
    mkdirSync(path.join(home, 'spool'));
    writeFileSync(path.join(home, 'spool', 'events-2026-11-28.jsonl'),
      JSON.stringify({ ts: '2026-11-28T10:00:00Z', account: 'claude', event: 'Stop', session_id: 's' }) + '\n');
    writeFileSync(path.join(home, 'hub.pid'), JSON.stringify({ pid: 999999, port: 1 }));
    const stale = run('status');
    assert.equal(stale.status, 1);
    assert.match(stale.stdout, /eski hub\.pid silindi/);
    assert.ok(!existsSync(path.join(home, 'hub.pid')));
    const s = run('start');
    assert.equal(s.status, 0, s.stderr);
    assert.match(s.stdout, /hub basladi/);
    assert.ok(existsSync(path.join(home, 'hub.pid')));
    assert.match(run('start').stdout, /zaten calisiyor/);
    const st = run('status');
    assert.equal(st.status, 0);
    assert.match(st.stdout, /1 yeni, 0 bozuk/);
    assert.match(st.stdout, /bekleyen onay: 0/);
    assert.match(run('stop').stdout, /durduruldu/);
    assert.equal(run('status').status, 1);
    assert.ok(!existsSync(path.join(home, 'hub.pid')));
  } finally {
    run('stop');
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('open codes work once, expire, and the oldest goes when there are too many', () => {
  let t = 0;
  const codes = createOpenCodes({ ttlMs: 100, max: 2, now: () => t });
  const a = codes.issue();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(codes.take(a), true);
  assert.equal(codes.take(a), false);
  for (const bad of [undefined, null, {}, 'x']) assert.equal(codes.take(bad), false);
  const late = codes.issue();
  t = 100;
  assert.equal(codes.take(late), false);
  const [x, y, z] = [codes.issue(), codes.issue(), codes.issue()];
  assert.deepEqual([x, y, z].map((c) => codes.take(c)), [false, true, true]);
});

test('the panel URL holds a one-time code, never the token; only the token can ask for one', async () => {
  await withHub(async ({ home, port, token }) => {
    assert.equal((await post(port, '/open-code', {})).status, 401);
    const url = await openUrl(home, port);
    assert.ok(!url.includes(token));
    const code = new URL(url).hash.replace('#code=', '');
    assert.equal((await post(port, '/open-code/redeem', { code }, { type: 'text/plain' })).status, 415);
    assert.equal((await post(port, '/open-code/redeem', { code: 'ab'.repeat(32) })).status, 401);
    assert.equal((await post(port, '/open-code/redeem', null)).status, 401);
    assert.deepEqual(await post(port, '/open-code/redeem', { code }), { status: 200, body: { token } });
    assert.equal((await post(port, '/open-code/redeem', { code })).status, 401);
  });
});

test('openUrl tells the user to restart a hub that has no open codes yet', async () => {
  const home = tmp();
  const old = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  await new Promise((resolve) => old.listen(0, '127.0.0.1', resolve));
  try {
    await assert.rejects(openUrl(home, old.address().port), /hub:stop/);
  } finally { old.closeAllConnections(); old.close(); rmSync(home, { recursive: true, force: true }); }
});
