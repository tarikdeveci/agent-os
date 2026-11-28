-- agent-os hub schema, version 1. Applied by hub/db.mjs.
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id          TEXT PRIMARY KEY,
  source      TEXT NOT NULL CHECK (source IN ('hub', 'collector')),
  account     TEXT,
  target      TEXT,
  model       TEXT,
  method      TEXT,
  status      TEXT NOT NULL CHECK (status IN ('queued', 'awaiting_approval', 'running', 'done', 'failed', 'stopped')),
  reason      TEXT,
  project     TEXT,
  parent_id   TEXT,
  session_id  TEXT,
  agent_id    TEXT,
  agent_type  TEXT,
  transcript  TEXT,
  branch      TEXT,
  task        TEXT,
  summary     TEXT,
  score       INTEGER,
  started_at  TEXT,
  ended_at    TEXT
);
CREATE INDEX IF NOT EXISTS runs_status ON runs (status);
CREATE INDEX IF NOT EXISTS runs_started ON runs (started_at);
CREATE UNIQUE INDEX IF NOT EXISTS runs_agent ON runs (session_id, agent_id) WHERE agent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL,
  account     TEXT,
  event       TEXT NOT NULL,
  session_id  TEXT,
  agent_id    TEXT,
  run_id      TEXT,
  source_key  TEXT UNIQUE,
  data        TEXT
);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
CREATE INDEX IF NOT EXISTS events_run ON events (run_id);
CREATE INDEX IF NOT EXISTS events_session ON events (session_id, ts);

CREATE TABLE IF NOT EXISTS quota_snapshots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL,
  account     TEXT NOT NULL,
  window      TEXT NOT NULL CHECK (window IN ('five_hour', 'seven_day')),
  used_pct    REAL,
  resets_at   TEXT
);
CREATE INDEX IF NOT EXISTS quota_account_ts ON quota_snapshots (account, ts);

CREATE TABLE IF NOT EXISTS approvals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT NOT NULL REFERENCES runs (id),
  risk        TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  note        TEXT,
  created_at  TEXT NOT NULL,
  decided_at  TEXT
);
CREATE INDEX IF NOT EXISTS approvals_status ON approvals (status);

CREATE TABLE IF NOT EXISTS route_decisions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL,
  run_id      TEXT,
  input       TEXT NOT NULL,
  target      TEXT NOT NULL,
  model       TEXT,
  method      TEXT,
  rule_id     TEXT,
  reason      TEXT
);
