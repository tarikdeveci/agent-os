// Diff-first installer for agent-os hooks and statusline in both Claude accounts.
//   npm run sync:hooks            show diffs, write nothing
//   npm run sync:hooks -- --yes   write create/update targets
// Target root: AGENT_OS_TARGET_HOME (default: os.homedir()).

import { readFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, writeFileAtomic } from './lib.mjs';
import { diffText } from './diff.mjs';

const OURS = 'agent-os/scripts/hooks/';
const fwd = (s) => String(s).replace(/\\/g, '/');
const isOurs = (cmd) => typeof cmd === 'string' && fwd(cmd).includes(OURS);

export function hookCommand(repoRoot, script) {
  return `node "${fwd(repoRoot).replace(/\/+$/, '')}/scripts/hooks/${script}"`;
}

async function readRaw(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function parseSettings(raw, file) {
  if (raw === null) return {};
  const text = raw.replace(/^﻿/, '');
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch (e) {
    throw new Error(`invalid JSON in ${file}: ${e.message}`);
  }
}

export async function readSettings(file) {
  return parseSettings(await readRaw(file), file);
}

// Pure. Returns { settings, warnings }; input is not mutated.
export function mergeSettings(settings, repoRoot) {
  const out = structuredClone(settings);
  const warnings = [];
  const hooks = out.hooks && typeof out.hooks === 'object' ? out.hooks : {};

  // Drop every earlier agent-os entry so re-runs and path moves do not duplicate.
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) { kept.push(g); continue; }
      const rest = g.hooks.filter((h) => !(h && isOurs(h.command)));
      if (rest.length === g.hooks.length) kept.push(g);
      else if (rest.length) kept.push({ ...g, hooks: rest });
    }
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }

  const add = (event, script, matcher) => {
    const group = {
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: 'command', command: hookCommand(repoRoot, script), timeout: 5 }],
    };
    hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), group];
  };
  for (const ev of ['SubagentStart', 'SubagentStop', 'Stop', 'StopFailure']) add(ev, 'events.mjs');
  add('PreToolUse', 'policy-agent.mjs', 'Agent|Task');
  out.hooks = hooks;

  const sl = out.statusLine;
  if (!sl || isOurs(sl.command)) {
    out.statusLine = { type: 'command', command: hookCommand(repoRoot, 'statusline.mjs') };
  } else {
    warnings.push(`statusLine belongs to someone else (${sl.command}); left untouched`);
  }
  return { settings: out, warnings };
}

export function mergeHooks(settings, repoRoot) {
  return mergeSettings(settings, repoRoot).settings;
}

export async function planSettings(file, repoRoot) {
  const raw = await readRaw(file);
  const current = parseSettings(raw, file);
  const { settings, warnings } = mergeSettings(current, repoRoot);
  const oldText = raw === null ? '' : `${JSON.stringify(current, null, 2)}\n`;
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  const same = raw !== null && oldText === text;
  return {
    action: raw === null ? 'create' : same ? 'same' : 'update',
    diff: same ? '' : await diffText(oldText, text, file),
    text,
    warnings,
  };
}

async function main() {
  const yes = process.argv.slice(2).includes('--yes');
  const home = process.env.AGENT_OS_TARGET_HOME || os.homedir();
  const files = [path.join(home, '.claude', 'settings.json'), path.join(home, '.claude-hesap2', 'settings.json')];

  // Plan everything first so a broken file aborts before any write.
  const plans = [];
  try {
    for (const f of files) plans.push({ file: f, plan: await planSettings(f, ROOT) });
  } catch (e) {
    console.error(`error: ${e.message}`);
    console.error('nothing written.');
    process.exitCode = 1;
    return;
  }

  let pending = 0;
  for (const { file, plan } of plans) {
    console.log(`== ${file}: ${plan.action}`);
    if (plan.diff) console.log(plan.diff);
    for (const w of plan.warnings) console.log(`warning: ${w}`);
    if (plan.action === 'same') continue;
    pending++;
    if (yes) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, plan.text);
      console.log('written.');
    }
  }
  if (!yes && pending) console.log(`${pending} target(s) differ. Nothing written; re-run with --yes to apply.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
