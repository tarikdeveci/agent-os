import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { desiredShortcut, describe, startupDir, readShortcut, LNK } from '../scripts/hub-autostart.mjs';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'hub-autostart.mjs');

test('desiredShortcut starts the hub CLI with node, minimized', () => {
  const s = desiredShortcut('C:\\r', 'N');
  assert.deepEqual(s, { TargetPath: 'N', Arguments: `"${path.join('C:\\r', 'hub', 'cli.mjs')}" start`, WorkingDirectory: 'C:\\r', WindowStyle: 7, Description: 'agent-os hub' });
  assert.match(describe(s), /^TargetPath: N\nArguments: .*\nWorkingDirectory: C:\\r\nWindowStyle: 7\nDescription: agent-os hub\n$/);
  assert.equal(describe(null), '');
  assert.equal(startupDir({ AGENT_OS_STARTUP_DIR: 'X' }), 'X');
  assert.equal(startupDir({ APPDATA: 'A' }), path.join('A', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'));
  assert.throws(() => startupDir({}), /APPDATA/);
});

test('cli: diff first, --yes creates, rerun is clean, --remove needs --yes', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-os-autostart-'));
  const lnk = path.join(dir, LNK);
  const run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: 'utf8', env: { ...process.env, AGENT_OS_STARTUP_DIR: dir } });
  try {
    const dry = run();
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /: create/);
    assert.match(dry.stdout, /\+WindowStyle: 7/);
    assert.ok(!existsSync(lnk));
    const yes = run('--yes');
    assert.equal(yes.status, 0, yes.stderr);
    assert.match(yes.stdout, /written\./);
    const got = readShortcut(lnk);
    assert.equal(got.TargetPath.toLowerCase(), process.execPath.toLowerCase());
    assert.match(got.Arguments, /hub\\cli\.mjs" start$/);
    assert.equal(got.WindowStyle, 7);
    assert.match(run().stdout, /fark yok/);
    const rmDry = run('--remove');
    assert.match(rmDry.stdout, /: remove/);
    assert.ok(existsSync(lnk));
    assert.match(run('--remove', '--yes').stdout, /removed\./);
    assert.ok(!existsSync(lnk));
    assert.match(run('--remove').stdout, /silinecek bir sey yok/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
