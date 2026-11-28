// Routing eval metrics. Pure: rows in, numbers out.
// A row: { id, source, text?, task: {...route input}, expect: { target, model?, method?, approval? } }.
import fs from 'node:fs';

export const TARGET_CLASSES = ['interactive', 'claude', 'codex'];
const FIELDS = ['target', 'model', 'method', 'approval'];

/** claude and claude2 are the same choice for routing; the account pick depends on live quota. */
export const targetClass = (t) => (t === 'claude2' ? 'claude' : t);

/** Relative quota cost of a decision: Codex by target, everything else by model (fallback 1). */
export function costOf(d, weights = {}) {
  const key = d.target === 'codex' ? 'codex' : (d.model || d.target);
  return weights[key] ?? 1;
}

export function readJsonl(file) {
  const rows = [];
  let bad = 0;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r === 'object' && r.task && r.expect && typeof r.expect.target === 'string') rows.push(r);
      else bad++;
    } catch { bad++; }
  }
  return { rows, bad };
}

const acc = (s) => (s.n ? s.hit / s.n : null);

/** predict(task) returns a router decision. Fields missing from `expect` are not scored. */
export function evaluate(rows, predict, weights = {}) {
  const res = { n: rows.length, confusion: {}, cost: { predicted: 0, expected: 0 }, misses: [], errors: [] };
  for (const f of FIELDS) res[f] = { hit: 0, n: 0 };
  for (const e of TARGET_CLASSES) res.confusion[e] = Object.fromEntries(TARGET_CLASSES.map((p) => [p, 0]));
  for (const row of rows) {
    let d;
    try { d = predict(row.task, row); } catch (err) {
      // An error is a wrong answer on every labelled field, not a row that vanishes from the score.
      res.errors.push({ id: row.id, error: String(err?.message || err) });
      for (const f of FIELDS) if (f in row.expect) res[f].n++;
      continue;
    }
    const got = { target: targetClass(d.target), model: d.model ?? null, method: d.method, approval: Boolean(d.approval) };
    const want = { ...row.expect, target: targetClass(row.expect.target) };
    const wrong = [];
    for (const f of FIELDS) {
      if (!(f in want)) continue;
      res[f].n++;
      if ((want[f] ?? null) === got[f]) res[f].hit++;
      else wrong.push(f);
    }
    const ex = want.target;
    res.confusion[ex] ??= {};
    res.confusion[ex][got.target] = (res.confusion[ex][got.target] || 0) + 1;
    res.cost.predicted += costOf(d, weights);
    res.cost.expected += costOf({ target: row.expect.target, model: row.expect.model ?? null }, weights);
    if (wrong.length) res.misses.push({ id: row.id, wrong, want: Object.fromEntries(wrong.map((f) => [f, want[f] ?? null])), got: Object.fromEntries(wrong.map((f) => [f, got[f]])), rule: d.rule_id });
  }
  for (const f of FIELDS) res[f].acc = acc(res[f]);
  res.cost.predicted = Math.round(res.cost.predicted * 100) / 100;
  res.cost.expected = Math.round(res.cost.expected * 100) / 100;
  return res;
}

/** Fields whose accuracy dropped against the previous run. */
export function regressions(prev, cur) {
  if (!prev) return [];
  return FIELDS.filter((f) => prev[f]?.acc != null && cur[f]?.acc != null && cur[f].acc + 1e-9 < prev[f].acc)
    .map((f) => ({ field: f, was: prev[f].acc, now: cur[f].acc }));
}

const pct = (a) => (a == null ? '  -  ' : `${(a * 100).toFixed(0).padStart(3)}%`);

export function formatReport(name, res) {
  const out = [`${name}: ${res.n} örnek${res.errors.length ? `, ${res.errors.length} hata` : ''}`];
  for (const f of FIELDS) out.push(`  ${f.padEnd(9)} ${pct(res[f].acc)}  (${res[f].hit}/${res[f].n})`);
  out.push(`  maliyet   tahmin ${res.cost.predicted}, beklenen ${res.cost.expected}`);
  const cols = Object.keys(Object.values(res.confusion).reduce((m, r) => Object.assign(m, r), {}));
  out.push(`  karışıklık (satır beklenen, sütun tahmin)`);
  out.push(`  ${''.padEnd(12)}${cols.map((c) => c.padStart(12)).join('')}`);
  for (const [ex, row] of Object.entries(res.confusion)) {
    out.push(`  ${ex.padEnd(12)}${cols.map((c) => String(row[c] || 0).padStart(12)).join('')}`);
  }
  for (const m of res.misses.slice(0, 20)) {
    out.push(`  ıska ${m.id} [${m.rule}]: ${m.wrong.map((f) => `${f} ${m.want[f]} yerine ${m.got[f]}`).join(', ')}`);
  }
  for (const e of res.errors.slice(0, 10)) out.push(`  hata ${e.id}: ${e.error}`);
  return out.join('\n');
}

export const FILL_FIELDS = ['kind', 'writes', 'needs_browser', 'independent_tasks'];

/** Field-filling quality: the automatically filled task (task_auto) against the reviewed task fields. */
export function fieldFill(rows) {
  const res = { n: 0 };
  for (const f of FILL_FIELDS) res[f] = { hit: 0, n: 0 };
  for (const row of rows) {
    if (!row.task_auto || !row.task) continue;
    res.n++;
    for (const f of FILL_FIELDS) {
      if (!(f in row.task) && !(f in row.task_auto)) continue;
      res[f].n++;
      if ((row.task_auto[f] ?? null) === (row.task[f] ?? null)) res[f].hit++;
    }
  }
  for (const f of FILL_FIELDS) res[f].acc = acc(res[f]);
  return res;
}

export function formatFill(name, res) {
  const out = [`${name} alan doldurma: ${res.n} örnek`];
  for (const f of FILL_FIELDS) if (res[f].n) out.push(`  ${f.padEnd(18)} ${pct(res[f].acc)}  (${res[f].hit}/${res[f].n})`);
  return out.join('\n');
}
