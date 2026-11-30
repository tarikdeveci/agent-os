// Diff-first sync of rendered context into the live global instruction files.
//   npm run sync:context                 show diffs, write nothing
//   npm run sync:context -- --yes        write create/update targets
//   npm run sync:context -- --adopt      allow overwriting files without the marker
// Target root: AGENT_OS_TARGET_HOME (default: os.homedir()).

import { readFile, mkdir, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTEXT_MARKER, writeFileAtomic } from './lib.mjs';
import { loadContext, renderContext, CONTEXT_DIR } from './context.mjs';
import { diffText } from './diff.mjs';

const lf = (s) => s.replace(/\r\n/g, '\n');

export async function planWrite(livePath, newContent, { adopt = false } = {}) {
  let old;
  try {
    old = await readFile(livePath, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { action: 'create', diff: await diffText('', newContent, livePath) };
  }
  // Line-ending-only differences do not count as a change.
  if (lf(old) === lf(newContent)) return { action: 'same', diff: '' };
  const diff = await diffText(lf(old), lf(newContent), livePath);
  if (!old.includes(CONTEXT_MARKER) && !adopt) return { action: 'refuse', diff };
  return { action: 'update', diff };
}

// Insert the ownership marker after the frontmatter (or at the top if none).
export function markSkill(text) {
  const tag = `<!-- ${CONTEXT_MARKER}. Kaynak: agent-os/context/skills, sonra npm run sync:context -->`;
  const lines = lf(text).split('\n');
  if (lines[0].trim() === '---') {
    const end = lines.indexOf('---', 1);
    if (end !== -1) {
      lines.splice(end + 1, 0, tag);
      return lines.join('\n');
    }
  }
  return `${tag}\n${lines.join('\n')}`;
}

async function skillTargets(home) {
  const dir = path.join(CONTEXT_DIR, 'skills');
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    let raw;
    try { raw = await readFile(path.join(dir, e.name, 'SKILL.md'), 'utf8'); } catch { continue; }
    out.push({ live: path.join(home, '.claude', 'skills', e.name, 'SKILL.md'), content: markSkill(raw) });
  }
  return out;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const yes = args.has('--yes');
  const adopt = args.has('--adopt');
  const home = process.env.AGENT_OS_TARGET_HOME || os.homedir();

  const ctx = await loadContext();
  const targets = [
    { live: path.join(home, '.claude', 'CLAUDE.md'), content: renderContext('claude', ctx) },
    { live: path.join(home, '.codex', 'AGENTS.md'), content: renderContext('codex', ctx) },
    ...(await skillTargets(home)),
  ];

  let refused = 0;
  let pending = 0;
  for (const t of targets) {
    const plan = await planWrite(t.live, t.content, { adopt });
    console.log(`== ${t.live}: ${plan.action}`);
    if (plan.diff) console.log(plan.diff);
    if (plan.action === 'refuse') {
      refused++;
      console.log('isaretsiz dosya, devralmak icin --adopt');
    } else if (plan.action === 'create' || plan.action === 'update') {
      pending++;
      if (yes) {
        await mkdir(path.dirname(t.live), { recursive: true });
        await writeFileAtomic(t.live, t.content);
        console.log('written.');
      }
    }
  }
  if (!yes && pending) console.log(`${pending} target(s) differ. Nothing written; re-run with --yes to apply.`);
  if (refused) process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
