import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../hub/db.mjs';
import { createWorkers, workerEnv, workerCommand, newRunId, quotaFromRateLimit, claudeBin, codexBin, killTree } from '../hub/workers.mjs';
import { readFileSync } from 'node:fs';
import { isInside } from '../hub/worktree.mjs';

// Fake worker: echoes its env, then succeeds, fails or hangs depending on the prompt.
const FAKE = `let s = '';
process.stdin.on('data', (c) => { s += c; }).on('end', () => {
  console.log(JSON.stringify({ type: 'system', session_id: 'fake-' + process.pid }));
  console.log(JSON.stringify({ type: 'env', base: process.env.ANTHROPIC_BASE_URL ?? null, code: process.env.CLAUDE_CODE_SESSION_ID ?? null,
    cfg: process.env.CLAUDE_CONFIG_DIR ?? null, run: process.env.AGENT_OS_RUN_ID, cwd: process.cwd() }));
  console.log('duz metin satiri');
  if (s.includes('LIMIT')) console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: 1796047200,
    unifiedWindows: { five_hour: { utilization: 0.29, resetsAt: 1795899600, status: 'allowed' }, seven_day: { utilization: 1, resetsAt: 1796047200, status: 'rejected' } } } }));
  if (s.includes('FAIL')) { process.stderr.write('boom'); process.exit(3); }
  if (s.includes('SLEEP')) { setInterval(() => {}, 1000); return; }
  console.log(JSON.stringify({ type: 'result', result: 'tamam: ' + s.trim() }));
});
`;

const quota = () => [
  { account: 'claude', five_hour: 10, seven_day: 10, resets_at: null, age_min: 1 },
  { account: 'claude2', five_hour: 50, seven_day: 10, resets_at: null, age_min: 1 },
  { account: 'codex', five_hour: 10, seven_day: 10, resets_at: null, age_min: 1 },
];

async function setup(opts = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-workers-'));
  const fake = path.join(home, 'fake-worker.mjs');
  writeFileSync(fake, FAKE);
  const db = await openDb(':memory:');
  const env = { ...process.env, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', CLAUDE_CODE_SESSION_ID: 'parent', CLAUDE_CONFIG_DIR: 'x' };
  const w = createWorkers({ db, home, readQuota: quota, env, userHome: home, root: os.tmpdir(),
    commandFor: () => ({ cmd: process.execPath, args: [fake] }), ...opts });
  const run = (id) => db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
  const events = (id) => db.prepare('SELECT event, data FROM events WHERE run_id = ? ORDER BY id').all(id);
  const until = async (fn, ms = 10000) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 25)); }
  };
  const done = () => { w.shutdown(); db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); };
  return { home, db, w, run, events, until, done };
}

const research = (prompt, extra = {}) => ({ prompt, cwd: os.tmpdir(), task: { kind: 'research', ...extra } });

test('workerEnv strips the parent Claude session and gateway, sets claude2 config', () => {
  const env = workerEnv({ PATH: 'p', ANTHROPIC_BASE_URL: 'u', anthropic_api_key: 'k', CLAUDE_CODE_X: '1', CLAUDECODE: '1', CLAUDE_CONFIG_DIR: 'c' }, 'claude2', 'r1', 'H');
  assert.deepEqual(env, { PATH: 'p', CLAUDE_CONFIG_DIR: path.join('H', '.claude-hesap2'), AGENT_OS_RUN_ID: 'r1' });
  assert.equal(workerEnv({ CLAUDE_CONFIG_DIR: 'c' }, 'claude', 'r', 'H').CLAUDE_CONFIG_DIR, undefined);
});

test('workerCommand builds claude -p and codex exec with stdin prompts', () => {
  const env = { AGENT_OS_CLAUDE_BIN: 'C', AGENT_OS_CODEX_BIN: 'X' };
  const c = workerCommand({ target: 'claude2', model: 'sonnet', sandbox: 'read-only', workdir: 'W' }, { env });
  assert.equal(c.cmd, 'C');
  assert.deepEqual(c.args, ['-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--model', 'sonnet', '--disallowedTools', 'Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell']);
  const w = workerCommand({ target: 'claude', model: null, sandbox: 'workspace-write', workdir: 'W' }, { env });
  // a worker that may write runs every command without asking: there is nobody to ask in -p mode
  assert.deepEqual(w.args.slice(-2), ['--permission-mode', 'bypassPermissions']);
  assert.ok(!w.args.includes('--disallowedTools'));
  const x = workerCommand({ target: 'codex', model: null, sandbox: 'workspace-write', workdir: 'W' }, { env });
  assert.deepEqual([x.cmd, x.args], ['X', ['exec', '--json', '-s', 'danger-full-access', '--skip-git-repo-check', '-C', 'W', '-']]);
  assert.match(newRunId(), /^hub-\d{14}-[0-9a-f]{6}$/);
});

test('dispatch runs a worker, streams its lines into events and keeps the summary', async () => {
  const t = await setup();
  try {
    const r = t.w.dispatch(research('Bir sey arastir'));
    assert.equal(r.decision.target, 'claude');
    await t.until(() => t.run(r.run_id).status === 'done');
    const row = t.run(r.run_id);
    assert.equal(row.summary, 'tamam: Bir sey arastir');
    assert.equal(row.session_id.startsWith('fake-'), true);
    assert.equal(row.exit_code, 0);
    const ev = t.events(r.run_id);
    assert.deepEqual(ev.map((e) => e.event), ['worker:system', 'worker:env', 'worker:text', 'worker:result']);
    const env = JSON.parse(ev[1].data);
    assert.deepEqual([env.base, env.code, env.cfg, env.run], [null, null, null, r.run_id]);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM route_decisions WHERE run_id = ?').get(r.run_id).n, 1);
  } finally { t.done(); }
});

test('bad input is refused and interactive work starts nothing', async () => {
  const t = await setup();
  try {
    assert.throws(() => t.w.dispatch({ prompt: '', cwd: os.tmpdir() }), /prompt/);
    assert.throws(() => t.w.dispatch({ prompt: 'x', cwd: 'relative' }), /absolute/);
    assert.throws(() => t.w.dispatch({ prompt: 'x', cwd: path.join(t.home, 'nope') }), /exist/);
    assert.throws(() => t.w.dispatch({ prompt: 'x', cwd: os.tmpdir(), task: { kind: 'magic' } }), /kind/);
    const r = t.w.dispatch({ prompt: 'mimariyi tasarla', cwd: os.tmpdir(), task: { kind: 'architecture' } });
    assert.deepEqual([r.run_id, r.status], [null, 'interactive']);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 0);
  } finally { t.done(); }
});

test('risky work waits for approval; approve starts it, reject stops it', async () => {
  const t = await setup();
  try {
    const a = t.w.dispatch(research('eski dosyalari temizle', { destructive: true }));
    assert.equal(a.status, 'awaiting_approval');
    assert.equal(t.w.active(), 0);
    assert.equal(t.db.prepare('SELECT risk FROM approvals WHERE run_id = ?').get(a.run_id).risk, 'destructive');
    assert.equal(t.w.approve(a.run_id, 'sadece taslak hazirla').ok, true);
    assert.match(t.run(a.run_id).prompt, /^eski dosyalari temizle\n\nOnaylayanın notu \(uy\): sadece taslak hazirla$/);
    await t.until(() => t.run(a.run_id).status === 'done');
    const b = t.w.dispatch(research('sonra git push yap'));
    assert.equal(b.status, 'awaiting_approval');
    assert.equal(t.w.reject(b.run_id).status, 'stopped');
    assert.equal(t.db.prepare('SELECT status FROM approvals WHERE run_id = ?').get(b.run_id).status, 'rejected');
    assert.equal(t.w.approve(b.run_id).ok, false);
  } finally { t.done(); }
});

test('at most 2 Claude workers run; the third waits and starts after a stop', async () => {
  const t = await setup();
  try {
    const ids = [1, 2, 3].map((i) => t.w.dispatch(research(`SLEEP ${i}`)).run_id);
    assert.deepEqual(ids.map((id) => t.run(id).status), ['running', 'running', 'queued']);
    assert.equal(t.w.stop(ids[0]).status, 'stopping');
    await t.until(() => t.run(ids[0]).status === 'stopped');
    await t.until(() => t.run(ids[2]).status === 'running');
    assert.equal(t.w.stop(ids[0]).ok, false);
    const q = t.w.dispatch(research('SLEEP 4'));
    assert.equal(q.status, 'queued');
    assert.equal(t.w.stop(q.run_id).status, 'stopped');
  } finally { t.done(); }
});

test('a failing worker is failed with its stderr; a missing binary fails cleanly', async () => {
  const t = await setup();
  try {
    const r = t.w.dispatch(research('FAIL lutfen'));
    await t.until(() => t.run(r.run_id).status === 'failed');
    assert.deepEqual([t.run(r.run_id).exit_code, t.run(r.run_id).summary], [3, 'boom']);
  } finally { t.done(); }
  const m = await setup({ commandFor: () => ({ cmd: path.join(os.tmpdir(), 'yok-boyle-bir-sey.exe'), args: [] }) });
  try {
    const r = m.w.dispatch(research('x'));
    await m.until(() => m.run(r.run_id).status === 'failed');
    assert.match(m.run(r.run_id).summary, /ENOENT/);
  } finally { m.done(); }
});

test('writing work runs in a fresh worktree on its own branch', async () => {
  const t = await setup();
  const repo = mkdtempSync(path.join(os.tmpdir(), 'agent-os-repo-'));
  try {
    const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
    g('init', '-q');
    g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const r = t.w.dispatch({ prompt: 'kodu duzelt', cwd: repo, task: { kind: 'code_scoped', writes: 'cwd', files_estimate: 2 } });
    assert.equal(r.decision.target, 'codex');
    await t.until(() => t.run(r.run_id).status === 'done');
    const row = t.run(r.run_id);
    assert.equal(row.branch, `agent-os/run-${r.run_id}`);
    const wt = path.join(t.home, 'worktrees', r.run_id);
    assert.ok(existsSync(wt));
    const env = JSON.parse(t.events(r.run_id)[1].data);
    assert.equal(path.resolve(env.cwd).toLowerCase(), path.resolve(wt).toLowerCase());
    const plain = await t.w.dispatch({ prompt: 'yaz', cwd: t.home, task: { kind: 'code_scoped', writes: 'cwd' } });
    await t.until(() => t.run(plain.run_id).status === 'failed');
    assert.match(t.run(plain.run_id).summary, /git deposu/);
    execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt], { stdio: 'ignore' });
  } finally { t.done(); rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

test('recover marks runs of a dead hub as failed and starts queued ones', async () => {
  const t = await setup();
  try {
    t.db.prepare(`INSERT INTO runs (id, source, target, account, status, cwd, prompt, sandbox, created_at)
      VALUES ('old', 'hub', 'claude', 'claude', 'running', ?, 'x', 'read-only', '2026-11-28T10:00:00Z'),
             ('wait', 'hub', 'claude', 'claude', 'queued', ?, 'bekleyen', 'read-only', '2026-11-28T10:00:01Z')`).run(os.tmpdir(), os.tmpdir());
    assert.equal(t.w.recover(), 1);
    assert.equal(t.run('old').status, 'failed');
    await t.until(() => t.run('wait').status === 'done');
  } finally { t.done(); }
});

test('recover kills a worker a crashed hub left alive, but only a claude/codex pid', async () => {
  const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  const t = await setup({ isWorker: (pid) => pid === orphan.pid });
  try {
    const ins = t.db.prepare(`INSERT INTO runs (id, source, target, status, cwd, prompt, sandbox, pid) VALUES (?, 'hub', 'claude', 'running', ?, 'x', 'read-only', ?)`);
    ins.run('left', os.tmpdir(), orphan.pid);
    ins.run('other', os.tmpdir(), process.pid);
    const gone = new Promise((r) => orphan.once('exit', r));
    assert.equal(t.w.recover(), 2);
    await gone;
    assert.match(t.run('left').summary, /kalan surec durduruldu/);
    assert.match(t.run('other').summary, /takip edilemedi/, 'a pid that is not a worker is left alone');
  } finally { t.done(); try { orphan.kill(); } catch { /* gone */ } }
});

test('quotaFromRateLimit reads both windows; rejected means 100%', () => {
  const q = quotaFromRateLimit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day', resetsAt: 9,
    unifiedWindows: { five_hour: { utilization: 0.29, resetsAt: 5, status: 'allowed' }, seven_day: { utilization: 0.8, resetsAt: 9, status: 'rejected' } } } }, 42);
  assert.deepEqual(q, { five_hour: { used_percentage: 29, resets_at: 5 }, seven_day: { used_percentage: 100, resets_at: 9 }, ts: 42 });
  const old = quotaFromRateLimit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 7 } }, 1);
  assert.deepEqual(old, { five_hour: { used_percentage: 100, resets_at: 7 }, seven_day: null, ts: 1 });
  assert.equal(quotaFromRateLimit({ type: 'result' }), null);
  assert.equal(quotaFromRateLimit({ type: 'rate_limit_event', rate_limit_info: {} }), null);
});

test('a worker rate_limit_event writes its account quota file for the router', async () => {
  const s = await setup();
  try {
    const r = s.w.dispatch(research('LIMIT dene'));
    await s.until(() => ['done', 'failed'].includes(s.run(r.run_id).status));
    const account = s.run(r.run_id).target;
    const q = JSON.parse(readFileSync(path.join(s.home, 'quota', `${account}.json`), 'utf8'));
    assert.equal(q.seven_day.used_percentage, 100);
    assert.equal(q.five_hour.used_percentage, 29);
  } finally { s.done(); }
});

test('workerEnv drops secret-looking variables', () => {
  const env = workerEnv({ PATH: 'p', GITHUB_TOKEN: 'g', AWS_SECRET_ACCESS_KEY: 'a', NPM_TOKEN: 'n', OPENAI_API_KEY: 'o', GIT_AUTHOR_NAME: 'x' }, 'claude', 'r', 'H');
  assert.deepEqual(Object.keys(env).sort(), ['AGENT_OS_RUN_ID', 'GIT_AUTHOR_NAME', 'PATH']);
});

test('a worker past its time limit is killed and fails with a reason', async () => {
  const s = await setup({ timeoutMs: 1500 });
  try {
    const r = s.w.dispatch(research('SLEEP uzun is'));
    await s.until(() => s.run(r.run_id).status === 'failed', 15000);
    assert.match(s.run(r.run_id).summary, /zaman asimi/);
  } finally { s.done(); }
});

test('worker quota keeps the window an event did not carry', async () => {
  const { writeWorkerQuota } = await import('../hub/workers.mjs');
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-wq-'));
  try {
    writeWorkerQuota(home, 'claude', { five_hour: { used_percentage: 10, resets_at: 1 }, seven_day: { used_percentage: 50, resets_at: 2 }, ts: 1 });
    writeWorkerQuota(home, 'claude', { five_hour: { used_percentage: 100, resets_at: 3 }, seven_day: null, ts: 2 });
    const q = JSON.parse(readFileSync(path.join(home, 'quota', 'claude.json'), 'utf8'));
    assert.deepEqual([q.five_hour.used_percentage, q.seven_day.used_percentage, q.ts], [100, 50, 2]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a missing worker binary is found on PATH as a real exe, else the error names the setting', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-os-bin-'));
  try {
    if (process.platform !== 'win32') {
      assert.deepEqual([claudeBin({}, dir), codexBin({})], ['claude', 'codex']);
      return;
    }
    const bin = path.join(dir, 'b in');
    mkdirSync(bin);
    writeFileSync(path.join(dir, 'claude.cmd'), '');
    writeFileSync(path.join(bin, 'codex.exe'), '');
    const env = { LOCALAPPDATA: dir, Path: `.;${dir};"${bin}"` };
    assert.equal(codexBin(env), path.join(bin, 'codex.exe'));
    assert.throws(() => claudeBin(env, dir), /claude\.exe bulunamadi.*AGENT_OS_CLAUDE_BIN/);
    assert.throws(() => codexBin({ LOCALAPPDATA: dir }), /AGENT_OS_CODEX_BIN/);
    assert.equal(claudeBin({ AGENT_OS_CLAUDE_BIN: 'C' }, dir), 'C');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('killTree reports success for a killed process and for one that is already gone', async () => {
  const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const gone = new Promise((resolve) => p.once('exit', resolve));
  assert.equal(killTree(p.pid), true);
  await gone;
  assert.equal(killTree(p.pid), true);
});

test('stop says so when the process cannot be killed, and works on a later try', async () => {
  let works = false;
  const t = await setup({ kill: (pid) => works && killTree(pid) });
  try {
    const id = t.w.dispatch(research('SLEEP')).run_id;
    await t.until(() => t.run(id).status === 'running');
    const r = t.w.stop(id);
    assert.equal(r.ok, false);
    assert.match(r.error, /durdurulamadi/);
    assert.equal(t.run(id).status, 'running');
    works = true;
    assert.equal(t.w.stop(id).status, 'stopping');
    await t.until(() => t.run(id).status === 'stopped');
  } finally { works = true; t.done(); }
});

test('recover reports a leftover worker it could not kill', async () => {
  const t = await setup({ isWorker: () => true, kill: () => false });
  try {
    t.db.prepare("INSERT INTO runs (id, source, status, pid) VALUES ('left', 'hub', 'running', 4242)").run();
    assert.equal(t.w.recover(), 1);
    assert.match(t.run('left').summary, /durdurulamadi \(pid 4242\)/);
  } finally { t.done(); }
});

test('a folder outside the projects root needs one approval, then it is known', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agent-os-root-'));
  const t = await setup({ root });
  try {
    const ask = (extra = {}) => ({ prompt: 'Bir sey arastir', cwd: t.home, task: { kind: 'research' }, ...extra });
    const first = t.w.dispatch(ask());
    assert.equal(first.status, 'awaiting_approval');
    assert.match(t.db.prepare('SELECT risk FROM approvals WHERE run_id = ?').get(first.run_id).risk, /outside_root/);
    // A pending or rejected request does not make the folder known, and a body cannot pose as a reply.
    assert.equal(t.w.dispatch(ask({ _parent: t.run(first.run_id) })).status, 'awaiting_approval');
    t.w.reject(first.run_id);
    const second = t.w.dispatch(ask());
    assert.equal(second.status, 'awaiting_approval');
    t.w.approve(second.run_id);
    await t.until(() => t.run(second.run_id).status === 'done');
    const third = t.w.dispatch(ask());
    assert.notEqual(third.status, 'awaiting_approval');
    await t.until(() => t.run(third.run_id).status === 'done');
    // Only that exact folder is known, not the ones below it.
    const below = path.join(t.home, 'alt');
    mkdirSync(below);
    assert.equal(t.w.dispatch(ask({ cwd: below })).status, 'awaiting_approval');
    const inside = t.w.dispatch(ask({ cwd: root }));
    assert.notEqual(inside.status, 'awaiting_approval');
    await t.until(() => t.run(inside.run_id).status === 'done');
  } finally { t.done(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

test('isInside follows links and is not fooled by similar names', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agent-os-inside-'));
  try {
    const root = path.join(base, 'root');
    const other = path.join(base, 'root-2');
    for (const d of [path.join(root, '..x'), other]) mkdirSync(d, { recursive: true });
    symlinkSync(other, path.join(root, 'link'), 'junction');
    assert.equal(isInside(root, root), true);
    assert.equal(isInside(path.join(root, '..x'), root), true);
    assert.equal(isInside(other, root), false);
    assert.equal(isInside(base, root), false);
    assert.equal(isInside(path.join(root, 'link'), root), false);
    if (process.platform === 'win32') assert.equal(isInside(root.toUpperCase(), root), true);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
