// Build committed artifacts from the source agents:
//   dist/codex/<name>.toml   ready-to-use Codex agent files
//   dist/registry.json       machine-readable roster (name, domain, description)
// Claude Code consumes the source agents/*.md directly, so no Claude dist is needed.

import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, loadAgents, renderCodex, toSnake } from './lib.mjs';
import { loadContext, renderContext, approxTokens, findBannedDashes, listContextFiles } from './context.mjs';
import { TOOLS as MCP_TOOLS } from '../hub/mcp.mjs';

// Banned dashes in context/** then fail the build.
const STRICT_DASHES = true;

const CODEX_OUT = path.join(ROOT, 'dist', 'codex');

const agents = await loadAgents();
await rm(path.join(ROOT, 'dist'), { recursive: true, force: true });
await mkdir(CODEX_OUT, { recursive: true });

const registry = [];
for (const a of agents) {
  const snake = toSnake(a.fm.name);
  await writeFile(path.join(CODEX_OUT, `${snake}.toml`), renderCodex(a), 'utf8');
  registry.push({
    name: a.fm.name,
    codex_name: snake,
    domain: a.domain,
    model: a.fm.model,
    description: a.fm.description,
  });
}

registry.sort((x, y) => x.domain.localeCompare(y.domain) || x.name.localeCompare(y.name));
await writeFile(path.join(ROOT, 'dist', 'registry.json'), JSON.stringify(registry, null, 2) + '\n', 'utf8');

const byDomain = registry.reduce((m, a) => ((m[a.domain] = (m[a.domain] || 0) + 1), m), {});
console.log(`agent-os build: ${agents.length} agents -> dist/codex/*.toml`);
for (const [d, n] of Object.entries(byDomain).sort()) console.log(`  ${d.padEnd(10)} ${n}`);

// ---- context: render global instruction files and report their cost ------
let dashFound = false;
for (const f of await listContextFiles()) {
  const lines = findBannedDashes(await readFile(f, 'utf8'));
  if (lines.length) {
    dashFound = true;
    const rel = path.relative(ROOT, f).split(path.sep).join('/');
    console.log(`  ${STRICT_DASHES ? 'error' : 'warn'}: long/medium dash in ${rel}:${lines.join(',')}`);
  }
}
if (dashFound && STRICT_DASHES) throw new Error('context contains banned dashes');

const ctx = await loadContext();
const claudeOut = renderContext('claude', ctx);
const codexOut = renderContext('codex', ctx);
await mkdir(path.join(ROOT, 'dist', 'context'), { recursive: true });
await writeFile(path.join(ROOT, 'dist', 'context', 'CLAUDE.md'), claudeOut, 'utf8');
await writeFile(path.join(ROOT, 'dist', 'context', 'AGENTS.md'), codexOut, 'utf8');
console.log(`context: claude ~${approxTokens(claudeOut)} token, codex ~${approxTokens(codexOut)} token`);

// ---- mcp: every session loads the tool list, so keep an eye on its size ----
const mcpList = JSON.stringify(MCP_TOOLS.map(({ call: _c, ...t }) => t));
console.log(`mcp: ${MCP_TOOLS.length} arac, ~${approxTokens(mcpList)} token`);
