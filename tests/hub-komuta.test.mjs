// Panel as a command center: new requests, picking who does it, replies that resume the session,
// and the conversation rebuilt from worker stream lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../hub/db.mjs';
import { createWorkers, workerCommand } from '../hub/workers.mjs';
import { messagesOf, threadOf } from '../hub/thread.mjs';
import { knownFolders } from '../hub/api.mjs';
import { createHub, ensureToken } from '../hub/server.mjs';
import { baseRoutes } from '../hub/cli.mjs';

// Fake worker: records its arguments and prompt, answers like claude stream-json.
const FAKE = `let s = '';
process.stdin.on('data', (c) => { s += c; }).on('end', () => {
  const resumed = process.argv.includes('--resume') ? process.argv[process.argv.indexOf('--resume') + 1] : null;
  const sid = resumed || 'sess-' + process.pid;
  console.log(JSON.stringify({ type: 'system', session_id: sid }));
  console.log(JSON.stringify({ type: 'assistant', session_id: sid, message: { content: [
    { type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } },
    { type: 'text', text: 'cevap: ' + s.trim() + (resumed ? ' (devam ' + resumed + ')' : '') } ] } }));
  console.log(JSON.stringify({ type: 'result', result: 'bitti: ' + s.trim() }));
});
`;

const quota = () => [
  { account: 'claude', five_hour: 10, seven_day: 10, resets_at: null, age_min: 1 },
  { account: 'claude2', five_hour: 50, seven_day: 10, resets_at: null, age_min: 1 },
  { account: 'codex', five_hour: 10, seven_day: 10, resets_at: null, age_min: 1 },
];

async function setup() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-komuta-'));
  const fake = path.join(home, 'fake.mjs');
  writeFileSync(fake, FAKE);
  const db = await openDb(':memory:');
  const seen = [];
  const w = createWorkers({ db, home, readQuota: quota, env: { ...process.env }, userHome: home, root: os.tmpdir(),
    commandFor: (run) => { seen.push(run); return { cmd: process.execPath, args: [fake, ...(run.resume_session ? ['--resume', run.resume_session] : [])] }; } });
  const run = (id) => db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
  const until = async (fn, ms = 10000) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 25)); }
  };
  const done = () => { w.shutdown(); db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); };
  return { home, db, w, run, until, seen, done };
}

test('workerCommand resumes a claude or codex session', () => {
  const c = workerCommand({ target: 'claude', model: 'sonnet', sandbox: 'read-only', resume_session: 's1' });
  assert.deepEqual(c.args.slice(c.args.indexOf('--resume'), c.args.indexOf('--resume') + 2), ['--resume', 's1']);
  const x = workerCommand({ target: 'codex', sandbox: 'read-only', workdir: 'D', resume_session: 't1' });
  assert.deepEqual(x.args.slice(-3), ['resume', 't1', '-']);
  assert.ok(!workerCommand({ target: 'claude' }).args.includes('--resume'));
});

test('the user can pick the target; the router still decides approval', async () => {
  const t = await setup();
  try {
    const a = t.w.dispatch({ prompt: 'bunu araştır', cwd: os.tmpdir(), target: 'claude2', task: { kind: 'research' } });
    assert.equal(a.decision.target, 'claude2');
    assert.match(a.decision.reason, /kullanıcı seçti: claude2/);
    const b = t.w.dispatch({ prompt: 'eski dosyaları sil', cwd: os.tmpdir(), target: 'codex', task: { kind: 'other', destructive: true } });
    assert.deepEqual([b.decision.target, b.status, b.decision.model], ['codex', 'awaiting_approval', null]);
    assert.throws(() => t.w.dispatch({ prompt: 'x', cwd: os.tmpdir(), target: 'gpt' }), /target must be/);
    const c = t.w.dispatch({ prompt: 'mimariyi seç', cwd: os.tmpdir(), task: { kind: 'architecture' } });
    assert.equal(c.status, 'interactive', 'MCP callers still get interactive');
    const d = t.w.dispatch({ prompt: 'mimariyi seç', cwd: os.tmpdir(), task: { kind: 'architecture' }, fallback: true });
    assert.deepEqual([d.decision.target, d.decision.model], ['claude', 'opus'], 'the panel falls back to a Claude worker');
    await t.until(() => t.run(d.run_id).status === 'done');
  } finally { t.done(); }
});

test('a reply resumes the session in the same folder and builds one thread', async () => {
  const t = await setup();
  try {
    const first = t.w.dispatch({ prompt: 'ilk soru', cwd: os.tmpdir(), target: 'claude', task: { kind: 'research' } });
    assert.throws(() => t.w.reply(first.run_id, 'erken'), /wait until it ends/);
    await t.until(() => t.run(first.run_id).status === 'done');
    const sid = t.run(first.run_id).session_id;
    assert.ok(sid);
    const second = t.w.reply(first.run_id, 'ikinci soru');
    assert.equal(second.decision.reason, 'aynı konuşmanın devamı');
    await t.until(() => t.run(second.run_id).status === 'done');
    const r2 = t.run(second.run_id);
    assert.deepEqual([r2.parent_id, r2.resume_session, r2.target, r2.sandbox, r2.workdir], [first.run_id, sid, 'claude', 'read-only', os.tmpdir()]);
    assert.equal(t.seen.at(-1).resume_session, sid);
    const thread = threadOf(t.db, second.run_id);
    assert.deepEqual(thread.map((r) => r.id), [first.run_id, second.run_id]);
    assert.deepEqual(threadOf(t.db, first.run_id).map((r) => r.id), [first.run_id, second.run_id], 'same thread from either end');
    assert.deepEqual(thread[1].messages.map((m) => m.role), ['tool', 'assistant']);
    assert.equal(thread[1].messages[0].text, 'Read: README.md');
    assert.match(thread[1].messages[1].text, new RegExp(`cevap: ikinci soru \\(devam ${sid}\\)`));
    assert.throws(() => t.w.reply('yok', 'x'), /not found/);
  } finally { t.done(); }
});

test('messagesOf reads codex items and skips what it cannot parse', () => {
  const ev = (o) => ({ ts: 't', data: typeof o === 'string' ? o : JSON.stringify(o) });
  const m = messagesOf([
    ev({ type: 'item.completed', item: { type: 'command_execution', command: 'git status' } }),
    ev({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'a.js' }, { path: 'b.js' }] } }),
    ev({ type: 'item.completed', item: { type: 'agent_message', text: 'tamam' } }),
    ev({ type: 'item.completed', item: { type: 'reasoning', text: 'gizli' } }),
    ev('{"type":"assistant","message":{"content":[{"type":"text","text":"yar'),
    ev({ type: 'result', result: 'özet' }),
  ]);
  assert.deepEqual(m.map((x) => x.text), ['$ git status', 'dosya: a.js, b.js', 'tamam']);
});

test('knownFolders lists recent run folders, then git repos under the root', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agent-os-root-'));
  try {
    for (const p of ['a/.git', 'b/inner/.git', 'node_modules/x/.git', 'c']) mkdirSync(path.join(root, p), { recursive: true });
    const db = await openDb(':memory:');
    db.prepare("INSERT INTO runs (id, source, status, cwd, created_at) VALUES ('h1', 'hub', 'done', ?, '2026-11-28')").run(os.tmpdir());
    db.prepare("INSERT INTO runs (id, source, status, cwd, created_at) VALUES ('h2', 'hub', 'done', 'Z:\\\\yok', '2026-11-29')").run();
    assert.deepEqual(knownFolders(db, root), [os.tmpdir(), path.join(root, 'a'), path.join(root, 'b', 'inner')]);
    // The same folder written with forward slashes is not listed twice.
    db.prepare("INSERT INTO runs (id, source, status, cwd, created_at) VALUES ('h3', 'hub', 'done', ?, '2026-11-30')").run(path.join(root, 'a').replace(/\\/g, '/'));
    assert.equal(knownFolders(db, root).filter((p) => p === path.join(root, 'a')).length, 1);
    assert.equal(knownFolders(db, root).length, 3);
    db.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('panel routes: new request, reply and folders', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-komuta-api-'));
  const db = await openDb(':memory:');
  const calls = [];
  const workers = {
    dispatch: (i) => { calls.push(['dispatch', i]); if (!i.prompt) throw new TypeError('dispatch: prompt must be 1 to 20000 chars'); return { run_id: 'hub-1', status: 'queued', decision: {} }; },
    reply: (id, p) => { calls.push(['reply', id, p]); if (id === 'busy') throw new TypeError('dispatch: run is running; wait until it ends'); return { run_id: 'hub-2', status: 'queued', decision: {} }; },
  };
  const hub = createHub({ home, port: 0, routes: baseRoutes(db, { readQuota: quota, workers }) });
  const port = await hub.listen();
  const token = ensureToken(home);
  const call = async (p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    const ok = await call('/api/runs', { prompt: 'merhaba', cwd: os.tmpdir(), target: 'codex', writes: true, kind: 'review' });
    assert.equal(ok.status, 200);
    assert.deepEqual(calls[0][1], { prompt: 'merhaba', cwd: os.tmpdir(), target: 'codex', task: { writes: 'cwd', kind: 'review' }, fallback: true });
    assert.equal((await call('/api/runs', { cwd: os.tmpdir() })).status, 400);
    assert.equal((await call('/api/runs', { prompt: 'x', writes: 'evet' })).status, 400);
    assert.equal((await call('/api/runs/hub-1/reply', { prompt: 'devam' })).status, 200);
    const busy = await call('/api/runs/busy/reply', { prompt: 'devam' });
    assert.deepEqual([busy.status, busy.body.error], [409, 'run is running; wait until it ends']);
    const f = await call('/api/folders');
    assert.ok(Array.isArray(f.body.folders));
    const d = await call('/api/runs/hub-1');
    assert.equal(d.status, 404);
  } finally { await hub.close(); db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('quota routes: reading starts an unforced probe, refresh forces one and waits', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-komuta-quota-'));
  const db = await openDb(':memory:');
  const asks = [];
  const probe = { refresh: async (o) => { asks.push(o.force); return { probed: ['claude'], updated: ['claude'] }; } };
  const hub = createHub({ home, port: 0, routes: baseRoutes(db, { readQuota: quota, probe }) });
  const port = await hub.listen();
  const token = ensureToken(home);
  const call = async (p, method = 'GET') => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { authorization: `Bearer ${token}` } });
    return { status: r.status, body: await r.json() };
  };
  try {
    assert.ok(Array.isArray((await call('/api/quota')).body));
    const r = await call('/api/quota/refresh', 'POST');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.updated, ['claude']);
    assert.ok(Array.isArray(r.body.quota));
    assert.deepEqual(asks, [false, true]);
  } finally { await hub.close(); db.close(); rmSync(home, { recursive: true, force: true }); }
});
