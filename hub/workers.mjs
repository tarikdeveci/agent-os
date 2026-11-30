// Background workers started by the hub: route, approval gate, queue, stop.
// Claude workers: claude.exe -p --output-format stream-json (claude2 via CLAUDE_CONFIG_DIR).
// Codex workers: codex exec --json -s <sandbox>. The prompt always goes through stdin.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { route, normalizeTask, recordDecision } from './router.mjs';
import { similarRuns } from './retrieval.mjs';
import { MAX_HOPS, chooseAccount, clearLimit, handoverPrompt, limitSignal, markLimit, modelFor, strictCodexArgs } from './failover.mjs';
import { addWorktree, folderKey, isInside, projectsRoot } from './worktree.mjs';
import { readAllQuota } from '../scripts/quota.mjs';

const MAX_PROMPT = 20000;
const EVENT_CHARS = 20000; // the panel rebuilds the conversation from these lines
const SUMMARY_CHARS = 500;
const STDERR_KEEP = 2000;
export const LIMITS = { claude: 2, codex: 2 };
// A hung worker would hold a pool slot forever.
export const WORKER_TIMEOUT_MS = (Number(process.env.AGENT_OS_WORKER_TIMEOUT_MIN) || 30) * 60000;
// Secrets in the hub's env (GitHub, cloud, npm tokens) are not the worker's business.
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL/i;
const FINAL = ['done', 'failed', 'stopped'];

const poolOf = (target) => (target === 'codex' ? 'codex' : 'claude');
const clip = (s, n) => (typeof s === 'string' ? s.slice(0, n) : s ?? null);
const iso = () => new Date().toISOString();
const bad = (msg) => { throw new TypeError(`dispatch: ${msg}`); };

// A Claude worker reports its account's limits on stdout. Writing them in the
// statusline's format keeps the router from sending the next job to a full account.
export function quotaFromRateLimit(obj, now = Date.now()) {
  const info = obj && obj.type === 'rate_limit_event' ? obj.rate_limit_info : null;
  if (!info || typeof info !== 'object') return null;
  const wins = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? { ...info.unifiedWindows } : {};
  // Older lines carry only the window that triggered the event.
  if (info.rateLimitType && !wins[info.rateLimitType]) wins[info.rateLimitType] = info;
  const out = { five_hour: null, seven_day: null, ts: now };
  for (const k of ['five_hour', 'seven_day']) {
    const v = wins[k];
    if (!v || typeof v !== 'object') continue;
    let pct = Number.isFinite(Number(v.utilization)) ? Math.round(Number(v.utilization) * 100) : null;
    if (v.status === 'rejected') pct = 100;
    if (pct === null) continue;
    out[k] = { used_percentage: pct, resets_at: Number.isFinite(Number(v.resetsAt)) ? Number(v.resetsAt) : null };
  }
  return out.five_hour || out.seven_day ? out : null;
}

export function writeWorkerQuota(home, account, q) {
  if (!home || !['claude', 'claude2'].includes(account) || !q) return;
  try {
    const dir = path.join(home, 'quota');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${account}.json`);
    // An event that carries one window must not wipe the other one.
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first write */ }
    q = { ...q, five_hour: q.five_hour ?? prev.five_hour ?? null, seven_day: q.seven_day ?? prev.seven_day ?? null };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(q));
    fs.renameSync(tmp, file);
  } catch { /* quota is a hint; never fail the run over it */ }
}

export function newRunId(now = Date.now()) {
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `hub-${stamp}-${randomBytes(3).toString('hex')}`;
}

// The hub may inherit a Claude session's env (desktop app, gateway URL, child
// session ids). None of it belongs in a worker: it must use the account's own login.
export function workerEnv(base, target, runId, home = os.homedir()) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (!/^(ANTHROPIC_|CLAUDE_)|^CLAUDECODE$/i.test(k) && !SECRET_ENV.test(k)) env[k] = v;
  }
  if (target === 'claude2') env.CLAUDE_CONFIG_DIR = path.join(home, '.claude-hesap2');
  env.AGENT_OS_RUN_ID = runId;
  return env;
}

// On Windows a bare name can hit an npm .cmd shim, which spawn cannot start without a shell, or an
// exe in the working folder. Only a real .exe from an absolute PATH entry is used.
function exeOnPath(name, env) {
  if (process.platform !== 'win32') return name;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  for (const raw of ((key && env[key]) || '').split(';')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    const file = path.join(dir, `${name}.exe`);
    if (path.isAbsolute(dir) && fs.existsSync(file)) return file;
  }
  throw new Error(`${name}.exe bulunamadi; tam yolunu AGENT_OS_${name.toUpperCase()}_BIN ile ver`);
}

export function claudeBin(env = process.env, home = os.homedir()) {
  if (env.AGENT_OS_CLAUDE_BIN) return env.AGENT_OS_CLAUDE_BIN;
  const p = path.join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return fs.existsSync(p) ? p : exeOnPath('claude', env);
}

// The Store build of the Codex app keeps codex.exe in a hashed folder that changes on update.
export function codexBin(env = process.env) {
  if (env.AGENT_OS_CODEX_BIN) return env.AGENT_OS_CODEX_BIN;
  const base = path.join(env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'bin');
  try {
    const found = fs.readdirSync(base).map((d) => path.join(base, d, 'codex.exe')).filter((p) => fs.existsSync(p))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (found[0]) return found[0];
  } catch { /* no app install */ }
  return exeOnPath('codex', env);
}

export function workerCommand(run, { env = process.env, home = os.homedir() } = {}) {
  if (run.target === 'codex') {
    // A worker that may write gets full access (commands, network, git push), like the Claude one below.
    const sandbox = run.sandbox === 'workspace-write' ? 'danger-full-access' : 'read-only';
    const args = ['exec', '--json', '-s', sandbox, '--skip-git-repo-check', '-C', run.workdir];
    if (run.strict) args.push(...strictCodexArgs(home, env));
    if (run.model) args.push('-m', run.model);
    if (run.resume_session) args.push('resume', run.resume_session);
    return { cmd: codexBin(env), args: [...args, '-'] };
  }
  // No MCP servers: the account's Slack, Drive or agent-os tools would let a worker post,
  // write or approve its own run regardless of the tool limits below.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config'];
  if (run.model) args.push('--model', run.model);
  if (run.resume_session) args.push('--resume', run.resume_session);
  // In -p mode nobody can answer a permission prompt, so acceptEdits refused every test, git or curl
  // command. A worker that may write runs all of them, git push included (the user's choice).
  if (run.sandbox === 'workspace-write') args.push('--permission-mode', 'bypassPermissions');
  // A shell can write files too, so a read-only worker gets none.
  else args.push('--disallowedTools', 'Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell');
  return { cmd: claudeBin(env, home), args };
}

/** Kills a process tree. False only when the process is still there and could not be killed. */
export function killTree(pid) {
  if (!pid) return true;
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' });
    if (r.status === 0) return true;
    try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
  }
  try { process.kill(pid, 'SIGTERM'); return true; } catch (err) { return err.code === 'ESRCH'; }
}

/** True when pid is alive and is a claude or codex executable. */
export function isWorkerPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
    return /^"(claude|codex)(\.exe)?"/im.test(r.stdout || '');
  }
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' });
  return /(^|\/)(claude|codex)$/m.test((r.stdout || '').trim());
}

const sessionOf = (o) => (o && (typeof o.session_id === 'string' ? o.session_id : typeof o.thread_id === 'string' ? o.thread_id : null));

function summaryOf(o) {
  if (!o) return null;
  if (o.type === 'result' && typeof o.result === 'string') return o.result;
  if (o.type === 'item.completed' && o.item?.type === 'agent_message' && typeof o.item.text === 'string') return o.item.text;
  return null;
}

export function createWorkers({ db, home, readQuota = readAllQuota, commandFor = workerCommand, limits = LIMITS, env = process.env, userHome = os.homedir(), isWorker = isWorkerPid, timeoutMs = WORKER_TIMEOUT_MS,
  kill = killTree, root = projectsRoot(env, userHome), now = Date.now }) {
  const procs = new Map();
  const st = {
    insertRun: db.prepare(`INSERT INTO runs (id, source, account, target, model, method, status, reason, project, task, cwd, prompt, sandbox, created_at)
      VALUES (?, 'hub', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    insertApproval: db.prepare("INSERT INTO approvals (run_id, risk, status, created_at) VALUES (?, ?, 'pending', ?)"),
    decide: db.prepare("UPDATE approvals SET status = ?, note = ?, decided_at = ? WHERE run_id = ? AND status = 'pending'"),
    get: db.prepare('SELECT * FROM runs WHERE id = ?'),
    approvedDirs: db.prepare("SELECT DISTINCT r.cwd FROM approvals a JOIN runs r ON r.id = a.run_id WHERE a.status = 'approved' AND a.risk LIKE '%outside_root%' AND r.cwd IS NOT NULL"),
    queued: db.prepare("SELECT * FROM runs WHERE source = 'hub' AND status = 'queued' ORDER BY created_at, id"),
    setStatus: db.prepare('UPDATE runs SET status = ? WHERE id = ?'),
    running: db.prepare("UPDATE runs SET status = 'running', pid = ?, branch = ?, started_at = ? WHERE id = ?"),
    thread: db.prepare('UPDATE runs SET parent_id = ?, resume_session = ?, workdir = ?, strict = ? WHERE id = ?'),
    hop: db.prepare('UPDATE runs SET hop = ?, not_before = ? WHERE id = ?'),
    movedTo: db.prepare('SELECT id FROM runs WHERE parent_id = ? AND hop > 0'),
    wake: db.prepare('UPDATE runs SET account = ?, target = ?, model = ?, reason = ?, not_before = ? WHERE id = ?'),
    workdir: db.prepare('UPDATE runs SET workdir = ? WHERE id = ?'),
    session: db.prepare('UPDATE runs SET session_id = ? WHERE id = ? AND session_id IS NULL'),
    end: db.prepare('UPDATE runs SET status = ?, exit_code = ?, summary = ?, ended_at = ? WHERE id = ?'),
    event: db.prepare('INSERT INTO events (ts, account, event, session_id, run_id, data) VALUES (?, ?, ?, ?, ?, ?)'),
  };
  const tx = (fn) => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

  const quotaRows = () => { try { return readQuota(); } catch { return []; /* treated as unknown */ } };

  const PICKABLE = ['claude', 'claude2', 'codex'];

  /** A reply continues a finished run's agent session, same account, folder and permissions. */
  function reply(parentId, prompt) {
    const parent = typeof parentId === 'string' ? st.get.get(parentId) : null;
    if (!parent || parent.source !== 'hub') bad('run not found');
    if (!FINAL.includes(parent.status)) bad(`run is ${parent.status}; wait until it ends`);
    // A second child of this run would not show in the conversation.
    const moved = st.movedTo.get(parent.id);
    if (moved) bad(`run hit a usage limit and went on as ${moved.id}; reply to that run`);
    // A run stopped while it waited for a limit has no session; the one before it has.
    let from = parent;
    while (from?.hop && !from.session_id) from = st.get.get(from.parent_id);
    if (!from?.session_id) bad('run has no agent session to continue');
    return dispatch({ prompt, cwd: parent.cwd, target: from.target, task: { kind: 'other', writes: parent.sandbox === 'workspace-write' ? 'cwd' : 'none' } }, { ...from, id: parent.id });
  }

  // A folder outside the projects root (home, .ssh, another disk) needs one approval, then it is known.
  const unknownFolder = (cwd) => !isInside(cwd, root) && !st.approvedDirs.all().some((r) => folderKey(r.cwd) === folderKey(cwd));

  // `parent` comes only from reply(): a request body must not be able to set it.
  function dispatch(input = {}, parent = null) {
    if (!input || typeof input !== 'object') bad('body must be an object');
    const { prompt, cwd } = input;
    if (input.target !== undefined && input.target !== 'auto' && !PICKABLE.includes(input.target)) bad(`target must be auto or one of ${PICKABLE.join(', ')}`);
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT) bad(`prompt must be 1 to ${MAX_PROMPT} chars`);
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) bad('cwd must be an absolute path');
    try { if (!fs.statSync(cwd).isDirectory()) bad('cwd is not a directory'); } catch (e) { if (e instanceof TypeError) throw e; bad('cwd does not exist'); }
    const raw = input.task ?? {};
    const task = normalizeTask({ ...raw, text: clip(raw.text ?? prompt, 2000) });
    const quota = quotaRows();
    let near = null;
    try { near = similarRuns(db, task); } catch { /* retrieval is a hint, never a failure */ }
    const decision = route(task, { quota, similarRuns: near });
    if (PICKABLE.includes(input.target) && (parent || input.target !== decision.target)) {
      // The user picked who does it; risk and approval still come from the router.
      const wasClaude = decision.target === 'claude' || decision.target === 'claude2' || decision.target === 'interactive';
      decision.target = input.target;
      decision.model = input.target === 'codex' ? null : (parent ? parent.model : (wasClaude ? decision.model : null) || 'sonnet');
      decision.method = 'worker';
      decision.reason = parent ? 'aynı konuşmanın devamı' : `kullanıcı seçti: ${input.target}; yönlendirici: ${decision.reason}`;
      if (input.target === 'codex') decision.sandbox = task.writes === 'none' ? 'read-only' : 'workspace-write';
    }
    if (decision.target === 'interactive' && input.fallback === true) {
      // Asked from the panel: there is no interactive session to hand it to, so a Claude worker takes it.
      decision.target = 'claude';
      decision.model = decision.model || 'sonnet';
      decision.method = 'worker';
      decision.reason = `${decision.reason}; panelden istendi, Claude işçisi yapıyor`;
    }
    if (decision.target === 'interactive') {
      return { run_id: null, status: 'interactive', decision, decision_id: recordDecision(db, task, decision) };
    }
    if (!parent && unknownFolder(cwd)) {
      decision.risk = [...decision.risk, 'outside_root'];
      decision.approval = true;
    }
    const runId = newRunId();
    const status = decision.approval ? 'awaiting_approval' : 'queued';
    const sandbox = parent ? parent.sandbox : decision.sandbox || (task.writes === 'none' ? 'read-only' : 'workspace-write');
    tx(() => {
      st.insertRun.run(runId, decision.target, decision.target, decision.model, decision.method, status, decision.reason,
        path.basename(cwd), clip(prompt.replace(/\s+/g, ' ').trim(), 200), cwd, prompt, sandbox, iso());
      if (parent) st.thread.run(parent.id, parent.session_id, parent.workdir, parent.strict, runId);
      if (decision.approval) st.insertApproval.run(runId, decision.risk.join(','), iso());
      recordDecision(db, task, decision, runId);
    });
    if (!decision.approval) pump();
    return { run_id: runId, status: st.get.get(runId).status, decision };
  }

  function pump() {
    for (const { id } of st.queued.all()) {
      // A nested pump (a start that failed at once) may have taken this run already.
      let run = st.get.get(id);
      if (procs.has(id) || run.status !== 'queued') continue;
      if (run.not_before) {
        if (run.not_before > now() / 1000) continue;
        run = wake(run);
        if (run.not_before) continue;
      }
      const pool = poolOf(run.target);
      let busy = 0;
      for (const p of procs.values()) if (p.pool === pool) busy++;
      if (busy < (limits[pool] ?? 0)) start(run);
    }
  }

  // The limit a job waited for has reset, or another account got room since. All may be full again.
  function wake(run) {
    const next = chooseAccount(db, quotaRows(), now());
    st.wake.run(next.account, next.account, modelFor(db, run.parent_id, next.account), hopReason(next), next.until, run.id);
    return st.get.get(run.id);
  }

  const hopReason = (next) => (next.until ? 'kullanım limiti: bütün hesaplar dolu, ilk limit sıfırlanınca devam edecek' : `kullanım limiti doldu, ${next.account} ile devam`);

  /** Queues the rest of a limited job in the same folder with the same permissions; returns a note for the old run. */
  function moveOn(id, limit) {
    const run = st.get.get(id);
    const quota = quotaRows();
    markLimit(db, run.target, limit.until, quota, now());
    if (run.hop >= MAX_HOPS) return `kullanım limiti: iş üst üste ${MAX_HOPS + 1} kez limite takıldı, durduruldu`;
    const next = chooseAccount(db, quota, now());
    const nextId = newRunId();
    st.insertRun.run(nextId, next.account, next.account, modelFor(db, run.id, next.account), run.method, 'queued', hopReason(next),
      run.project, run.task, run.cwd, run.prompt, run.sandbox, iso());
    st.thread.run(run.id, null, run.workdir, run.strict || run.target !== 'codex' ? 1 : 0, nextId);
    st.hop.run(run.hop + 1, next.until, nextId);
    return `${run.target} kullanım limiti doldu, iş ${nextId} olarak ${next.until ? 'bekliyor' : `${next.account} ile sürüyor`}`;
  }

  function start(run) {
    const entry = { pool: poolOf(run.target), stopped: false, done: false, summary: null, stderr: '', error: null, child: null, limit: null };
    procs.set(run.id, entry);
    try {
      let workdir = run.cwd;
      let branch = null;
      if (run.workdir) {
        workdir = run.workdir; // a reply or a job moved by a limit works where its conversation started
        if (!fs.existsSync(workdir)) throw new Error(`calisma klasoru artik yok: ${workdir}`);
      } else if (run.sandbox === 'workspace-write') ({ path: workdir, branch } = addWorktree(run.cwd, run.id, home));
      st.workdir.run(workdir, run.id);
      const prompt = run.hop ? handoverPrompt(db, run) : run.prompt;
      const { cmd, args } = commandFor({ ...run, workdir }, { env, home: userHome });
      const child = spawn(cmd, args, { cwd: workdir, env: workerEnv(env, run.target, run.id, userHome), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      entry.child = child;
      entry.timer = setTimeout(() => { entry.timedOut = true; kill(child.pid); }, timeoutMs);
      entry.timer.unref?.();
      st.running.run(child.pid ?? null, branch, iso(), run.id);
      child.on('error', (err) => { entry.error = err.message; finish(run, entry, null); });
      child.on('close', (code) => finish(run, entry, code));
      child.stdin.on('error', () => { /* worker exited before reading */ });
      child.stdin.end(prompt);
      readline.createInterface({ input: child.stdout }).on('line', (line) => onLine(run, entry, line));
      child.stderr.on('data', (c) => { entry.stderr = (entry.stderr + c).slice(-STDERR_KEEP); });
    } catch (err) {
      entry.error = err.message;
      finish(run, entry, null);
    }
  }

  function onLine(run, entry, line) {
    if (entry.done || !line.trim()) return;
    let obj = null;
    try { obj = JSON.parse(line); } catch { /* plain text line */ }
    const type = obj && typeof obj.type === 'string' ? obj.type : 'text';
    const sid = sessionOf(obj);
    st.event.run(iso(), run.account, `worker:${type}`.slice(0, 60), sid, run.id, clip(line, EVENT_CHARS));
    if (sid) st.session.run(sid, run.id);
    if (type === 'rate_limit_event') writeWorkerQuota(home, run.target, quotaFromRateLimit(obj));
    const limit = limitSignal(run.target, obj);
    if (limit !== undefined) entry.limit = limit;
    if (limit === null) clearLimit(db, run.target);
    const s = summaryOf(obj);
    if (s) entry.summary = s;
  }

  function finish(run, entry, code) {
    if (entry.done) return;
    entry.done = true;
    clearTimeout(entry.timer);
    procs.delete(run.id);
    const status = entry.stopped ? 'stopped' : code === 0 && !entry.timedOut ? 'done' : 'failed';
    if (entry.timedOut && !entry.stopped) entry.summary = `zaman asimi: ${Math.round(timeoutMs / 60000)} dk icinde bitmedi`;
    let summary = entry.summary;
    if (status === 'failed' && !summary) summary = entry.error || entry.stderr.trim() || `cikis kodu ${code}`;
    if (status === 'stopped' && !summary) summary = 'kullanici durdurdu';
    const end = () => st.end.run(status, code ?? null, clip(summary, SUMMARY_CHARS), iso(), run.id);
    if (status === 'failed' && !entry.timedOut && entry.limit) {
      const said = summary;
      try {
        tx(() => { summary = `${moveOn(run.id, entry.limit)} · ${said}`; end(); });
      } catch (err) {
        summary = `kullanım limiti doldu, iş başka hesaba geçirilemedi (${err.message}) · ${said}`;
        end();
      }
    } else end();
    pump();
  }

  function decide(runId, approved, note = null) {
    const run = st.get.get(runId);
    if (!run || run.source !== 'hub') return { ok: false, error: 'run not found' };
    if (run.status !== 'awaiting_approval') return { ok: false, error: `run is ${run.status}` };
    tx(() => {
      st.decide.run(approved ? 'approved' : 'rejected', clip(note, 500), iso(), runId);
      // "Düzelt": the approver's note is part of the job, so the worker must see it.
      if (approved && typeof note === 'string' && note.trim()) {
        db.prepare('UPDATE runs SET prompt = ? WHERE id = ?').run(`${run.prompt}\n\nOnaylayanın notu (uy): ${clip(note.trim(), 500)}`, runId);
      }
      if (approved) st.setStatus.run('queued', runId);
      else st.end.run('stopped', null, 'onay reddedildi', iso(), runId);
    });
    if (approved) pump();
    return { ok: true, status: st.get.get(runId).status };
  }

  function stop(runId) {
    const run = st.get.get(runId);
    if (!run || run.source !== 'hub') return { ok: false, error: 'run not found' };
    if (FINAL.includes(run.status)) return { ok: false, error: `run is ${run.status}` };
    const entry = procs.get(runId);
    if (entry && entry.child) {
      // The exit event cannot arrive before `stopped` is set: all of this is synchronous.
      if (!kill(entry.child.pid)) return { ok: false, error: `surec durdurulamadi (pid ${entry.child.pid}), hala calisiyor` };
      entry.stopped = true;
      return { ok: true, status: 'stopping' };
    }
    tx(() => {
      st.decide.run('rejected', 'durduruldu', iso(), runId);
      st.end.run('stopped', null, 'kullanici durdurdu', iso(), runId);
    });
    return { ok: true, status: 'stopped' };
  }

  // A previous hub process cannot be followed any more. A worker it left alive would keep
  // writing outside our limits, so it is killed, but only if the pid still is a claude/codex
  // process (pids get reused).
  function recover() {
    const rows = db.prepare("SELECT id, pid FROM runs WHERE source = 'hub' AND status = 'running'").all();
    const fail = db.prepare("UPDATE runs SET status = 'failed', ended_at = ?, summary = ? WHERE id = ?");
    for (const r of rows) {
      const left = r.pid && isWorker(r.pid);
      const note = !left ? 'surec takip edilemedi' : kill(r.pid) ? 'kalan surec durduruldu' : `kalan surec durdurulamadi (pid ${r.pid})`;
      fail.run(iso(), `hub yeniden basladi, ${note}`, r.id);
    }
    pump();
    return rows.length;
  }

  function shutdown() {
    for (const [id, entry] of procs) {
      entry.done = true;
      if (entry.child) kill(entry.child.pid);
      st.end.run('stopped', null, 'hub durdu', iso(), id);
    }
    procs.clear();
  }

  return { dispatch: (input) => dispatch(input), reply, approve: (id, note) => decide(id, true, note), reject: (id, note) => decide(id, false, note), stop, pump, recover, shutdown, active: () => procs.size };
}
