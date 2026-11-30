// Fresh Claude quota without reading anyone's login: a tiny haiku call per account. Its
// stream-json output carries a rate_limit_event with the real limits, which is written in the
// statusline's quota file format. Hooks are off so a limit hit cannot start a handoff window.
import os from 'node:os';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { workerCommand, workerEnv, quotaFromRateLimit, writeWorkerQuota } from './workers.mjs';
import { readAllQuota } from '../scripts/quota.mjs';

export const PROBE_ACCOUNTS = ['claude', 'claude2'];
const PROMPT = 'Sadece ok yaz.';

/** Pure: claude -p with haiku, no tools, no hooks, no saved session (so the collector never lists it as a run). */
export function probeCommand(account, workdir, { env = process.env, home = os.homedir(), commandFor = workerCommand } = {}) {
  const { cmd, args } = commandFor({ target: account, model: 'haiku', sandbox: 'read-only', workdir }, { env, home });
  return { cmd, args: [...args, '--no-session-persistence', '--settings', JSON.stringify({ disableAllHooks: true })] };
}

const stop = (child) => {
  if (!child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' });
  else child.kill('SIGTERM');
};

export function createQuotaProbe({ home, env = process.env, userHome = os.homedir(), commandFor = workerCommand, readQuota = readAllQuota,
  staleMin = 30, minGapMs = 10 * 60000, timeoutMs = 90000, now = Date.now } = {}) {
  const lastTry = new Map();
  const inFlight = new Map();

  function probe(account) {
    if (inFlight.has(account)) return inFlight.get(account);
    lastTry.set(account, now());
    const p = new Promise((resolve) => {
      let wrote = false;
      let child;
      try {
        const { cmd, args } = probeCommand(account, home, { env, home: userHome, commandFor });
        child = spawn(cmd, args, { cwd: home, env: workerEnv(env, account, 'quota-probe', userHome), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      } catch { return resolve(false); }
      const timer = setTimeout(() => stop(child), timeoutMs);
      child.on('error', () => { clearTimeout(timer); resolve(wrote); });
      child.on('close', () => { clearTimeout(timer); resolve(wrote); });
      child.stdin.on('error', () => { /* exited early */ });
      child.stdin.end(PROMPT);
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        let obj = null;
        try { obj = JSON.parse(line); } catch { return; }
        const q = quotaFromRateLimit(obj, now());
        if (q) { writeWorkerQuota(home, account, q); wrote = true; }
      });
    }).finally(() => inFlight.delete(account));
    inFlight.set(account, p);
    return p;
  }

  /** force: the user asked (still one probe per account at a time). Otherwise only stale accounts, at most every minGapMs. */
  async function refresh({ force = false } = {}) {
    let rows = [];
    try { rows = readQuota(); } catch { /* treat all as stale */ }
    const by = new Map(rows.map((r) => [r.account, r]));
    const due = PROBE_ACCOUNTS.filter((a) => {
      if (force) return true;
      const age = by.get(a)?.age_min;
      const stale = age === null || age === undefined || age > staleMin;
      return stale && now() - (lastTry.get(a) ?? -Infinity) >= minGapMs;
    });
    const results = await Promise.all(due.map(probe));
    return { probed: due, updated: due.filter((_, i) => results[i]) };
  }

  return { refresh, busy: () => inFlight.size > 0 };
}
