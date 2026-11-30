// Local embeddings through Ollama (http://127.0.0.1:11434/api/embed). Everything here fails soft:
// when Ollama is closed or the model is missing, callers get null and fall back to BM25.
export const EMBED_URL = process.env.AGENT_OS_OLLAMA_URL || 'http://127.0.0.1:11434';
export const EMBED_MODEL = process.env.AGENT_OS_EMBED_MODEL || 'nomic-embed-text';
const TEXT_CHARS = 2000;

/** texts -> array of vectors, or null when Ollama cannot answer. */
export async function embedTexts(texts, { url = EMBED_URL, model = EMBED_MODEL, timeoutMs = 3000, fetchFn = globalThis.fetch } = {}) {
  if (!texts.length) return [];
  try {
    const res = await fetchFn(`${url}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: texts.map((t) => String(t).slice(0, TEXT_CHARS)) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const v = body?.embeddings;
    if (!Array.isArray(v) || v.length !== texts.length || !v.every((e) => Array.isArray(e) && e.length)) return null;
    return v;
  } catch { return null; }
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export const toBlob = (v) => Buffer.from(new Float32Array(v).buffer);
export const fromBlob = (b) => Array.from(new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4));

/** The text a run is remembered by: what was asked, what came out, how it went. */
export function runText(r) {
  return [r.task || r.prompt, r.summary, r.score ? `puan ${r.score}` : null].filter(Boolean).join('\n');
}

/** Embeds finished runs that have no vector yet. Returns how many were stored (0 when Ollama is off). */
// A batch is slower than one query (and the first call loads the model), so it gets a longer timeout.
export async function embedPending(db, { batch = 16, model = EMBED_MODEL, embed = embedTexts, timeoutMs = 30000 } = {}) {
  const rows = db.prepare(`SELECT r.id, r.task, r.prompt, r.summary, r.score FROM runs r
    LEFT JOIN run_embeddings e ON e.run_id = r.id AND e.model = ?
    WHERE e.run_id IS NULL AND r.status IN ('done', 'failed', 'stopped') AND r.task IS NOT NULL
    ORDER BY r.ended_at DESC LIMIT ?`).all(model, batch);
  if (!rows.length) return 0;
  const vecs = await embed(rows.map(runText), { model, timeoutMs });
  if (!vecs) return 0;
  const ins = db.prepare('INSERT OR REPLACE INTO run_embeddings (run_id, model, dim, vec, ts) VALUES (?, ?, ?, ?, ?)');
  const ts = new Date().toISOString();
  rows.forEach((r, i) => ins.run(r.id, model, vecs[i].length, toBlob(vecs[i]), ts));
  return rows.length;
}
