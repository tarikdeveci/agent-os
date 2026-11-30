// Diff-first installer for a Windows Startup shortcut that runs `hub/cli.mjs start` at login.
//   npm run hub:autostart                    show the diff, write nothing
//   npm run hub:autostart -- --yes           create or update the shortcut
//   npm run hub:autostart -- --remove        show what would be removed
//   npm run hub:autostart -- --remove --yes  delete the shortcut
// Startup folder: AGENT_OS_STARTUP_DIR (default: %APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup).

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from './lib.mjs';
import { diffText } from './diff.mjs';

export const LNK = 'agent-os-hub.lnk';
const FIELDS = ['TargetPath', 'Arguments', 'WorkingDirectory', 'WindowStyle', 'Description'];

export function startupDir(env = process.env) {
  if (env.AGENT_OS_STARTUP_DIR) return env.AGENT_OS_STARTUP_DIR;
  if (!env.APPDATA) throw new Error('APPDATA is not set');
  return path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

/** Pure. The shortcut we want: node runs the hub CLI start (detached, so the window closes at once). */
export function desiredShortcut(repoRoot = ROOT, node = process.execPath) {
  return {
    TargetPath: node,
    Arguments: `"${path.join(repoRoot, 'hub', 'cli.mjs')}" start`,
    WorkingDirectory: repoRoot,
    WindowStyle: 7,
    Description: 'agent-os hub',
  };
}

/** Pure. One "Field: value" line per field, so the diff reads like a property list. */
export function describe(spec) {
  return spec ? FIELDS.map((f) => `${f}: ${spec[f] ?? ''}`).join('\n') + '\n' : '';
}

// Values travel through env vars, never through the command text, so paths need no quoting.
function powershell(script, extraEnv) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, ...extraEnv }, timeout: 30000,
  });
  if (r.error || r.status !== 0) throw new Error(`powershell failed: ${r.error?.message || r.stderr.trim()}`);
  return r.stdout;
}

const SHELL = '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:AOS_LNK)';

export function readShortcut(file) {
  if (!fs.existsSync(file)) return null;
  const out = powershell(`${SHELL}; [ordered]@{ ${FIELDS.map((f) => `${f} = $s.${f}`).join('; ')} } | ConvertTo-Json -Compress`, { AOS_LNK: file });
  const j = JSON.parse(out);
  return { ...j, WindowStyle: Number(j.WindowStyle) };
}

export function writeShortcut(file, spec) {
  const env = { AOS_LNK: file };
  const sets = FIELDS.map((f) => {
    env[`AOS_${f}`] = String(spec[f]);
    return f === 'WindowStyle' ? `$s.${f} = [int]$env:AOS_${f}` : `$s.${f} = $env:AOS_${f}`;
  });
  powershell(`${SHELL}; ${sets.join('; ')}; $s.Save()`, env);
}

async function main() {
  const argv = process.argv.slice(2);
  const yes = argv.includes('--yes');
  const remove = argv.includes('--remove');
  if (process.platform !== 'win32') { console.log('hub:autostart sadece Windows icin.'); return; }
  const file = path.join(startupDir(), LNK);
  const current = readShortcut(file);
  const want = remove ? null : desiredShortcut();
  const diff = await diffText(describe(current), describe(want), LNK);
  if (!diff) {
    console.log(`== ${file}: ${remove ? 'yok, silinecek bir sey yok' : 'fark yok'}`);
    return;
  }
  console.log(`== ${file}: ${remove ? 'remove' : current ? 'update' : 'create'}`);
  console.log(diff);
  if (!yes) { console.log('Nothing written; re-run with --yes to apply.'); return; }
  if (remove) fs.unlinkSync(file);
  else writeShortcut(file, want);
  console.log(remove ? 'removed.' : 'written.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`error: ${e.message}`); console.error('nothing written.'); process.exitCode = 1; });
}
