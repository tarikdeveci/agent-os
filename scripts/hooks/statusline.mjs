#!/usr/bin/env node
// Claude statusline: records rate-limit percentages per account and prints a short line.
// Must never crash Claude: everything is caught, something is always printed, exit 0.
import fs from 'node:fs';
import path from 'node:path';
import { agentOsHome, accountName, readStdinJson } from './state.mjs';

function pct(w) {
  if (!w || typeof w !== 'object' || w.used_percentage === null || w.used_percentage === undefined || w.used_percentage === '') return null;
  const n = Number(w.used_percentage);
  return Number.isFinite(n) ? n : null;
}

function win(w) {
  const p = pct(w);
  if (p === null) return null;
  const r = Number(w.resets_at);
  return { used_percentage: p, resets_at: Number.isFinite(r) ? r : null };
}

let line = '[Claude]';
try {
  const input = (await readStdinJson()) || {};
  const model = input.model && input.model.display_name;
  line = `[${model || 'Claude'}]`;
  const rl = input.rate_limits || {};
  const five = win(rl.five_hour);
  const seven = win(rl.seven_day);
  if (five || seven) {
    const parts = [];
    if (five) parts.push(`5h: ${Math.round(five.used_percentage)}%`);
    if (seven) parts.push(`7d: ${Math.round(seven.used_percentage)}%`);
    line += ` ${parts.join(' ')}`;
    try {
      const dir = path.join(agentOsHome(), 'quota');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${accountName()}.json`),
        JSON.stringify({ five_hour: five, seven_day: seven, ts: Date.now() }));
    } catch { /* recording is best effort */ }
  }
} catch { /* fall through and print what we have */ }
process.stdout.write(line + '\n');
process.exit(0);
