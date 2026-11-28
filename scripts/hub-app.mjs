// Opens the hub panel as its own app window (Edge or Chrome --app mode).
//   node scripts/hub-app.mjs                   start the hub if needed, open the window
//   node scripts/hub-app.mjs --shortcut        show the Desktop shortcut that would be created
//   node scripts/hub-app.mjs --shortcut --yes  create it
// The token is read from the hub home and goes only into the window URL fragment; it is never printed.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from './lib.mjs';
import { agentOsHome } from './hooks/state.mjs';
import { runningHub } from '../hub/cli.mjs';

export const LNK = 'agent-os.lnk';
const REL = { edge: ['Microsoft', 'Edge', 'Application', 'msedge.exe'], chrome: ['Google', 'Chrome', 'Application', 'chrome.exe'] };

/** Pure apart from `exists`. Edge first (always on Windows 11), then Chrome; null when neither is found. */
export function findBrowser(env = process.env, exists = fs.existsSync) {
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
  for (const rel of [REL.edge, REL.chrome]) {
    for (const root of roots) {
      const p = path.join(root, ...rel);
      if (exists(p)) return p;
    }
  }
  return null;
}

/** Pure. `--app` gives a chromeless window; the own profile keeps it separate from the daily browser. */
export function appArgs(url, profile) {
  return [`--app=${url}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check'];
}

export function appUrl(port, token) {
  return `http://127.0.0.1:${port}/#token=${token}`;
}

export function hubPortOf(env = process.env) {
  const n = Number(env.AGENT_OS_HUB_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 7077;
}

/** Pure. Desktop shortcut spec: node runs this script from the repo. */
export function desiredShortcut(repoRoot = ROOT, node = process.execPath) {
  return {
    TargetPath: node,
    Arguments: `"${path.join(repoRoot, 'scripts', 'hub-app.mjs')}"`,
    WorkingDirectory: repoRoot,
    WindowStyle: 7,
    Description: 'agent-os komuta paneli',
  };
}

const FIELDS = ['TargetPath', 'Arguments', 'WorkingDirectory', 'WindowStyle', 'Description'];
export const describe = (spec) => FIELDS.map((f) => `${f}: ${spec[f] ?? ''}`).join('\n');

function writeShortcut(file, spec) {
  const env = { ...process.env, AOS_LNK: file };
  const sets = FIELDS.map((f) => {
    env[`AOS_${f}`] = String(spec[f]);
    return f === 'WindowStyle' ? `$s.${f} = [int]$env:AOS_${f}` : `$s.${f} = $env:AOS_${f}`;
  });
  const script = `$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:AOS_LNK); ${sets.join('; ')}; $s.Save()`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, env, timeout: 30000 });
  if (r.error || r.status !== 0) throw new Error(`powershell failed: ${r.error?.message || r.stderr.trim()}`);
}

function desktopDir(env = process.env) {
  return env.AGENT_OS_DESKTOP_DIR || path.join(env.USERPROFILE || env.HOME || '.', 'Desktop');
}

async function healthy(port) {
  try { return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
}

async function ensureHub(port) {
  if (await healthy(port)) return;
  console.log('Hub çalışmıyor, başlatılıyor...');
  spawnSync(process.execPath, [path.join(ROOT, 'hub', 'cli.mjs'), 'start'], { stdio: 'ignore', windowsHide: true, timeout: 30000 });
  for (let i = 0; i < 20; i++) {
    if (await healthy(port)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('hub başlamadı');
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--shortcut')) {
    const file = path.join(desktopDir(), LNK);
    const spec = desiredShortcut();
    console.log(`== ${file}\n${describe(spec)}`);
    if (!argv.includes('--yes')) { console.log('Nothing written; re-run with --shortcut --yes to create it.'); return; }
    if (process.platform !== 'win32') throw new Error('kısayol sadece Windows için');
    writeShortcut(file, spec);
    console.log('written.');
    return;
  }
  const browser = findBrowser();
  if (!browser) throw new Error('msedge.exe ya da chrome.exe bulunamadı');
  const home = agentOsHome();
  // A running hub knows its own port (hub.pid); the env/default port is only for starting one.
  let port = (await runningHub(home))?.port;
  if (!port) {
    await ensureHub(hubPortOf());
    port = (await runningHub(home))?.port ?? hubPortOf();
  }
  let token;
  try { token = fs.readFileSync(path.join(home, 'hub.token'), 'utf8').trim(); } catch { throw new Error(`token okunamadı (${path.join(home, 'hub.token')})`); }
  const child = spawn(browser, appArgs(appUrl(port, token), path.join(home, 'app-profile')), { detached: true, stdio: 'ignore' });
  child.unref();
  console.log(`Panel penceresi açıldı (${path.basename(browser)}, port ${port}).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`error: ${e.message}`); process.exitCode = 1; });
}
