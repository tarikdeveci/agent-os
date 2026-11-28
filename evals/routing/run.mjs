#!/usr/bin/env node
// npm run eval:routing [-- --json] [--accept] [--dir <sets dir>]
// Scores routing/rules.json against gold.jsonl, gold.local.jsonl (reviewed real sessions, not in git)
// and weak.jsonl. Quota is fixed (empty) so results
// do not depend on live usage. Exit 1 when gold accuracy drops below the previous run; the previous
// run lives in ~/.agent-os/eval/routing-last.json (never in the repo). --accept stores a lower score.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { route, loadRules } from '../../hub/router.mjs';
import { readJsonl, evaluate, regressions, formatReport, fieldFill, formatFill } from './metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = { json: false, accept: false, dir: HERE };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') a.json = true;
    else if (argv[i] === '--accept') a.accept = true;
    else if (argv[i] === '--dir') a.dir = path.resolve(argv[++i] ?? '');
    else throw new Error(`bilinmeyen argüman: ${argv[i]}`);
  }
  return a;
}

export function runEval({ dir = HERE, rules = loadRules(), predict } = {}) {
  const decide = predict || ((task) => route(task, { quota: [], rules }));
  const sets = {};
  for (const name of ['gold', 'gold.local', 'weak']) {
    const file = path.join(dir, `${name}.jsonl`);
    if (!fs.existsSync(file)) continue;
    const { rows, bad } = readJsonl(file);
    sets[name] = { ...evaluate(rows, decide, rules.cost_weights), bad };
    if (name !== 'gold') sets[name].fill = fieldFill(rows);
  }
  return sets;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sets = runEval({ dir: args.dir });
  const home = process.env.AGENT_OS_HOME || path.join(os.homedir(), '.agent-os');
  const lastFile = path.join(home, 'eval', 'routing-last.json');
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(lastFile, 'utf8')); } catch { /* first run */ }
  const drop = sets.gold ? regressions(prev, sets.gold) : [];
  if (sets.gold && (!drop.length || args.accept)) {
    fs.mkdirSync(path.dirname(lastFile), { recursive: true });
    const keep = Object.fromEntries(['target', 'model', 'method', 'approval'].map((f) => [f, sets.gold[f]]));
    fs.writeFileSync(lastFile, JSON.stringify({ ts: new Date().toISOString(), n: sets.gold.n, ...keep }, null, 2));
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ sets, regressions: drop }, null, 2)}\n`);
  } else {
    if (!Object.keys(sets).length) console.log(`değerlendirme seti yok: ${args.dir}`);
    for (const [name, res] of Object.entries(sets)) {
      console.log(formatReport(name, res));
      if (res.bad) console.log(`  ${res.bad} bozuk satır atlandı`);
      if (res.fill?.n) console.log(formatFill(name, res.fill));
    }
    for (const r of drop) console.log(`UYARI: altın sette ${r.field} isabeti %${(r.was * 100).toFixed(0)} -> %${(r.now * 100).toFixed(0)}`);
    if (drop.length && args.accept) console.log('--accept: yeni skor kaydedildi');
  }
  process.exitCode = drop.length && !args.accept ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exitCode = 2; });
}
