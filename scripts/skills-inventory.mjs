// Read-only skill inventory: how many tokens each skill description costs.
//   npm run skills
// Writes nothing. Roots: ~/.claude/skills and every skills/ dir under ~/.claude/plugins.

import { readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { approxTokens } from './context.mjs';

function parseFrontmatter(raw) {
  const m = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
  if (!m) return {};
  const fm = {};
  const lines = m[1].split('\n');
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (!kv) continue;
    let val = kv[2];
    if (/^[>|][+-]?$/.test(val)) {
      const parts = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim());
      val = parts.join(' ');
    }
    fm[kv[1]] = val.replace(/^(["'])(.*)\1$/, '$2');
  }
  return fm;
}

export async function listSkills(roots, settings = {}) {
  const overrides = (settings && settings.skillOverrides) || {};
  const out = [];
  for (const root of roots) {
    let entries;
    try { entries = await readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      let raw;
      try { raw = await readFile(path.join(root, e.name, 'SKILL.md'), 'utf8'); } catch { continue; }
      const fm = parseFrontmatter(raw);
      const name = fm.name || e.name;
      out.push({
        name,
        source: root,
        descTokens: approxTokens(fm.description || ''),
        override: Object.hasOwn(overrides, name) ? overrides[name] : null,
      });
    }
  }
  return out.sort((a, b) => b.descTokens - a.descTokens || a.name.localeCompare(b.name));
}

// Every directory named "skills" under dir (bounded depth, no node_modules).
async function findSkillsDirs(dir, depth = 8) {
  if (depth < 0) return [];
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.name === 'skills') out.push(full);
    else out.push(...(await findSkillsDirs(full, depth - 1)));
  }
  return out;
}

async function main() {
  const claude = path.join(process.env.AGENT_OS_TARGET_HOME || os.homedir(), '.claude');
  const roots = [path.join(claude, 'skills'), ...(await findSkillsDirs(path.join(claude, 'plugins')))];
  let settings = {};
  try { settings = JSON.parse((await readFile(path.join(claude, 'settings.json'), 'utf8')).replace(/^\uFEFF/, '')); } catch { /* none */ }
  const skills = await listSkills(roots, settings);
  console.log('descTokens  override              name  (source)');
  for (const s of skills) {
    const src = path.relative(claude, s.source).split(path.sep).join('/');
    console.log(`${String(s.descTokens).padStart(10)}  ${String(s.override ?? '-').padEnd(20)}  ${s.name}  (${src})`);
  }
  console.log(`total: ${skills.reduce((n, s) => n + s.descTokens, 0)} token in ${skills.length} skills`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
