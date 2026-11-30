// Text diff via `git diff --no-index`, using temp files under os.tmpdir().

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

export async function diffText(oldText, newText, label) {
  if (oldText === newText) return '';
  const name = path.basename(label) || 'file';
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-os-diff-'));
  try {
    await mkdir(path.join(dir, 'a'));
    await mkdir(path.join(dir, 'b'));
    await writeFile(path.join(dir, 'a', name), oldText, 'utf8');
    await writeFile(path.join(dir, 'b', name), newText, 'utf8');
    const r = spawnSync(
      'git',
      ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-color', `a/${name}`, `b/${name}`],
      { cwd: dir, encoding: 'utf8' },
    );
    // Exit 1 means "files differ", which is the normal case here.
    if (r.error || (r.status !== 0 && r.status !== 1)) {
      throw new Error(`git diff failed: ${r.error ? r.error.message : r.stderr}`);
    }
    return r.stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
