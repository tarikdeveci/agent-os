import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub, ensureToken } from '../hub/server.mjs';
import { openDb } from '../hub/db.mjs';
import { baseRoutes } from '../hub/cli.mjs';
import { TOOLS, handle, httpCaller, hubTarget } from '../hub/mcp.mjs';

const BRIDGE = fileURLToPath(new URL('../hub/mcp.mjs', import.meta.url));
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'agent-os-mcp-'));
const msg = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

// Starts the bridge as a child, sends lines, collects one answer per request id.
function bridge(home) {
  const p = spawn(process.execPath, [BRIDGE], { env: { ...process.env, AGENT_OS_HOME: home, AGENT_OS_HUB_PORT: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let buf = '';
  p.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(m.id)?.(m);
    }
  });
  const send = (m) => new Promise((resolve) => { waiting.set(m.id, resolve); p.stdin.write(JSON.stringify(m) + '\n'); });
  return { send, raw: (line) => p.stdin.write(line + '\n'), close: () => p.kill() };
}

test('bridge process: initialize, tools/list and a clear error while the hub is down', async () => {
  const home = tmp();
  const b = bridge(home);
  try {
    const init = await b.send(msg(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }));
    assert.deepEqual([init.result.protocolVersion, init.result.serverInfo.name, typeof init.result.capabilities.tools], ['2025-03-26', 'agent-os', 'object']);
    b.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    const list = await b.send(msg(2, 'tools/list'));
    assert.deepEqual(list.result.tools.map((t) => t.name), ['route_task', 'dispatch_task', 'get_run', 'list_runs', 'get_quota', 'approve_run']);
    for (const t of list.result.tools) assert.equal(t.inputSchema.type, 'object');
    const q = await b.send(msg(3, 'tools/call', { name: 'get_quota', arguments: {} }));
    assert.equal(q.result.isError, true);
    assert.match(q.result.content[0].text, /hub kapali.*npm run hub/);
    assert.deepEqual((await b.send(msg(4, 'ping'))).result, {});
    b.raw('{bozuk');
    assert.equal((await b.send(msg(5, 'nope'))).error.code, -32601);
  } finally { b.close(); rmSync(home, { recursive: true, force: true }); }
});

test('tool descriptions stay small', () => {
  const size = JSON.stringify(TOOLS.map(({ call: _c, ...t }) => t)).length;
  assert.ok(size < 6000, `tools/list is ${size} chars`);
});

test('tools reach a live hub: quota, route, runs, approve and input checks', async () => {
  const home = tmp();
  const db = await openDb(':memory:');
  const calls = [];
  const workers = {
    dispatch: (b) => { calls.push(['dispatch', b]); return { run_id: 'r9', status: 'queued' }; },
    approve: (id, note) => { calls.push(['approve', id, note]); return { ok: true, status: 'queued' }; },
    reject: (id) => ({ ok: false, error: id === 'gone' ? 'run not found' : 'run is done' }),
    stop: () => ({ ok: true }),
  };
  const quota = () => [{ account: 'claude', five_hour: 90, seven_day: 50, resets_at: null, age_min: 1 },
    { account: 'claude2', five_hour: 10, seven_day: 10, resets_at: null, age_min: 1 }];
  const hub = createHub({ home, port: 0, routes: baseRoutes(db, { readQuota: quota, workers }) });
  const port = await hub.listen();
  ensureToken(home);
  writeFileSync(path.join(home, 'hub.pid'), JSON.stringify({ pid: process.pid, port }));
  const call = httpCaller(home);
  const tool = async (name, args) => (await handle(msg(1, 'tools/call', { name, arguments: args }), call, {})).result;
  try {
    assert.equal(hubTarget(home).port, port);
    const q = await tool('get_quota', {});
    assert.equal(JSON.parse(q.content[0].text)[1].account, 'claude2');
    const r = JSON.parse((await tool('route_task', { kind: 'research', text: 'kaynak tara' })).content[0].text);
    assert.deepEqual([r.target, r.rule_id], ['claude2', 'research-content']);
    assert.equal((await tool('route_task', { kind: 'magic' })).isError, true);
    const d = await tool('dispatch_task', { prompt: 'yap', cwd: home, kind: 'research' });
    assert.equal(JSON.parse(d.content[0].text).run_id, 'r9');
    assert.deepEqual(calls[0][1], { prompt: 'yap', cwd: home, task: { kind: 'research' } });
    db.prepare("INSERT INTO runs (id, source, status, task, started_at) VALUES ('r2', 'hub', 'done', 'is', '2026-11-28T10:00:00Z')").run();
    db.prepare("INSERT INTO events (ts, event, run_id, data) VALUES ('2026-11-28T10:00:01Z', 'worker:result', 'r2', '{}')").run();
    const one = JSON.parse((await tool('get_run', { run_id: 'r2' })).content[0].text);
    assert.deepEqual([one.run.status, one.events.length], ['done', 1]);
    assert.match((await tool('get_run', { run_id: 'yok' })).content[0].text, /404/);
    assert.match((await tool('get_run', { run_id: '../x' })).content[0].text, /gecersiz/);
    assert.equal(JSON.parse((await tool('list_runs', { limit: 5 })).content[0].text).length, 1);
    assert.equal((await tool('approve_run', { run_id: 'r2', approve: true, note: 'olur' })).isError, false);
    assert.deepEqual(calls[1], ['approve', 'r2', 'olur']);
    assert.match((await tool('approve_run', { run_id: 'gone', approve: false })).content[0].text, /404/);
    assert.match((await tool('approve_run', { run_id: 'r2' })).content[0].text, /eksik alan: approve/);
    assert.equal((await handle(msg(2, 'tools/call', { name: 'yok' }), call)).error.code, -32602);
    assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/x' }, call), null);
  } finally { await hub.close(); db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('a hub worker cannot approve through MCP; a user session can', async () => {
  const calls = [];
  const call = async (...a) => { calls.push(a); return { ok: true, text: '{}' }; };
  const ask = { name: 'approve_run', arguments: { run_id: 'hub-20261128000000-abcdef', approve: true } };
  const worker = (await handle(msg(1, 'tools/call', ask), call, { AGENT_OS_RUN_ID: 'hub-x' })).result;
  assert.equal(worker.isError, true);
  assert.equal(calls.length, 0);
  const user = (await handle(msg(2, 'tools/call', ask), call, {})).result;
  assert.equal(user.isError, false);
  assert.equal(calls.length, 1);
});
