// Keyword search over run texts. Model free, so retrieval works without Ollama.
// Turkish is agglutinative: tokens are folded to ASCII and cut to a 5 letter stem, which is crude
// but keeps "düzelt", "düzeltir", "düzeltme" together.
const FOLD = { ı: 'i', ş: 's', ğ: 'g', ü: 'u', ö: 'o', ç: 'c', â: 'a', î: 'i', û: 'u' };
const STEM = 5;
const STOP = new Set(['ve', 'ile', 'bir', 'bu', 'su', 'icin', 'da', 'de', 'mi', 'mu', 'ne', 'gibi', 'daha', 'cok', 'sadece',
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'are', 'was', 'you', 'not', 'but', 'its']);

export function tokenize(text) {
  return String(text ?? '').toLocaleLowerCase('tr').replace(/[ışğüöçâîû]/g, (c) => FOLD[c])
    .split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !STOP.has(w)).map((w) => w.slice(0, STEM));
}

/** docs: [{ id, text }] */
export function buildIndex(docs, { k1 = 1.2, b = 0.75 } = {}) {
  const tf = [];
  const df = new Map();
  let total = 0;
  for (const d of docs) {
    const counts = new Map();
    for (const t of tokenize(d.text)) counts.set(t, (counts.get(t) || 0) + 1);
    const len = [...counts.values()].reduce((a, n) => a + n, 0);
    total += len;
    tf.push({ id: d.id, counts, len });
    for (const t of counts.keys()) df.set(t, (df.get(t) || 0) + 1);
  }
  return { tf, df, n: docs.length, avg: docs.length ? total / docs.length : 0, k1, b };
}

/** Returns [{ id, score }] best first, only documents sharing a term with the query. */
export function search(index, query, k = 5) {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length || !index.n) return [];
  const out = [];
  for (const d of index.tf) {
    let score = 0;
    for (const t of terms) {
      const f = d.counts.get(t);
      if (!f) continue;
      const n = index.df.get(t);
      const idf = Math.log(1 + (index.n - n + 0.5) / (n + 0.5));
      score += idf * (f * (index.k1 + 1)) / (f + index.k1 * (1 - index.b + index.b * (d.len / (index.avg || 1))));
    }
    if (score > 0) out.push({ id: d.id, score });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, k);
}
