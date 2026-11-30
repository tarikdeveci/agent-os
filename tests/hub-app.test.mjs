import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { findBrowser, appArgs, hubPortOf, desiredShortcut } from '../scripts/hub-app.mjs';

const env = { 'ProgramFiles(x86)': 'C:\PF86', ProgramFiles: 'C:\PF', LOCALAPPDATA: 'C:\LA' };

test('findBrowser prefers Edge, then Chrome, else null', () => {
  const edge = path.join('C:\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  const chrome = path.join('C:\PF', 'Google', 'Chrome', 'Application', 'chrome.exe');
  assert.equal(findBrowser(env, (p) => p === edge || p === chrome), edge);
  assert.equal(findBrowser(env, (p) => p === chrome), chrome);
  assert.equal(findBrowser(env, () => false), null);
  assert.equal(findBrowser({}, () => true), null);
});

test('appArgs opens an app window with its own profile', () => {
  const a = appArgs('http://127.0.0.1:7077/#code=x', 'C:\h\app-profile');
  assert.equal(a[0], '--app=http://127.0.0.1:7077/#code=x');
  assert.ok(a.includes('--user-data-dir=C:\h\app-profile'));
});

test('hubPortOf reads the port setting', () => {
  assert.equal(hubPortOf({}), 7077);
  assert.equal(hubPortOf({ AGENT_OS_HUB_PORT: '8123' }), 8123);
  assert.equal(hubPortOf({ AGENT_OS_HUB_PORT: 'zz' }), 7077);
});

test('desiredShortcut runs node on this script from the repo', () => {
  const s = desiredShortcut('C:\repo', 'C:\node.exe');
  assert.equal(s.TargetPath, 'C:\node.exe');
  assert.match(s.Arguments, /hub-app\.mjs"$/);
  assert.match(s.IconLocation, /assets[\\/]brand[\\/]agent-os\.ico,0$/);
  assert.equal(s.WorkingDirectory, 'C:\repo');
});
