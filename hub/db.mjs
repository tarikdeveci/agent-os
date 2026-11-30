import fs from 'node:fs';
import path from 'node:path';
import { agentOsHome } from '../scripts/hooks/state.mjs';

export const SCHEMA_VERSION = 5;
const SCHEMA = new URL('./schema.sql', import.meta.url);

// node:sqlite is experimental in Node 22; keep its one-time warning off stderr.
function loadSqlite() {
  const emit = process.emitWarning;
  process.emitWarning = (w, ...rest) => {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    if (type === 'ExperimentalWarning' && String(w?.message ?? w).includes('SQLite')) return;
    return emit.call(process, w, ...rest);
  };
  return import('node:sqlite').finally(() => { process.emitWarning = emit; });
}

export function dbPath(home = agentOsHome()) {
  return path.join(home, 'hub.db');
}

export async function openDb(file = dbPath()) {
  const { DatabaseSync } = await loadSqlite();
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : undefined;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function migrate(db) {
  db.exec(fs.readFileSync(SCHEMA, 'utf8'));
  const current = Number(getMeta(db, 'schema_version') || 0);
  if (current > SCHEMA_VERSION) {
    throw new Error(`hub.db schema ${current} is newer than this code (${SCHEMA_VERSION})`);
  }
  if (current === SCHEMA_VERSION) return;
  db.exec('BEGIN');
  try {
    for (let v = current + 1; v <= SCHEMA_VERSION; v++) {
      for (const sql of STEPS[v] || []) {
        // A column that already exists (partly migrated or downgraded db) is not an error.
        try { db.exec(sql); } catch (err) { if (!/duplicate column name/i.test(err.message)) throw err; }
      }
    }
    setMeta(db, 'schema_version', SCHEMA_VERSION);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
}

// schema.sql stays the v1 baseline; each later version adds ALTER steps here.
const STEPS = {
  2: ['cwd TEXT', 'prompt TEXT', 'sandbox TEXT', 'pid INTEGER', 'exit_code INTEGER', 'created_at TEXT']
    .map((c) => `ALTER TABLE runs ADD COLUMN ${c}`),
  3: [`CREATE TABLE IF NOT EXISTS run_embeddings (run_id TEXT NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL,
    vec BLOB NOT NULL, ts TEXT NOT NULL, PRIMARY KEY (run_id, model))`],
  // A reply resumes the parent's agent session in the parent's working folder.
  4: ['resume_session TEXT', 'workdir TEXT'].map((c) => `ALTER TABLE runs ADD COLUMN ${c}`),
  // Usage limit failover. hop: how many limits in a row this job has hit; not_before: wait until then
  // (unix seconds); strict: the job started on Claude, so Codex gets no MCP servers either.
  5: ['hop INTEGER NOT NULL DEFAULT 0', 'not_before INTEGER', 'strict INTEGER NOT NULL DEFAULT 0']
    .map((c) => `ALTER TABLE runs ADD COLUMN ${c}`),
};
