// Decides who does a task: an interactive session, one of the two Claude
// accounts, or Codex. Pure apart from loadRules/recordDecision.
// Order: routing/rules.json, then the similar-work hook (Phase 6), then quota default.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decideFromSimilar, similarNote } from './retrieval.mjs';

export const KINDS = ['architecture', 'plan_multi', 'code_scoped', 'review', 'research', 'content', 'browser', 'other'];
export const TARGETS = ['interactive', 'claude', 'claude2', 'codex'];
export const METHODS = ['single', 'subagent_driven', 'worker'];
const WRITES = ['none', 'cwd', 'outside'];
const MAX_TEXT = 2000;
const CLAUDE_ACCOUNTS = ['claude', 'claude2'];

const RULES_FILE = fileURLToPath(new URL('../routing/rules.json', import.meta.url));
let cached = null;

export function loadRules(file = RULES_FILE) {
  if (file === RULES_FILE && cached) return cached;
  const rules = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (file === RULES_FILE) cached = rules;
  return rules;
}

const bad = (msg) => { throw new TypeError(`route task: ${msg}`); };
const count = (v, name) => {
  if (v === undefined || v === null) return 0;
  if (!Number.isInteger(v) || v < 0 || v > 10000) bad(`${name} must be a non-negative integer`);
  return v;
};
const flag = (v, name) => {
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') bad(`${name} must be boolean`);
  return v;
};

/** Validates a task description from MCP or HTTP and fills defaults. */
export function normalizeTask(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad('task must be an object');
  const kind = input.kind ?? 'other';
  if (!KINDS.includes(kind)) bad(`kind must be one of ${KINDS.join(', ')}`);
  let writes = input.writes ?? 'none';
  if (writes === true) writes = 'cwd';
  if (writes === false) writes = 'none';
  if (!WRITES.includes(writes)) bad(`writes must be one of ${WRITES.join(', ')}`);
  const text = input.text ?? '';
  if (typeof text !== 'string' || text.length > MAX_TEXT) bad(`text must be a string up to ${MAX_TEXT} chars`);
  return {
    kind,
    independent_tasks: count(input.independent_tasks, 'independent_tasks'),
    files_estimate: count(input.files_estimate, 'files_estimate'),
    needs_browser: kind === 'browser' || flag(input.needs_browser, 'needs_browser'),
    writes,
    destructive: flag(input.destructive, 'destructive'),
    external_action: flag(input.external_action, 'external_action'),
    text,
  };
}

// Text markers back up the flags: callers (models) sometimes forget to set them.
const DESTRUCTIVE_RE = /\brm\s+-[a-z]*r|\bRemove-Item\b[^\n]*-Recurse|\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|rebase|filter-branch|branch\s+-D)\b|\bgit\s+push\b[^\n]*(--force|\s-f\b)/i;
const EXTERNAL_RE = /\bgit\s+push\b|\bgh\s+(pr|issue|release)\s+(create|merge|comment)\b|\bnpm\s+publish\b/i;

/** Design 6.3: these need approval before a hub worker starts. */
export function riskOf(task, rules = loadRules()) {
  const out = [];
  if (task.files_estimate > (rules.max_files ?? 10)) out.push('files');
  if (task.writes === 'outside') out.push('outside_cwd');
  if (task.destructive || DESTRUCTIVE_RE.test(task.text)) out.push('destructive');
  if (task.external_action || EXTERNAL_RE.test(task.text)) out.push('external_action');
  return out;
}

// A window at 100% stays full until its reset time, even when the numbers are old.
const blocked = (pct, resetsAt, nowSec) => Number(pct) >= 100 && Number(resetsAt) > nowSec;

/** When the account's full windows have all reset (unix seconds), or null when none is full. */
export function blockedUntil(row, now = Date.now()) {
  if (!row) return null;
  const ends = [[row.five_hour, row.resets_at], [row.seven_day, row.seven_resets_at]]
    .filter(([pct, end]) => blocked(pct, end, now / 1000)).map(([, end]) => Number(end));
  return ends.length ? Math.max(...ends) : null;
}

export function quotaState(row, rules, now = Date.now()) {
  if (!row) return 'unknown';
  if (blockedUntil(row, now)) return 'full';
  if (row.five_hour === null || row.five_hour === undefined) return 'unknown';
  // Desktop sessions do not run the statusline, so old numbers are not trusted.
  if (row.age_min === null || row.age_min === undefined || row.age_min > rules.stale_min) return 'unknown';
  if (Number(row.seven_day) >= 100) return 'full';
  return row.five_hour >= rules.full_pct ? 'full' : 'ok';
}

/**
 * Emptiest Claude account with fresh quota; unknown accounts count as "not full
 * but not preferred". Returns { account: null } when both are known to be full.
 */
export function pickAccount(quota = [], rules = loadRules()) {
  const by = new Map(quota.map((r) => [r.account, r]));
  const ok = [];
  const unknown = [];
  for (const a of CLAUDE_ACCOUNTS) {
    const s = quotaState(by.get(a), rules);
    if (s === 'ok') ok.push({ account: a, pct: by.get(a).five_hour });
    else if (s === 'unknown') unknown.push({ account: a, pct: null });
  }
  ok.sort((x, y) => x.pct - y.pct);
  return [...ok, ...unknown][0] || { account: null, pct: null };
}

function matches(when = {}, task) {
  if (when.kind && !when.kind.includes(task.kind)) return false;
  if (when.needs_browser !== undefined && task.needs_browser !== when.needs_browser) return false;
  if (when.independent_tasks_min !== undefined && task.independent_tasks < when.independent_tasks_min) return false;
  return true;
}

const pctText = (p) => (p === null ? 'kota bilinmiyor' : `5 saatlik %${p}`);

// Turns a rule's abstract target (claude = "a Claude account") into a real one.
function resolveTarget(rule, task, ctx, rules) {
  const quota = ctx.quota || [];
  const out = { target: rule.target, model: rule.model ?? null, notes: [] };
  if (rule.target === 'claude') {
    const pick = pickAccount(quota, rules);
    if (pick.account) {
      out.target = pick.account;
      out.notes.push(`${pick.account} (${pctText(pick.pct)})`);
    } else {
      out.target = 'codex';
      out.model = null;
      out.notes.push(`iki Claude hesabı da %${rules.full_pct} üstünde, Codex'e gidiyor`);
    }
  } else if (rule.target === 'codex') {
    const codex = quotaState(quota.find((r) => r.account === 'codex'), rules);
    if (codex === 'full') {
      const pick = pickAccount(quota, rules);
      if (pick.account) {
        out.target = pick.account;
        out.model = 'sonnet';
        out.notes.push(`Codex dolu, ${pick.account} (${pctText(pick.pct)})`);
      } else out.notes.push('tüm hesaplar dolu, Codex kuyrukta bekler');
    }
  }
  return out;
}

/**
 * route(task, { quota: readAllQuota() rows, similarRuns?: retrieval list, similar?: (task) => decision|null })
 * similarRuns comes from hub/retrieval.mjs (precomputed, so this stays sync and pure).
 */
export function route(input, ctx = {}) {
  const rules = ctx.rules || loadRules();
  const task = normalizeTask(input);
  const near = Array.isArray(ctx.similarRuns) ? ctx.similarRuns : null;
  let rule = rules.rules.find((r) => matches(r.when, task));
  if (!rule && near) {
    const hit = decideFromSimilar(near, rules.retrieval);
    if (hit && TARGETS.includes(hit.target)) rule = { ...hit, id: 'similar' };
  }
  if (!rule && typeof ctx.similar === 'function') {
    const hit = ctx.similar(task);
    if (hit && TARGETS.includes(hit.target)) rule = { ...hit, id: 'similar', reason: hit.reason || 'benzer eski iş' };
  }
  if (!rule) rule = rules.default;
  // Neighbours name a kind of target; the account still follows live quota like any rule.
  const abstract = rule.id === 'similar' && rule.target === 'claude2' ? { ...rule, target: 'claude' } : rule;
  const resolved = resolveTarget(abstract, task, ctx, rules);
  const risk = riskOf(task, rules);
  const decision = {
    target: resolved.target,
    model: resolved.model,
    method: rule.method,
    risk,
    approval: risk.length > 0,
    rule_id: rule.id,
    reason: [rule.reason, ...resolved.notes, ['default', 'similar'].includes(rule.id) ? similarNote(near) : null]
      .filter(Boolean).join('; '),
  };
  if (near) decision.similar_runs = near.map(({ id, text, target, score }) => ({ id, text, target, score }));
  if (decision.target === 'codex') {
    decision.sandbox = rule.sandbox || (task.writes === 'none' ? 'read-only' : 'workspace-write');
  } else if (rule.sandbox) decision.sandbox = rule.sandbox;
  decision.worktree = decision.target !== 'interactive' && task.writes !== 'none';
  if (rule.method === 'subagent_driven') {
    const n = task.independent_tasks;
    const claude = decision.target === 'codex' ? 0 : Math.min(rules.max_claude_subagents, n);
    decision.split = { claude, codex: n - claude };
  }
  return decision;
}

/** Stores the decision; returns the route_decisions id. */
export function recordDecision(db, task, decision, runId = null, now = Date.now()) {
  const r = db.prepare(`INSERT INTO route_decisions (ts, run_id, input, target, model, method, rule_id, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(new Date(now).toISOString(), runId, JSON.stringify(task),
    decision.target, decision.model, decision.method, decision.rule_id,
    decision.risk.length ? `${decision.reason} [risk: ${decision.risk.join(', ')}]` : decision.reason);
  return Number(r.lastInsertRowid);
}
