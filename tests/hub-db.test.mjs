import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, dbPath, getMeta, setMeta, SCHEMA_VERSION } from '../hub/db.mjs';

function tmp() { return mkdtempSync(path.join(os.tmpdir(), 'agent-os-hubdb-')); }

test('openDb creates hub.db with the current schema version', async () => {
  const home = tmp();
  try {
    const db = await openDb(dbPath(home));
    assert.equal(Number(getMeta(db, 'schema_version')), SCHEMA_VERSION);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    for (const t of ['meta', 'runs', 'events', 'quota_snapshots', 'approvals', 'route_decisions']) {
      assert.ok(tables.includes(t), `missing table ${t}`);
    }
    db.close();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('reopening keeps data and does not reset the version', async () => {
  const home = tmp();
  try {
    let db = await openDb(dbPath(home));
    db.prepare("INSERT INTO runs (id, source, status) VALUES ('r1', 'hub', 'queued')").run();
    db.close();
    db = await openDb(dbPath(home));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 1);
    assert.equal(Number(getMeta(db, 'schema_version')), SCHEMA_VERSION);
    db.close();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a v1 database is upgraded to the current version with worker columns and the vector table', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-db-'));
  try {
    const db = await openDb(dbPath(home));
    for (const c of ['cwd', 'prompt', 'sandbox', 'pid', 'exit_code', 'created_at']) db.exec(`ALTER TABLE runs DROP COLUMN ${c}`);
    setMeta(db, 'schema_version', 1);
    db.close();
    const again = await openDb(dbPath(home));
    const cols = again.prepare('PRAGMA table_info(runs)').all().map((r) => r.name);
    assert.ok(['cwd', 'prompt', 'pid', 'created_at'].every((c) => cols.includes(c)));
    assert.equal(Number(getMeta(again, 'schema_version')), SCHEMA_VERSION);
    assert.ok(again.prepare("SELECT name FROM sqlite_master WHERE name = 'run_embeddings'").get());
    again.close();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a v4 database gets the failover columns and keeps its runs', async () => {
  const home = tmp();
  try {
    const db = await openDb(dbPath(home));
    for (const c of ['hop', 'not_before', 'strict']) db.exec(`ALTER TABLE runs DROP COLUMN ${c}`);
    db.prepare("INSERT INTO runs (id, source, status) VALUES ('old', 'hub', 'done')").run();
    setMeta(db, 'schema_version', 4);
    db.close();
    const again = await openDb(dbPath(home));
    const row = again.prepare("SELECT hop, not_before, strict FROM runs WHERE id = 'old'").get();
    assert.deepEqual({ ...row }, { hop: 0, not_before: null, strict: 0 });
    assert.equal(Number(getMeta(again, 'schema_version')), SCHEMA_VERSION);
    again.close();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a newer schema version on disk is refused', async () => {
  const home = tmp();
  try {
    const db = await openDb(dbPath(home));
    setMeta(db, 'schema_version', SCHEMA_VERSION + 1);
    db.close();
    await assert.rejects(openDb(dbPath(home)), /newer than this code/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('status and source constraints reject unknown values', async () => {
  const db = await openDb(':memory:');
  assert.throws(() => db.prepare("INSERT INTO runs (id, source, status) VALUES ('x', 'hub', 'weird')").run());
  assert.throws(() => db.prepare("INSERT INTO runs (id, source, status) VALUES ('y', 'other', 'queued')").run());
  db.close();
});

test('one runs row per (session_id, agent_id)', async () => {
  const db = await openDb(':memory:');
  const ins = db.prepare("INSERT INTO runs (id, source, status, session_id, agent_id) VALUES (?, 'collector', 'running', 's', 'a')");
  ins.run('r1');
  assert.throws(() => ins.run('r2'));
  db.close();
});
