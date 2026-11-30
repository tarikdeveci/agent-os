import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STALE_MS = 2 * 60 * 60 * 1000;

export function agentOsHome() {
  return process.env.AGENT_OS_HOME || path.join(os.homedir(), '.agent-os');
}

export function accountName(env = process.env) {
  const dir = String(env.CLAUDE_CONFIG_DIR || '').replace(/[\\/]+$/, '');
  return dir.endsWith('.claude-hesap2') ? 'claude2' : 'claude';
}

// Ids come from hook input; keep them safe as file/dir names.
function safe(s) {
  return String(s).replace(/[^A-Za-z0-9._-]/g, '_') || '_';
}

export function enforceSpoolCap(dir, maxBytes = 50 * 1024 * 1024) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  const files = [];
  for (const name of names) {
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (st.isFile()) files.push({ p, size: st.size, mtime: st.mtimeMs });
    } catch { /* vanished mid-pass: skip this file only */ }
  }
  let total = files.reduce((n, f) => n + f.size, 0);
  files.sort((a, b) => a.mtime - b.mtime || a.p.localeCompare(b.p));
  for (const f of files) {
    if (total <= maxBytes) break;
    try { fs.unlinkSync(f.p); total -= f.size; } catch { /* ignore */ }
  }
}

export function appendEvent(evt) {
  const dir = path.join(agentOsHome(), 'spool');
  fs.mkdirSync(dir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  // One appendFileSync call per line so concurrent hooks do not interleave.
  fs.appendFileSync(path.join(dir, `events-${day}.jsonl`), JSON.stringify(evt) + '\n');
  enforceSpoolCap(dir);
}

function runningDir(sessionId) {
  return path.join(agentOsHome(), 'state', 'running', safe(sessionId));
}

export function markStart(sessionId, agentId, agentType) {
  const dir = runningDir(sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${safe(agentId)}.json`),
    JSON.stringify({ agent_id: agentId, agent_type: agentType, ts: new Date().toISOString() }));
}

export function markStop(sessionId, agentId) {
  const dir = runningDir(sessionId);
  try { fs.unlinkSync(path.join(dir, `${safe(agentId)}.json`)); } catch { /* already gone */ }
  // rmdir only succeeds on an empty dir, so a racing markStart keeps its file.
  try { fs.rmdirSync(dir); } catch { /* not empty or gone */ }
}

export function runningCount(sessionId, now = Date.now()) {
  const dir = runningDir(sessionId);
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    const p = path.join(dir, name);
    try {
      if (now - fs.statSync(p).mtimeMs > STALE_MS) fs.unlinkSync(p);
      else n++;
    } catch { /* raced with another hook */ }
  }
  return n;
}

export async function readStdinJson() {
  try {
    let data = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) data += chunk;
    if (!data.trim()) return null;
    const v = JSON.parse(data.replace(/^\uFEFF/, ''));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}
