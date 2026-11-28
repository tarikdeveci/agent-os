// "Has something like this been done before, and how did it go?"
// similarRuns ranks finished runs by BM25, mixed with cosine similarity when vectors exist.
// decideFromSimilar turns the neighbours into a routing hint only when they clearly agree.
import { buildIndex, search } from './bm25.mjs';
import { cosine, fromBlob, runText, embedTexts, EMBED_MODEL } from './embed.mjs';

const POOL = 2000; // newest finished runs considered
const VEC_WEIGHT = 0.6;

/**
 * Collector sessions were done by hand: an interactive Claude session, or Codex for cx: ids.
 * Their target column holds the account, so it is not used for them.
 */
export const targetOf = (r) => (r.method === 'session' || !r.target
  ? (String(r.id).startsWith('cx:') ? 'codex' : 'interactive')
  : r.target);

const durationS = (r) => {
  const a = Date.parse(r.started_at), b = Date.parse(r.ended_at);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? Math.round((b - a) / 1000) : null;
};

/**
 * task: normalized route input (text is what is searched). Returns up to k neighbours:
 * [{ id, text, target, model, method, score, duration_s, sim }].
 */
export function similarRuns(db, task, { k = 5, queryVec = null, model = EMBED_MODEL, exclude = null } = {}) {
  const text = String(task?.text ?? '').trim();
  if (!text) return [];
  const rows = db.prepare(`SELECT id, target, model, method, task, prompt, summary, score, status, started_at, ended_at
    FROM runs WHERE status IN ('done', 'failed') AND task IS NOT NULL AND (source = 'hub' OR method = 'session')
    ORDER BY COALESCE(ended_at, started_at) DESC LIMIT ?`).all(POOL).filter((r) => r.id !== exclude);
  if (!rows.length) return [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const hits = search(buildIndex(rows.map((r) => ({ id: r.id, text: runText(r) }))), text, k * 4);
  const top = hits[0]?.score || 1;
  const mix = new Map(hits.map((h) => [h.id, h.score / top]));
  if (queryVec) {
    const vecs = db.prepare('SELECT run_id, vec FROM run_embeddings WHERE model = ?').all(model);
    const sims = vecs.filter((v) => byId.has(v.run_id)).map((v) => [v.run_id, cosine(queryVec, fromBlob(v.vec))])
      .sort((a, b) => b[1] - a[1]).slice(0, k * 4);
    for (const id of new Set([...mix.keys(), ...sims.map(([i]) => i)])) {
      const cos = sims.find(([i]) => i === id)?.[1] ?? 0;
      mix.set(id, (1 - VEC_WEIGHT) * (mix.get(id) || 0) + VEC_WEIGHT * Math.max(cos, 0));
    }
  }
  return [...mix].sort((a, b) => b[1] - a[1]).slice(0, k).map(([id, sim]) => {
    const r = byId.get(id);
    return {
      id,
      text: String(r.task).slice(0, 120),
      target: targetOf(r),
      model: r.model ?? null,
      method: r.method === 'session' ? 'single' : r.method,
      score: r.score ?? null,
      duration_s: durationS(r),
      status: r.status,
      sim: Math.round(sim * 1000) / 1000,
    };
  });
}

/** Async wrapper: adds the Ollama query vector when it answers quickly, else BM25 only. */
export async function similarRunsAsync(db, task, opts = {}) {
  const text = String(task?.text ?? '').trim();
  const vec = text ? await embedTexts([text], { timeoutMs: opts.timeoutMs ?? 800, fetchFn: opts.fetchFn }) : null;
  return similarRuns(db, task, { ...opts, queryVec: vec?.[0] ?? null });
}

const CLASS = (t) => (t === 'claude2' ? 'claude' : t);

/**
 * A routing hint from neighbours, or null. Needs a majority (min_votes of k) on one target,
 * at least min_scored scored runs among them and an average score of min_score or more.
 */
export function decideFromSimilar(list, { min_votes = 3, min_scored = 2, min_score = 3.5 } = {}) {
  const groups = new Map();
  for (const r of list || []) {
    if (r.status === 'failed') continue;
    const t = CLASS(r.target);
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(r);
  }
  const [target, runs] = [...groups].sort((a, b) => b[1].length - a[1].length)[0] || [];
  if (!target || runs.length < min_votes) return null;
  const scored = runs.filter((r) => r.score);
  if (scored.length < min_scored) return null;
  const avg = scored.reduce((a, r) => a + r.score, 0) / scored.length;
  if (avg < min_score) return null;
  const models = runs.map((r) => r.model).filter(Boolean);
  const model = models.sort((a, b) => models.filter((m) => m === b).length - models.filter((m) => m === a).length)[0] ?? null;
  return {
    target,
    model: target === 'codex' ? null : model,
    method: target === 'interactive' ? 'single' : 'worker',
    reason: `benzer ${runs.length} iş ${target} ile yapılmış, ortalama puan ${avg.toFixed(1)}`,
  };
}

/** One line for the decision reason: who did the nearest runs, how well and how long. */
export function similarNote(list) {
  if (!list?.length) return null;
  return `benzer işler: ${list.map((r) => `${r.target}${r.score ? ` ${r.score}/5` : ''}${r.duration_s != null ? ` ${r.duration_s < 60 ? '<1' : Math.round(r.duration_s / 60)} dk` : ''}`).join(', ')}`;
}
