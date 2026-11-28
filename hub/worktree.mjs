// Writing workers run in their own git worktree so the user's checkout is never
// touched. Nothing is merged back; the panel only shows the branch name.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function repoRoot(cwd) {
  try { return git(cwd, ['rev-parse', '--show-toplevel']); } catch { return null; }
}

export const branchFor = (runId) => `agent-os/run-${runId}`;
export const worktreeDir = (home, runId) => path.join(home, 'worktrees', runId);

/** Adds <home>/worktrees/<runId> on a new branch from HEAD; returns { path, branch, root }. */
export function addWorktree(cwd, runId, home) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(runId)) throw new Error(`bad run id: ${runId}`);
  const root = repoRoot(cwd);
  if (!root) throw new Error(`worktree icin git deposu gerekli: ${cwd}`);
  const dir = worktreeDir(home, runId);
  if (fs.existsSync(dir)) throw new Error(`worktree zaten var: ${dir}`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const branch = branchFor(runId);
  git(root, ['worktree', 'add', '-b', branch, dir, 'HEAD']);
  // Keep the same relative folder the caller asked for (a subfolder of the repo).
  const rel = path.relative(root, path.resolve(cwd));
  return { path: rel && !rel.startsWith('..') ? path.join(dir, rel) : dir, branch, root };
}
