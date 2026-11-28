import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { mergeClaudeJson, mergeCodexToml, tomlString, bridgeCommand, READ_ONLY_TOOLS } from '../scripts/sync-mcp.mjs';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'sync-mcp.mjs');
const CMD = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\x\\agent-os\\hub\\mcp.mjs'] };

const TOML = `model = "gpt-5"

[mcp_servers.node_repl]
command = 'C:\\a\\node_repl.exe'

[mcp_servers.node_repl.env]
X = "1"
`;

test('bridgeCommand points node at hub/mcp.mjs', () => {
  const c = bridgeCommand('C:\\r', 'N');
  assert.deepEqual(c, { command: 'N', args: [path.join('C:\\r', 'hub', 'mcp.mjs')] });
});

test('mergeClaudeJson adds our server, keeps others and the file format', () => {
  const raw = JSON.stringify({ numStartups: 3, mcpServers: { aws: { command: 'a' } }, projects: { p: {} } }, null, 2);
  const out = mergeClaudeJson(raw, CMD);
  const j = JSON.parse(out);
  assert.deepEqual(Object.keys(j.mcpServers), ['aws', 'agent-os']);
  assert.deepEqual(j.mcpServers['agent-os'], { type: 'stdio', command: CMD.command, args: CMD.args, env: {} });
  assert.deepEqual([j.numStartups, j.projects], [3, { p: {} }]);
  assert.equal(out.endsWith('\n'), false);
  assert.equal(mergeClaudeJson(out, CMD), out);
  assert.equal(mergeClaudeJson('{}\n', CMD).endsWith('}\n'), true);
  assert.throws(() => mergeClaudeJson('[1]', CMD), /not an object/);
  assert.throws(() => mergeClaudeJson('{bozuk', CMD), /invalid JSON/);
});

test('mergeCodexToml appends once, replaces in place and keeps foreign tables', () => {
  const once = mergeCodexToml(TOML, CMD);
  assert.match(once, /\[mcp_servers\.agent-os\]\ncommand = 'C:\\Program Files\\nodejs\\node\.exe'\nargs = \['C:\\x\\agent-os\\hub\\mcp\.mjs'\]\nstartup_timeout_sec = 10\n\n\[mcp_servers\.agent-os\.tools\.route_task\]\napproval_mode = 'approve'\n/);
  assert.match(once, /\[mcp_servers\.agent-os\.tools\.get_quota\]\napproval_mode = 'approve'\n$/);
  assert.doesNotMatch(once, /tools\.(dispatch_task|approve_run)/);
  assert.ok(once.startsWith(TOML.trimEnd()));
  assert.equal(mergeCodexToml(once, CMD), once);
  const middle = `a = 1\n\n[mcp_servers."agent-os"]\ncommand = 'old'\n\n[mcp_servers.agent-os.env]\nY = "2"\n\n[other]\nb = 2\n`;
  const fixed = mergeCodexToml(middle, CMD);
  assert.equal((fixed.match(/agent-os/g) || []).length, 2 + READ_ONLY_TOOLS.length);
  assert.ok(!fixed.includes("'old'") && !fixed.includes('Y = "2"'));
  assert.match(fixed, /tools\.get_quota\]\napproval_mode = 'approve'\n\n\[other\]\nb = 2\n$/);
  assert.equal(mergeCodexToml(fixed, CMD), fixed);
  assert.equal(mergeCodexToml('a = 1\r\n', CMD).includes('\r\n[mcp_servers.agent-os]\r\n'), true);
  assert.equal(tomlString("C:\\it's"), '"C:\\\\it\'s"');
});

test('cli: diff first, --yes writes, missing files are skipped, reruns are clean', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agent-os-syncmcp-'));
  try {
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ a: 1 }, null, 2));
    await mkdir(path.join(home, '.codex'));
    await writeFile(path.join(home, '.codex', 'config.toml'), TOML);
    const run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: 'utf8', env: { ...process.env, AGENT_OS_TARGET_HOME: home } });
    const dry = run();
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /\.claude-hesap2.*missing, skipped/);
    assert.match(dry.stdout, /\+\s+"agent-os"/);
    assert.match(dry.stdout, /2 target\(s\) differ/);
    assert.equal(await readFile(path.join(home, '.claude.json'), 'utf8'), JSON.stringify({ a: 1 }, null, 2));
    const yes = run('--yes');
    assert.equal(yes.status, 0, yes.stderr);
    assert.ok(JSON.parse(await readFile(path.join(home, '.claude.json'), 'utf8')).mcpServers['agent-os']);
    assert.match(await readFile(path.join(home, '.codex', 'config.toml'), 'utf8'), /\[mcp_servers\.agent-os\]/);
    const again = run();
    assert.doesNotMatch(again.stdout, /differ/);
    await writeFile(path.join(home, '.claude.json'), '{bozuk');
    const broken = run('--yes');
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /nothing written/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
