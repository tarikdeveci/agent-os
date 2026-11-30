// Context source files (context/*.md) -> rendered global instruction files.
//   core.md   shared text for every target
//   claude.md Claude Code only   -> dist/context/CLAUDE.md
//   codex.md  Codex only         -> dist/context/AGENTS.md

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, CONTEXT_MARKER } from './lib.mjs';

export const CONTEXT_DIR = path.join(ROOT, 'context');

export async function loadContext(dir = CONTEXT_DIR) {
  const read = (f) => readFile(path.join(dir, f), 'utf8');
  const [core, claude, codex] = await Promise.all([read('core.md'), read('claude.md'), read('codex.md')]);
  return { core, claude, codex };
}

export function renderContext(target, ctx) {
  if (target !== 'claude' && target !== 'codex') throw new Error(`Unknown context target: ${target}`);
  const header = `<!-- ${CONTEXT_MARKER}. Kaynak: agent-os/context, sonra npm run sync:context -->`;
  return `${header}\n${ctx.core.trimEnd()}\n\n${ctx[target]}`;
}

export function approxTokens(text) {
  return Math.ceil(text.length / 4);
}

// 1-based numbers of lines containing an em dash (U+2014) or en dash (U+2013).
export function findBannedDashes(text) {
  const hits = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.includes('\u2014') || line.includes('\u2013')) hits.push(i + 1);
  });
  return hits;
}

// Every file under context/ (recursive), for the dash check.
export async function listContextFiles(dir = CONTEXT_DIR) {
  const out = [];
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listContextFiles(full)));
    else if (e.isFile()) out.push(full);
  }
  return out.sort();
}
