import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { openDb, getMeta } from '../hub/db.mjs';
import { createWorkers, workerCommand } from '../hub/workers.mjs';
import { MAX_HOPS, chooseAccount, clearLimit, handoverPrompt, limitSignal, markLimit, modelFor, strictCodexArgs } from '../hub/failover.mjs';
import { threadOf } from '../hub/thread.mjs';

const NOW = Date.parse('2026-11-30T10:00:00Z');
const SEC = NOW / 1000;

// Fake worker: what it does depends on the account it runs as (modes.json), not on the prompt,
// because the next worker's prompt repeats the earlier ones.
const FAKE = `import { readFileSync } from 'node:fs';
const [, , modes, target] = process.argv;
const out = (o) => console.log(JSON.stringify(o));
const limit = (status, resetsAt) => out({ type: 'rate_limit_event', rate_limit_info: { status, rateLimitType: 'five_hour', resetsAt } });
let s = '';
process.stdin.on('data', (c) => { s += c; }).on('end', () => {
  const mode = JSON.parse(readFileSync(modes, 'utf8'))[target] ?? { do: 'ok' };
  out({ type: 'system', session_id: 'sess-' + target + '-' + process.pid });
  out({ type: 'prompt', text: s, cwd: process.cwd() });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: target + ' calisti' }] } });
  if (mode.do === 'limit' && target === 'codex') { out({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again later." } }); process.exit(1); }
  if (mode.do === 'limit') { limit('rejected', mode.resets); process.exit(1); }
  if (mode.do === 'cleared') { limit('rejected', mode.resets); limit('allowed', mode.resets); process.exit(1); }
  if (mode.do === 'limit-ok') limit('rejected', mode.resets);
  if (mode.do === 'limit-sleep') { limit('rejected', mode.resets); setInterval(() => {}, 1000); return; }
  if (mode.do === 'fail') { out({ type: 'item.completed', item: { type: 'agent_message', text: "You've hit your usage limit" } }); process.exit(1); }
  out({ type: 'result', result: 'tamam ' + target });
});
`;

const rows = (over = {}) => ['claude', 'claude2', 'codex'].map((account) => ({ account, five_hour: 10, seven_day: 10,
  resets_at: SEC + 3600, seven_resets_at: SEC + 86400, age_min: 1, ...over[account] }));

async function setup(modes = {}, opts = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-failover-'));
  const fake = path.join(home, 'fake-worker.mjs');
  const modesFile = path.join(home, 'modes.json');
  const setModes = (m) => writeFileSync(modesFile, JSON.stringify(m));
  writeFileSync(fake, FAKE);
  setModes(modes);
  const db = await openDb(':memory:');
  const clock = { now: NOW };
  const make = () => createWorkers({ db, home, readQuota: () => rows(), userHome: home, root: os.tmpdir(), now: () => clock.now,
    commandFor: (run) => ({ cmd: process.execPath, args: [fake, modesFile, run.target] }), ...opts });
  const t = { home, db, clock, setModes, make, w: make() };
  t.run = (id) => db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
  t.next = (id) => db.prepare('SELECT * FROM runs WHERE parent_id = ?').get(id);
  t.count = () => db.prepare('SELECT COUNT(*) AS n FROM runs').get().n;
  t.seen = (id) => JSON.parse(db.prepare("SELECT data FROM events WHERE run_id = ? AND event = 'worker:prompt'").get(id).data);
  t.until = async (fn, ms = 15000) => {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 25)); }
  };
  t.ended = (id) => t.until(() => ['done', 'failed', 'stopped'].includes(t.run(id).status));
  t.ask = (target, extra = {}) => t.w.dispatch({ prompt: 'ilk istek metni', cwd: os.tmpdir(), target, task: { kind: 'research' }, ...extra }).run_id;
  t.done = () => { t.w.shutdown(); db.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); };
  return t;
}

const FULL = { claude: { do: 'limit', resets: SEC + 7200 }, claude2: { do: 'limit', resets: SEC + 1800 }, codex: { do: 'limit' } };

test('limitSignal reads only the status lines of the worker itself', () => {
  const event = (info) => ({ type: 'rate_limit_event', rate_limit_info: info });
  assert.deepEqual(limitSignal('claude', event({ status: 'rejected', resetsAt: 5, unifiedWindows: {
    five_hour: { status: 'allowed', resetsAt: 99 }, seven_day: { status: 'rejected', resetsAt: 7 } } })), { until: 7 });
  assert.deepEqual(limitSignal('claude2', event({ status: 'rejected' })), { until: null });
  assert.equal(limitSignal('claude', event({ status: 'allowed_warning' })), null);
  assert.equal(limitSignal('claude', event({ status: 'rejected', resetsAt: 5, overageStatus: 'allowed' })), null, 'paid extra usage still works');
  assert.equal(limitSignal('claude', { type: 'assistant', message: "You've hit your usage limit" }), undefined);
  for (const message of ["You've hit your usage limit. Upgrade to Pro", 'Usage limit reached', "You're out of credits", 'You hit your spend cap', 'usage_limit_exceeded']) {
    assert.deepEqual(limitSignal('codex', { type: 'error', message }), { until: null }, message);
    assert.deepEqual(limitSignal('codex', { type: 'turn.failed', error: { message } }), { until: null }, message);
  }
  assert.equal(limitSignal('codex', { type: 'error', message: 'stream disconnected, 429 Too Many Requests' }), undefined);
  assert.equal(limitSignal('codex', { type: 'item.completed', item: { type: 'agent_message', text: 'usage limit reached' } }), undefined);
  assert.equal(limitSignal('codex', null), undefined);
});

test('chooseAccount goes Claude, Claude 2, Codex, keeps near-full accounts for last and reports the first reset', async () => {
  const db = await openDb(':memory:');
  try {
    const pick = (over) => chooseAccount(db, rows(over), NOW);
    assert.deepEqual(pick(), { account: 'claude', until: null });
    markLimit(db, 'claude', SEC + 7200, rows(), NOW);
    assert.deepEqual(pick(), { account: 'claude2', until: null });
    assert.deepEqual(pick({ claude2: { five_hour: 90 } }), { account: 'codex', until: null });
    assert.deepEqual(pick({ claude2: { five_hour: 90 }, codex: { five_hour: 100 } }), { account: 'claude2', until: null });
    assert.deepEqual(pick({ claude2: { seven_day: 100 }, codex: { five_hour: 100 } }), { account: 'codex', until: SEC + 3660 });
    // No quota rows at all: what the hub saw itself still counts.
    assert.equal(chooseAccount(db, [], NOW).account, 'claude2');
    assert.equal(chooseAccount(db, [], NOW + 7200e3 + 60e3).account, 'claude');
    clearLimit(db, 'claude');
    assert.equal(pick().account, 'claude');
  } finally { db.close(); }
});

test('markLimit falls back to the quota reset, then to one hour, and ignores impossible times', async () => {
  const db = await openDb(':memory:');
  try {
    const mark = (until, over) => { markLimit(db, 'codex', until, rows(over), NOW); return Number(getMeta(db, 'limit:codex')); };
    assert.equal(mark(SEC + 100), SEC + 160);
    assert.equal(mark(null, { codex: { seven_day: 100 } }), SEC + 86460);
    for (const bad of [null, SEC - 5, SEC * 1000, NaN]) assert.equal(mark(bad), SEC + 3600, String(bad));
  } finally { db.close(); }
});

test('a limited job goes claude, claude2, codex in one conversation with the same folder and permissions', async () => {
  const t = await setup({ claude: FULL.claude, claude2: FULL.claude2 });
  try {
    const a = t.ask('claude');
    await t.until(() => t.next(a) && t.next(t.next(a).id));
    const b = t.next(a);
    const c = t.next(b.id);
    await t.ended(c.id);
    assert.deepEqual([t.run(a).status, t.run(b.id).status, t.run(c.id).status], ['failed', 'failed', 'done']);
    assert.deepEqual([b.target, b.account, b.model, b.hop, b.strict], ['claude2', 'claude2', t.run(a).model, 1, 1]);
    assert.deepEqual([c.target, c.account, c.model, c.hop, c.strict], ['codex', 'codex', null, 2, 1]);
    for (const r of [b, c]) {
      const first = t.run(a);
      assert.deepEqual([r.sandbox, r.cwd, r.workdir, r.resume_session, r.prompt], [first.sandbox, first.cwd, first.workdir, null, first.prompt]);
    }
    assert.match(t.run(a).summary, new RegExp(`^claude kullanım limiti doldu, iş ${b.id} olarak claude2 ile sürüyor`));
    const { text } = t.seen(c.id);
    assert.equal(text.split('ilk istek metni').length, 2, 'the request is not repeated per account');
    assert.match(text, /\[claude\] claude calisti\n\[claude2\] claude2 calisti/);
    const thread = threadOf(t.db, a);
    assert.deepEqual(thread.map((r) => r.id), [a, b.id, c.id]);
    assert.match(thread[1].reason, /claude2 ile devam/);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM approvals').get().n, 0);
  } finally { t.done(); }
});

test('a Codex limit moves the job to Claude with sonnet', async () => {
  const t = await setup({ codex: FULL.codex });
  try {
    const a = t.ask('codex');
    await t.until(() => t.next(a));
    const b = t.next(a);
    await t.ended(b.id);
    assert.deepEqual([b.target, b.model, t.run(b.id).status, b.strict], ['claude', 'sonnet', 'done', 0]);
    assert.equal(modelFor(t.db, b.id, 'codex'), null);
  } finally { t.done(); }
});

test('a writing job stays in its worktree after the switch', async () => {
  const t = await setup({ claude: FULL.claude });
  const repo = mkdtempSync(path.join(os.tmpdir(), 'agent-os-repo-'));
  try {
    const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
    g('init', '-q');
    g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const a = t.ask('claude', { cwd: repo, task: { kind: 'code_scoped', writes: 'cwd' } });
    await t.until(() => t.next(a));
    const b = t.next(a);
    await t.ended(b.id);
    assert.equal(t.run(b.id).status, 'done');
    assert.equal(b.sandbox, 'workspace-write');
    const wt = path.join(t.home, 'worktrees', a);
    assert.equal(path.resolve(t.seen(b.id).cwd).toLowerCase(), path.resolve(wt).toLowerCase());
    execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt], { stdio: 'ignore' });
  } finally { t.done(); rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

test('with every account full the job waits, survives a hub restart and goes on after the first reset', async () => {
  const t = await setup(FULL);
  try {
    const a = t.ask('claude');
    const last = () => threadOf(t.db, a).at(-1);
    await t.until(() => last().not_before);
    const w = t.run(last().id);
    // claude2 resets in 30 minutes, codex is retried in 60, claude resets in 2 hours.
    assert.deepEqual([w.status, w.target, w.not_before, w.hop], ['queued', 'claude2', SEC + 1860, 3]);
    t.w.shutdown();
    t.w = t.make();
    assert.equal(t.w.recover(), 0);
    assert.equal(t.run(w.id).status, 'queued');
    t.setModes({});
    t.clock.now = NOW + 1800e3;
    t.w.pump();
    assert.equal(t.run(w.id).status, 'queued');
    t.clock.now = NOW + 1860e3;
    t.w.pump();
    await t.ended(w.id);
    const r = t.run(w.id);
    assert.deepEqual([r.status, r.target, r.not_before], ['done', 'claude2', null]);
    assert.match(r.reason, /claude2 ile devam/);
  } finally { t.done(); }
});

test('a job that wakes up while every account is full again keeps waiting', async () => {
  const t = await setup(FULL);
  try {
    const a = t.ask('claude');
    const last = () => threadOf(t.db, a).at(-1);
    await t.until(() => last().not_before);
    const { id } = last();
    const n = t.count();
    markLimit(t.db, 'claude2', SEC + 10000, [], NOW);
    t.clock.now = NOW + 1860e3;
    t.w.pump();
    const r = t.run(id);
    assert.deepEqual([r.status, r.target, r.not_before, r.model, t.count()], ['queued', 'codex', SEC + 3600, null, n]);
  } finally { t.done(); }
});

test('a waiting job can be stopped, and a reply then resumes the last real session', async () => {
  const t = await setup(FULL);
  try {
    const a = t.ask('claude');
    const last = () => threadOf(t.db, a).at(-1);
    await t.until(() => last().not_before);
    const waiting = t.run(last().id);
    assert.throws(() => t.w.reply(a, 'devam'), /reply to that run/, 'a second branch would be hidden');
    assert.throws(() => t.w.reply(waiting.id, 'devam'), /queued/);
    assert.equal(t.w.stop(waiting.id).status, 'stopped');
    t.clock.now = NOW + 86400e3;
    t.w.pump();
    assert.equal(t.run(waiting.id).status, 'stopped');
    t.setModes({});
    const before = t.run(waiting.parent_id);
    const r = t.w.reply(waiting.id, 'sonraki mesaj');
    await t.ended(r.run_id);
    const row = t.run(r.run_id);
    assert.deepEqual([row.status, row.parent_id, row.target, row.resume_session, row.strict, row.hop],
      ['done', waiting.id, before.target, before.session_id, before.strict, 0]);
    assert.equal(t.seen(r.run_id).text, 'sonraki mesaj', 'a resumed session needs no record');
    assert.equal(last().id, r.run_id);
  } finally { t.done(); }
});

test('a limited reply moves with the first request and the new message', async () => {
  const t = await setup();
  try {
    const a = t.ask('claude');
    await t.ended(a);
    t.setModes({ claude: FULL.claude });
    const r = t.w.reply(a, 'ikinci mesaj').run_id;
    await t.until(() => t.next(r));
    const b = t.next(r);
    await t.ended(b.id);
    const { text } = t.seen(b.id);
    assert.match(text, /# İlk istek\nilk istek metni\n\n# Kullanıcının sonraki mesajları\nikinci mesaj\n\n# Önceki/);
    assert.deepEqual(threadOf(t.db, a).map((x) => x.id), [a, r, b.id]);
  } finally { t.done(); }
});

test('no switch for ordinary failures, successes, lifted limits, stops and timeouts', async () => {
  for (const mode of ['fail', 'limit-ok', 'cleared']) {
    for (const target of mode === 'fail' ? ['claude', 'codex'] : ['claude']) {
      const t = await setup({ [target]: { do: mode, resets: SEC + 60 } });
      try {
        const id = t.ask(target);
        await t.ended(id);
        assert.deepEqual([t.run(id).status, t.count()], [mode === 'limit-ok' ? 'done' : 'failed', 1], `${mode} ${target}`);
      } finally { t.done(); }
    }
  }
  const sleep = { claude: { do: 'limit-sleep', resets: SEC + 60 } };
  const s = await setup(sleep);
  try {
    const id = s.ask('claude');
    await s.until(() => s.db.prepare("SELECT 1 FROM events WHERE event = 'worker:rate_limit_event'").get());
    s.w.stop(id);
    await s.ended(id);
    assert.deepEqual([s.run(id).status, s.count()], ['stopped', 1]);
  } finally { s.done(); }
  const o = await setup(sleep, { timeoutMs: 1500 });
  try {
    const id = o.ask('claude');
    await o.ended(id);
    assert.match(o.run(id).summary, /zaman asimi/);
    assert.equal(o.count(), 1);
  } finally { o.done(); }
});

test('a job stops after too many limits in a row, and a missing folder is named', async () => {
  const t = await setup(FULL);
  try {
    const ins = t.db.prepare(`INSERT INTO runs (id, source, target, account, method, status, cwd, workdir, prompt, sandbox, hop, created_at)
      VALUES (?, 'hub', 'claude', 'claude', 'worker', 'queued', ?, ?, 'x', 'read-only', ?, '2026-11-30T09:00:00Z')`);
    ins.run('many', os.tmpdir(), os.tmpdir(), MAX_HOPS);
    ins.run('gone', os.tmpdir(), path.join(t.home, 'silinmis'), 0);
    t.w.pump();
    await t.ended('many');
    assert.match(t.run('many').summary, /üst üste 21 kez limite takıldı/);
    assert.match(t.run('gone').summary, /klasoru artik yok/);
    assert.equal(t.count(), 2);
  } finally { t.done(); }
});

test('handoverPrompt marks old output as a record it cannot close and keeps the newest lines', async () => {
  const db = await openDb(':memory:');
  try {
    db.prepare("INSERT INTO runs (id, source, target, status, prompt) VALUES ('a', 'hub', 'claude', 'failed', 'yap')").run();
    const ev = db.prepare("INSERT INTO events (ts, event, run_id, data) VALUES ('t', 'worker:assistant', 'a', ?)");
    for (let i = 0; i < 600; i++) ev.run(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `satir-${i}. ${'x'.repeat(100)}` }] } }));
    const run = { parent_id: 'a', prompt: 'yap' };
    const text = handoverPrompt(db, run);
    const mark = /KAYIT-[0-9a-f]{12}/.exec(text)[0];
    assert.equal(text.split(mark).length, 4);
    assert.ok(text.endsWith(mark));
    assert.notEqual(/KAYIT-[0-9a-f]{12}/.exec(handoverPrompt(db, run))[0], mark);
    assert.ok(text.includes('satir-599.') && !text.includes('satir-0.'));
    assert.ok(text.length < 21500);
  } finally { db.close(); }
});

test('a job from Claude runs on Codex without user config, rules, plugins or connectors', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agent-os-codex-'));
  try {
    const base = ['--ignore-user-config', '--ignore-rules', '--disable', 'plugins', '--disable', 'apps'];
    assert.deepEqual(strictCodexArgs(home, {}), base);
    mkdirSync(path.join(home, '.codex'));
    const file = path.join(home, '.codex', 'config.toml');
    writeFileSync(file, 'model = "gpt-x.1"\nmodel_reasoning_effort = "medium"\n\n[mcp_servers.repl]\ncommand = "x"\nmodel = "no"\n\n[windows]\nsandbox = "elevated"\n');
    const kept = [...base, '-c', 'model="gpt-x.1"', '-c', 'model_reasoning_effort="medium"', '-c', 'windows.sandbox="elevated"'];
    assert.deepEqual(strictCodexArgs(home, {}), kept);
    const env = { AGENT_OS_CODEX_BIN: 'X' };
    const cmd = (strict) => workerCommand({ target: 'codex', sandbox: 'read-only', workdir: 'W', strict, resume_session: 's1' }, { env, home }).args;
    assert.deepEqual(cmd(1), ['exec', '--json', '-s', 'read-only', '--skip-git-repo-check', '-C', 'W', ...kept, 'resume', 's1', '-']);
    assert.ok(!cmd(0).includes('--ignore-user-config'));
    writeFileSync(file, '[profiles.x]\nmodel = "no"\n');
    assert.deepEqual(strictCodexArgs(home, {}), base);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
