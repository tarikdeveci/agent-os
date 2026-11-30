import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../hub/db.mjs';
import { ingestSpool, subagentRunId } from '../hub/ingest.mjs';

function setup() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-ingest-'));
  const spool = path.join(home, 'spool');
  mkdirSync(spool, { recursive: true });
  return { home, spool, file: path.join(spool, 'events-2026-11-28.jsonl') };
}

const line = (o) => JSON.stringify(o) + '\n';
const base = { account: 'claude', session_id: 's1', cwd: 'C:\\work\\agent-os' };

test('subagent start and stop become one done run; second pass adds nothing', async () => {
  const { home, spool, file } = setup();
  const db = await openDb(':memory:');
  try {
    writeFileSync(file,
      line({ ...base, ts: '2026-11-28T10:00:00.000Z', event: 'PolicyDecision', subagent_type: 'Explore', model: 'sonnet', running: 0, decision: 'allow', reason: 'ok' }) +
      line({ ...base, ts: '2026-11-28T10:00:01.000Z', event: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore', agent_transcript_path: 'C:\\t\\a1.jsonl' }) +
      line({ ...base, ts: '2026-11-28T10:01:00.000Z', event: 'SubagentStop', agent_id: 'a1', agent_type: 'Explore', last_assistant_message: 'x'.repeat(900) }));
    const first = ingestSpool(db, spool);
    assert.equal(first.inserted, 3);
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(subagentRunId('s1', 'a1'));
    assert.equal(run.status, 'done');
    assert.equal(run.project, 'agent-os');
    assert.equal(run.model, 'sonnet');
    assert.equal(run.started_at, '2026-11-28T10:00:01.000Z');
    assert.equal(run.ended_at, '2026-11-28T10:01:00.000Z');
    assert.equal(run.summary.length, 500);
    assert.equal(run.parent_id, 'cs:s1');
    const pol = db.prepare("SELECT run_id FROM events WHERE event = 'PolicyDecision'").get();
    assert.equal(pol.run_id, run.id);
    assert.equal(ingestSpool(db, spool).inserted, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 3);
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('bad lines are counted and skipped; ingestion continues', async () => {
  const { home, spool, file } = setup();
  const db = await openDb(':memory:');
  try {
    writeFileSync(file, '{not json\n' + line({ foo: 1 }) + line({ ...base, ts: '2026-11-28T11:00:00Z', event: 'Stop' }));
    const s = ingestSpool(db, spool);
    assert.equal(s.bad, 2);
    assert.equal(s.inserted, 1);
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('a partial last line waits for the next pass', async () => {
  const { home, spool, file } = setup();
  const db = await openDb(':memory:');
  try {
    const full = line({ ...base, ts: '2026-11-28T12:00:00Z', event: 'Stop' });
    writeFileSync(file, full + full.slice(0, 20));
    assert.equal(ingestSpool(db, spool).inserted, 1);
    appendFileSync(file, full.slice(20));
    assert.equal(ingestSpool(db, spool).inserted, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 2);
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('a stop without a seen start still records a done run', async () => {
  const { home, spool, file } = setup();
  const db = await openDb(':memory:');
  try {
    writeFileSync(file, line({ ...base, ts: '2026-11-28T13:00:00Z', event: 'SubagentStop', agent_id: 'a9', agent_type: 'implementer' }));
    ingestSpool(db, spool);
    const run = db.prepare('SELECT status, started_at FROM runs WHERE id = ?').get(subagentRunId('s1', 'a9'));
    assert.equal(run.status, 'done');
    assert.equal(run.started_at, null);
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('a deny decision is not linked to the next start', async () => {
  const { home, spool, file } = setup();
  const db = await openDb(':memory:');
  try {
    writeFileSync(file,
      line({ ...base, ts: '2026-11-28T14:00:00.000Z', event: 'PolicyDecision', subagent_type: 'Explore', decision: 'deny', reason: 'limit' }) +
      line({ ...base, ts: '2026-11-28T14:00:01.000Z', event: 'SubagentStart', agent_id: 'a2', agent_type: 'Explore' }));
    ingestSpool(db, spool);
    assert.equal(db.prepare("SELECT run_id FROM events WHERE event = 'PolicyDecision'").get().run_id, null);
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

test('missing spool dir returns zero counts', async () => {
  const db = await openDb(':memory:');
  assert.deepEqual(ingestSpool(db, path.join(os.tmpdir(), 'agent-os-no-such-dir')), { files: 0, lines: 0, inserted: 0, bad: 0 });
  db.close();
});
