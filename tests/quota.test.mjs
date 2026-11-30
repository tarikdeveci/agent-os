import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatQuota, readClaudeQuota, readCodexQuota } from '../scripts/quota.mjs';

const STATUSLINE = fileURLToPath(new URL('../scripts/hooks/statusline.mjs', import.meta.url));
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'agent-os-quota-'));

function runLine(home, input, env = {}) {
  return spawnSync('node', [STATUSLINE], {
    input, encoding: 'utf8',
    env: { ...process.env, AGENT_OS_HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), ...env },
  });
}

test('statusline records quota and prints percentages', () => {
  const home = tmp();
  try {
    const input = JSON.stringify({
      model: { display_name: 'Opus' },
      rate_limits: { five_hour: { used_percentage: 42, resets_at: 1794925279 }, seven_day: { used_percentage: 7, resets_at: 1795021235 } },
    });
    const r = runLine(home, input);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /\[Opus\] 5h: 42% 7d: 7%/);
    const saved = JSON.parse(readFileSync(path.join(home, 'quota', 'claude.json'), 'utf8'));
    assert.equal(saved.five_hour.used_percentage, 42);
    assert.equal(saved.seven_day.used_percentage, 7);
    assert.ok(saved.ts > 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('statusline keeps a valid window when the other one is null', () => {
  const home = tmp();
  try {
    const input = JSON.stringify({ model: { display_name: 'Opus' }, rate_limits: { five_hour: { used_percentage: 42, resets_at: 1794925279 }, seven_day: null } });
    const r = runLine(home, input);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), "[Opus] 5h: 42%");
    const saved = JSON.parse(readFileSync(path.join(home, 'quota', 'claude.json'), 'utf8'));
    assert.equal(saved.five_hour.used_percentage, 42);
    assert.equal(saved.seven_day, null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('readClaudeQuota reads what the statusline wrote', () => {
  const home = tmp();
  const prev = process.env.AGENT_OS_HOME;
  try {
    process.env.AGENT_OS_HOME = home;
    runLine(home, JSON.stringify({ model: { display_name: 'Opus' }, rate_limits: { five_hour: { used_percentage: 42, resets_at: 1794925279 }, seven_day: { used_percentage: 7 } } }),
      { CLAUDE_CONFIG_DIR: path.join(home, '.claude-hesap2') });
    const row = readClaudeQuota('claude2');
    assert.equal(row.five_hour, 42);
    assert.equal(row.seven_day, 7);
    assert.equal(row.resets_at, 1794925279);
    assert.ok(row.age_min <= 1);
    assert.equal(readClaudeQuota('claude').five_hour, null);
  } finally {
    if (prev === undefined) delete process.env.AGENT_OS_HOME; else process.env.AGENT_OS_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test('statusline without rate_limits prints only the model and writes nothing', () => {
  const home = tmp();
  try {
    const r = runLine(home, JSON.stringify({ model: { display_name: 'Opus' } }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '[Opus]');
    assert.throws(() => readFileSync(path.join(home, 'quota', 'claude.json')));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('statusline survives empty and broken stdin', () => {
  const home = tmp();
  try {
    for (const input of ['', '{not json', 'null']) {
      const r = runLine(home, input);
      assert.equal(r.status, 0);
      assert.ok(r.stdout.trim().length > 0);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

function tokenLine(ts, p, s, reset) {
  return JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: null,
    rate_limits: { primary: { used_percent: p, window_minutes: 300, resets_at: reset }, secondary: { used_percent: s, window_minutes: 10080, resets_at: reset + 1000 } } } });
}

test('readCodexQuota takes the last token_count of a .jsonl.zst rollout', () => {
  const dir = tmp();
  try {
    const day = path.join(dir, '2026', '11', '17');
    mkdirSync(day, { recursive: true });
    const now = Date.now();
    const text = [
      JSON.stringify({ type: 'session_meta' }),
      tokenLine(new Date(now - 600000).toISOString(), 10, 20, 1794925279),
      tokenLine(new Date(now - 120000).toISOString(), 33, 44, 1794925279),
      JSON.stringify({ payload: { type: 'agent_message' } }),
    ].join('\n') + '\n';
    writeFileSync(path.join(day, 'rollout-2026-11-17T12-00-00-abc.jsonl.zst'), zlib.zstdCompressSync(Buffer.from(text)));
    const row = readCodexQuota(dir, now);
    assert.equal(row.account, 'codex');
    assert.equal(row.five_hour, 33);
    assert.equal(row.seven_day, 44);
    assert.equal(row.resets_at, 1794925279);
    assert.equal(row.seven_resets_at, 1794926279);
    assert.equal(row.age_min, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readCodexQuota reads plain .jsonl and skips a newer rollout without token_count', () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, 'rollout-a.jsonl'), tokenLine(new Date().toISOString(), 5, 6, 1794925279) + '\n');
    writeFileSync(path.join(dir, 'rollout-b.jsonl'), JSON.stringify({ type: 'session_meta' }) + '\n');
    // rollout-b is newer by mtime but has no quota event
    const future = new Date(Date.now() + 5000);
    utimesSync(path.join(dir, 'rollout-b.jsonl'), future, future);
    const row = readCodexQuota(dir);
    assert.equal(row.five_hour, 5);
    assert.equal(row.seven_day, 6);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readCodexQuota with an empty or missing sessions dir is unknown', () => {
  const dir = tmp();
  try {
    assert.equal(readCodexQuota(dir).five_hour, null);
    assert.equal(readCodexQuota(path.join(dir, 'nope')).five_hour, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('formatQuota prints bilinmiyor for null and flags old data', () => {
  const out = formatQuota([
    { account: 'claude', five_hour: null, seven_day: null, resets_at: null, age_min: null },
    { account: 'codex', five_hour: 33, seven_day: 44, resets_at: 1, age_min: 120 },
  ]).split('\n');
  assert.equal(out[0], 'claude: 5h bilinmiyor, 7d bilinmiyor');
  assert.equal(out[1], 'codex: 5h 33%, 7d 44% (eski veri)');
});
