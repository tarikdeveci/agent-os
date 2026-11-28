// Diff-first installer for the agent-os MCP bridge in both Claude accounts and Codex.
//   npm run sync:mcp            show diffs, write nothing
//   npm run sync:mcp -- --yes   write create/update targets
// Target root: AGENT_OS_TARGET_HOME (default: os.homedir()).
// Only the agent-os entry is touched; a missing config file is skipped, never created.

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, writeFileAtomic } from './lib.mjs';
import { diffText } from './diff.mjs';

export const NAME = 'agent-os';
export const READ_ONLY_TOOLS = ['route_task', 'get_run', 'list_runs', 'get_quota'];

export function bridgeCommand(repoRoot = ROOT, node = process.execPath) {
  return { command: node, args: [path.join(repoRoot, 'hub', 'mcp.mjs')] };
}

async function readRaw(file) {
  try { return await readFile(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** Pure. Returns the new ~/.claude.json text; keeps the file's own indentation and trailing newline. */
export function mergeClaudeJson(raw, cmd) {
  let cfg;
  try { cfg = JSON.parse(raw.replace(/^﻿/, '')); } catch (e) { throw new Error(`invalid JSON: ${e.message}`); }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('invalid JSON: not an object');
  const servers = cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) ? cfg.mcpServers : {};
  cfg.mcpServers = { ...servers, [NAME]: { type: 'stdio', command: cmd.command, args: cmd.args, env: {} } };
  return JSON.stringify(cfg, null, 2) + (raw.endsWith('\n') ? '\n' : '');
}

// TOML literal strings cannot hold a single quote; fall back to an escaped basic string.
export function tomlString(s) {
  if (!/['\r\n]/.test(s)) return `'${s}'`;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`;
}

const OUR_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(agent-os|"agent-os"|'agent-os')\s*(\.[^\]]*)?\]\s*(#.*)?$/;
const ANY_HEADER = /^\s*\[/;

/** Pure. Replaces our [mcp_servers.agent-os] table (and its sub-tables) in place, or appends it. */
export function mergeCodexToml(raw, cmd) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const block = [
    `[mcp_servers.${NAME}]`,
    `command = ${tomlString(cmd.command)}`,
    `args = [${cmd.args.map(tomlString).join(', ')}]`,
    'startup_timeout_sec = 10',
    // codex exec cannot ask, so read-only tools are pre-approved; dispatch and approve still ask.
    ...READ_ONLY_TOOLS.flatMap((t) => ['', `[mcp_servers.${NAME}.tools.${t}]`, "approval_mode = 'approve'"]),
  ];
  const lines = raw.split(/\r?\n/);
  const out = [];
  let at = -1;
  let skipping = false;
  for (const line of lines) {
    if (OUR_HEADER.test(line)) {
      if (at < 0) at = out.length;
      skipping = true;
      continue;
    }
    if (skipping && ANY_HEADER.test(line)) skipping = false;
    if (!skipping) out.push(line);
  }
  if (at >= 0) {
    // Keep one blank line before the next table, or the final newline at the end of the file.
    const next = out[at] === undefined || out[at].trim() !== '' ? [''] : [];
    out.splice(at, 0, ...block, ...next);
  } else {
    while (out.length && out[out.length - 1].trim() === '') out.pop();
    if (out.length) out.push('');
    out.push(...block, '');
  }
  return out.join(eol);
}

export async function planTarget(target, cmd) {
  const raw = await readRaw(target.file);
  if (raw === null) return { action: 'missing', diff: '', text: null };
  const text = target.merge(raw, cmd);
  if (text === raw) return { action: 'same', diff: '', text };
  // Diff against the file normalised the same way, so only our change shows.
  const base = target.kind === 'json' ? JSON.stringify(JSON.parse(raw.replace(/^﻿/, '')), null, 2) + (raw.endsWith('\n') ? '\n' : '') : raw;
  return { action: 'update', diff: await diffText(base, text, target.file), text };
}

export function targets(home) {
  return [
    { file: path.join(home, '.claude.json'), kind: 'json', merge: mergeClaudeJson },
    { file: path.join(home, '.claude-hesap2', '.claude.json'), kind: 'json', merge: mergeClaudeJson },
    { file: path.join(home, '.codex', 'config.toml'), kind: 'toml', merge: mergeCodexToml },
  ];
}

async function main() {
  const yes = process.argv.slice(2).includes('--yes');
  const home = process.env.AGENT_OS_TARGET_HOME || os.homedir();
  const cmd = bridgeCommand();
  const list = targets(home);
  const plans = [];
  try {
    for (const t of list) plans.push(await planTarget(t, cmd));
  } catch (e) {
    console.error(`error: ${e.message}`);
    console.error('nothing written.');
    process.exitCode = 1;
    return;
  }
  let pending = 0;
  for (const [i, t] of list.entries()) {
    const plan = plans[i];
    console.log(`== ${t.file}: ${plan.action === 'missing' ? 'missing, skipped' : plan.action}`);
    if (plan.diff) console.log(plan.diff);
    if (plan.action !== 'update') continue;
    pending++;
    if (yes) {
      // Claude rewrites ~/.claude.json often: merge again on the freshest copy right before writing.
      const fresh = await planTarget(t, cmd);
      if (fresh.action === 'update') await writeFileAtomic(t.file, fresh.text);
      console.log('written.');
    }
  }
  if (!yes && pending) console.log(`${pending} target(s) differ. Nothing written; re-run with --yes to apply.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
