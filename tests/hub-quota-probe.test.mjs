import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createQuotaProbe, probeCommand } from '../hub/quota-probe.mjs';

const FAKE = `let s = '';
process.stdin.on('data', (c) => { s += c; }).on('end', () => {
  const rejected = process.env.CLAUDE_CONFIG_DIR ? 'allowed' : 'rejected';
  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: rejected, rateLimitType: 'seven_day',
    unifiedWindows: { five_hour: { utilization: 0.27, resetsAt: 100, status: 'allowed' }, seven_day: { utilization: 0.5, resetsAt: 200, status: rejected } } } }));
  console.log(JSON.stringify({ type: 'result', result: s.trim() }));
});
`;

function setup(opts = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-probe-'));
  const fake = path.join(home, 'fake.mjs');
  writeFileSync(fake, FAKE);
  const calls = [];
  const commandFor = (run) => { calls.push(run); return { cmd: process.execPath, args: [fake] }; };
  const probe = createQuotaProbe({ home, userHome: home, env: { PATH: process.env.PATH }, commandFor, ...opts });
  const read = (a) => JSON.parse(readFileSync(path.join(home, 'quota', `${a}.json`), 'utf8'));
  return { home, probe, calls, read, done: () => rmSync(home, { recursive: true, force: true }) };
}

test('probeCommand is a haiku call with hooks turned off', () => {
  const c = probeCommand('claude2', 'W', { env: { AGENT_OS_CLAUDE_BIN: 'C' } });
  assert.equal(c.cmd, 'C');
  assert.deepEqual(c.args.slice(c.args.indexOf('--model'), c.args.indexOf('--model') + 2), ['--model', 'haiku']);
  assert.ok(c.args.includes('Bash'), 'no tools');
  assert.deepEqual(c.args.slice(-3), ['--no-session-persistence', '--settings', '{"disableAllHooks":true}']);
});

test('a forced refresh probes both accounts and writes their quota files', async () => {
  const s = setup({ readQuota: () => [] });
  try {
    const r = await s.probe.refresh({ force: true });
    assert.deepEqual(r, { probed: ['claude', 'claude2'], updated: ['claude', 'claude2'] });
    assert.deepEqual(s.read('claude').seven_day, { used_percentage: 100, resets_at: 200 }); // rejected
    assert.deepEqual(s.read('claude2').seven_day, { used_percentage: 50, resets_at: 200 });
    assert.equal(s.read('claude2').five_hour.used_percentage, 27);
  } finally { s.done(); }
});

test('an unforced refresh skips fresh accounts and waits minGap between tries', async () => {
  let t = 1_000_000;
  const s = setup({ readQuota: () => [{ account: 'claude', age_min: 5 }, { account: 'claude2', age_min: 90 }], now: () => t });
  try {
    assert.deepEqual((await s.probe.refresh()).probed, ['claude2']);
    assert.deepEqual((await s.probe.refresh()).probed, [], 'too soon');
    t += 10 * 60000;
    assert.deepEqual((await s.probe.refresh()).probed, ['claude2']);
    assert.equal(existsSync(path.join(s.home, 'quota', 'claude.json')), false);
  } finally { s.done(); }
});

test('a probe that cannot start reports no update', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-probe-'));
  const probe = createQuotaProbe({ home, readQuota: () => [], commandFor: () => ({ cmd: path.join(home, 'yok.exe'), args: [] }) });
  try {
    assert.deepEqual(await probe.refresh({ force: true }), { probed: ['claude', 'claude2'], updated: [] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
