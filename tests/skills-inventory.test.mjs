import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listSkills } from '../scripts/skills-inventory.mjs';

test('listSkills sorts by description cost and reports overrides', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'skills-'));
  await mkdir(path.join(root, 'small'));
  await mkdir(path.join(root, 'big'));
  await writeFile(path.join(root, 'small', 'SKILL.md'), '---\nname: small\ndescription: short\n---\nbody\n');
  await writeFile(path.join(root, 'big', 'SKILL.md'), `---\nname: big\ndescription: ${'x'.repeat(400)}\n---\nbody\n`);
  const list = await listSkills([root], { skillOverrides: { big: 'user-invocable-only' } });
  assert.deepEqual(list.map((s) => s.name), ['big', 'small']);
  assert.equal(list[0].override, 'user-invocable-only');
  assert.equal(list[1].override, null);
  assert.equal(list[0].descTokens, 100);
});
