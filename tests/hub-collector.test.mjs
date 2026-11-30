import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync, symlinkSync } from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../hub/db.mjs';
import { collectTranscripts, defaultSources, parseClaude, parseCodex } from '../hub/collector.mjs';
import { recordQuota, latestQuota, pruneEvents, pruneRuns } from '../hub/quota-poll.mjs';

const j = (...objs) => objs.map((o) => JSON.stringify(o)).join('\n') + '\n';

function fakeHome() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-collect-'));
  const p1 = path.join(home, '.claude', 'projects', 'C--work-agent-os');
  mkdirSync(path.join(p1, 'sess-a', 'subagents'), { recursive: true });
  writeFileSync(path.join(p1, 'sess-a.jsonl'), j(
    { type: 'queue-operation', sessionId: 'sess-a', timestamp: '2026-11-28T09:00:00Z' },
    { type: 'user', sessionId: 'sess-a', cwd: 'C:\\work\\agent-os', timestamp: '2026-11-28T09:00:01Z', message: { role: 'user', content: '<system-reminder>skip</system-reminder>' } },
    { type: 'user', sessionId: 'sess-a', cwd: 'C:\\work\\agent-os', timestamp: '2026-11-28T09:00:02Z', message: { role: 'user', content: [{ type: 'text', text: 'Hub planini yaz ' + 'x'.repeat(300) }] } },
  ));
  writeFileSync(path.join(p1, 'sess-a', 'subagents', 'agent-1.jsonl'), j({ type: 'user', sessionId: 'sub' }));
  const p2 = path.join(home, '.claude-hesap2', 'projects', 'C--work-site');
  mkdirSync(p2, { recursive: true });
  writeFileSync(path.join(p2, 'sess-b.jsonl'), j({ type: 'user', sessionId: 'sess-b', cwd: 'C:\\work\\site', timestamp: '2026-11-28T08:00:00Z', message: { role: 'user', content: 'Siteyi incele' } }));
  const p3 = path.join(home, '.codex', 'sessions', '2026', '11', '28');
  mkdirSync(p3, { recursive: true });
  writeFileSync(path.join(p3, 'rollout-2026-11-28T07-00-00-abc.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(j(
    { type: 'session_meta', timestamp: '2026-11-28T07:00:00Z', payload: { id: 'cx-1', cwd: 'C:\\work\\agent-os', timestamp: '2026-11-28T07:00:00Z' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Diff incele' }] } },
  ))));
  return home;
}

test('parsers skip harness text and keep 200 chars of the first real message', () => {
  const c = parseClaude(j({ type: 'user', sessionId: 's', message: { role: 'user', content: '<x>' } },
    { type: 'user', message: { role: 'user', content: 'a'.repeat(250) } }));
  assert.equal(c.task.length, 200);
  const x = parseCodex(j({ type: 'session_meta', payload: { id: 'q', cwd: 'C:\\p' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'iş' }] } }));
  assert.deepEqual([x.session, x.task], ['q', 'iş']);
});

test('collector maps both Claude accounts and Codex, skips subagent files, is incremental', async () => {
  const home = fakeHome();
  const db = await openDb(':memory:');
  const now = Date.now();
  try {
    const s1 = await collectTranscripts(db, defaultSources(home), now);
    assert.deepEqual([s1.seen, s1.updated, s1.errors], [3, 3, 0]);
    const rows = db.prepare('SELECT id, account, project, cwd, task, status, started_at FROM runs ORDER BY id').all();
    assert.deepEqual(rows.map((r) => r.id), ['cs:sess-a', 'cs:sess-b', 'cx:cx-1']);
    const a = rows.find((r) => r.id === 'cs:sess-a');
    assert.equal(a.project, 'agent-os');
    // the panel offers "new request in this folder" for a watched session, so its folder is kept
    assert.equal(a.cwd, 'C:\\work\\agent-os');
    assert.equal(rows.find((r) => r.id === 'cx:cx-1').cwd, 'C:\\work\\agent-os');
    assert.ok(a.task.startsWith('Hub planini yaz'));
    assert.equal(a.task.length, 200);
    assert.equal(a.status, 'running');
    assert.equal(rows.find((r) => r.id === 'cx:cx-1').task, 'Diff incele');
    assert.equal((await collectTranscripts(db, defaultSources(home), now)).updated, 0);
    // unchanged files are not re-read, yet a session that went quiet must stop showing as running
    await collectTranscripts(db, defaultSources(home), now + 24 * 3600000);
    assert.equal(db.prepare("SELECT status FROM runs WHERE id = 'cs:sess-a'").get().status, 'done');
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('a junctioned second account dir is read once; account comes from hook events', async () => {
  const home = fakeHome();
  const db = await openDb(':memory:');
  try {
    const h2 = path.join(home, '.claude-hesap2', 'projects');
    rmSync(h2, { recursive: true, force: true });
    symlinkSync(path.join(home, '.claude', 'projects'), h2, 'junction');
    db.prepare("INSERT INTO events (ts, account, event, session_id) VALUES ('2026-11-28T09:05:00Z', 'claude2', 'Stop', 'sess-a')").run();
    const s = await collectTranscripts(db, defaultSources(home));
    assert.equal(s.seen, 2);
    const rows = db.prepare("SELECT id, account FROM runs WHERE id LIKE 'cs:%'").all();
    assert.deepEqual(rows, [{ id: 'cs:sess-a', account: 'claude2' }].map((r) => ({ __proto__: null, ...r })));
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('files older than 7 days are ignored and idle sessions are done', async () => {
  const home = fakeHome();
  const db = await openDb(':memory:');
  try {
    const f = path.join(home, '.claude-hesap2', 'projects', 'C--work-site', 'sess-b.jsonl');
    const old = new Date(Date.now() - 8 * 86400000);
    utimesSync(f, old, old);
    const idle = path.join(home, '.claude', 'projects', 'C--work-agent-os', 'sess-a.jsonl');
    const hourAgo = new Date(Date.now() - 3600000);
    utimesSync(idle, hourAgo, hourAgo);
    const s = await collectTranscripts(db, defaultSources(home));
    assert.equal(s.seen, 2);
    assert.equal(db.prepare("SELECT status FROM runs WHERE id = 'cs:sess-a'").get().status, 'done');
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('recordQuota stores only changes and latestQuota returns the newest per window', async () => {
  const db = await openDb(':memory:');
  const rows = [{ account: 'claude', five_hour: 12, seven_day: 93, resets_at: 1795888200, age_min: 5 },
    { account: 'claude2', five_hour: null, seven_day: null, resets_at: null, age_min: null }];
  assert.equal(recordQuota(db, rows), 2);
  assert.equal(recordQuota(db, rows), 0);
  rows[0].five_hour = 20;
  assert.equal(recordQuota(db, rows), 1);
  const latest = latestQuota(db);
  assert.equal(latest.length, 2);
  assert.equal(latest.find((r) => r.window === 'five_hour').used_pct, 20);
  db.close();
});

test('pruneEvents drops events older than 90 days', async () => {
  const db = await openDb(':memory:');
  const ins = db.prepare("INSERT INTO events (ts, event) VALUES (?, 'Stop')");
  ins.run(new Date(Date.now() - 91 * 86400000).toISOString());
  ins.run(new Date().toISOString());
  assert.equal(pruneEvents(db), 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1);
  db.close();
});

test('hub worker sessions are not mirrored; a turn end closes a session; a lost subagent stops', async () => {
  const home = fakeHome();
  const db = await openDb(':memory:');
  try {
    const sources = defaultSources(home);
    // A hub run owns sess-b: its transcript must not become a second, "running" row.
    db.prepare("INSERT INTO runs (id, source, method, status, session_id, created_at) VALUES ('hub-1', 'hub', 'worker', 'done', 'sess-b', 't')").run();
    await collectTranscripts(db, sources);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM runs WHERE id = 'cs:sess-b'").get().n, 0);
    // sess-a was just written, so it looks running until its last hook event says the turn ended.
    assert.equal(db.prepare("SELECT status FROM runs WHERE id = 'cs:sess-a'").get().status, 'running');
    const ev = db.prepare("INSERT INTO events (ts, account, event, session_id, source_key, data) VALUES (?, 'claude', ?, 'sess-a', ?, '{}')");
    ev.run(new Date().toISOString(), 'Stop', 'k1');
    await collectTranscripts(db, sources);
    assert.equal(db.prepare("SELECT status FROM runs WHERE id = 'cs:sess-a'").get().status, 'done');
    // A new prompt after the Stop makes the last event a non-end again.
    ev.run(new Date(Date.now() + 1000).toISOString(), 'UserPromptSubmit', 'k2');
    db.prepare("UPDATE runs SET status = 'running' WHERE id = 'cs:sess-a'").run();
    await collectTranscripts(db, sources);
    assert.equal(db.prepare("SELECT status FROM runs WHERE id = 'cs:sess-a'").get().status, 'running');
    // A subagent of a finished parent that never sent SubagentStop.
    const old = new Date(Date.now() - 3600000).toISOString();
    db.prepare("INSERT INTO runs (id, source, method, status, session_id, agent_id, parent_id, started_at) VALUES ('sa:x:1', 'collector', 'subagent', 'running', 'x', '1', 'cs:x', ?)").run(old);
    db.prepare("INSERT INTO runs (id, source, method, status, session_id, agent_id, parent_id, started_at) VALUES ('sa:sess-a:2', 'collector', 'subagent', 'running', 'sess-a', '2', 'cs:sess-a', ?)").run(old);
    await collectTranscripts(db, sources);
    assert.equal(db.prepare("SELECT status FROM runs WHERE id = 'sa:x:1'").get().status, 'stopped');
    assert.equal(db.prepare("SELECT status FROM runs WHERE id = 'sa:sess-a:2'").get().status, 'running', 'parent still running');
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('pruneRuns drops old finished conversations whole and keeps everything else', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-prune-'));
  const db = await openDb(':memory:');
  try {
    const ago = (d) => new Date(Date.now() - d * 86400000).toISOString();
    const add = db.prepare("INSERT INTO runs (id, source, status, parent_id, branch, created_at, ended_at) VALUES (?, 'hub', ?, ?, ?, ?, ?)");
    add.run('old', 'done', null, null, ago(200), ago(200));
    add.run('old-reply', 'failed', 'old', null, ago(190), ago(190));
    add.run('thread', 'done', null, null, ago(200), ago(200));
    add.run('thread-reply', 'done', 'thread', null, ago(5), ago(5));
    add.run('waiting', 'awaiting_approval', null, null, ago(200), null);
    add.run('undated', 'done', null, null, null, null);
    add.run('with-tree', 'done', null, 'agent-os/run-with-tree', ago(200), ago(200));
    add.run('tree-gone', 'done', null, 'agent-os/run-tree-gone', ago(200), ago(200));
    add.run('loop-a', 'done', 'loop-b', null, ago(200), ago(200));
    add.run('loop-b', 'done', 'loop-a', null, ago(200), ago(200));
    mkdirSync(path.join(home, 'worktrees', 'with-tree'), { recursive: true });
    for (const id of ['old', 'thread']) {
      db.prepare("INSERT INTO approvals (run_id, risk, status, created_at) VALUES (?, 'x', 'approved', 't')").run(id);
      db.prepare("INSERT INTO run_embeddings (run_id, model, dim, vec, ts) VALUES (?, 'm', 1, x'00', 't')").run(id);
    }
    const dec = db.prepare("INSERT INTO route_decisions (ts, run_id, input, target) VALUES (?, ?, '{}', 'claude')");
    dec.run(ago(200), 'old');
    dec.run(ago(200), 'thread');
    dec.run(ago(200), null);
    dec.run(ago(1), null);
    assert.equal(pruneRuns(db, { home }), 5);
    const ids = db.prepare('SELECT id FROM runs ORDER BY id').all().map((r) => r.id);
    assert.deepEqual(ids, ['thread', 'thread-reply', 'undated', 'waiting', 'with-tree']);
    assert.deepEqual(db.prepare('SELECT run_id FROM approvals').all().map((r) => r.run_id), ['thread']);
    assert.deepEqual(db.prepare('SELECT run_id FROM run_embeddings').all().map((r) => r.run_id), ['thread']);
    assert.deepEqual(db.prepare('SELECT run_id FROM route_decisions ORDER BY id').all().map((r) => r.run_id), ['thread', null]);
    assert.equal(pruneRuns(db, { home }), 0);
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});
