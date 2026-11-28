import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../hub/db.mjs';
import { tokenize, buildIndex, search } from '../hub/bm25.mjs';
import { embedTexts, cosine, toBlob, fromBlob, runText, embedPending } from '../hub/embed.mjs';
import { similarRuns, similarRunsAsync, decideFromSimilar, similarNote, targetOf } from '../hub/retrieval.mjs';
import { route } from '../hub/router.mjs';

test('tokenize folds Turkish letters, drops stop words and stems', () => {
  assert.deepEqual(tokenize('Şu hatayı DÜZELTİR misin ve test'), ['hatay', 'duzel', 'misin', 'test']);
  assert.deepEqual(tokenize(null), []);
});

test('BM25 ranks the document that shares rare terms first', () => {
  const idx = buildIndex([
    { id: 'a', text: 'router kurallarını incele' },
    { id: 'b', text: 'panel css düzelt' },
    { id: 'c', text: 'panel testlerini yaz, panel api' },
  ]);
  const hits = search(idx, 'panel düzeltmesi', 3);
  assert.deepEqual(hits.map((h) => h.id), ['b', 'c']);
  assert.deepEqual(search(idx, 'xyz'), []);
  assert.deepEqual(search(buildIndex([]), 'panel'), []);
});

test('embedTexts returns vectors, or null when Ollama is off or answers badly', async () => {
  const ok = async (url, init) => {
    assert.match(url, /\/api\/embed$/);
    const { input } = JSON.parse(init.body);
    return { ok: true, json: async () => ({ embeddings: input.map((_, i) => [1, i]) }) };
  };
  assert.deepEqual(await embedTexts(['a', 'b'], { fetchFn: ok }), [[1, 0], [1, 1]]);
  assert.equal(await embedTexts(['a'], { fetchFn: async () => { throw new Error('ECONNREFUSED'); } }), null);
  assert.equal(await embedTexts(['a'], { fetchFn: async () => ({ ok: false }) }), null);
  assert.equal(await embedTexts(['a'], { fetchFn: async () => ({ ok: true, json: async () => ({ embeddings: [] }) }) }), null);
  assert.deepEqual(await embedTexts([]), []);
});

test('cosine and the float32 blob round trip', () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([1], [1, 2]), 0);
  assert.deepEqual(fromBlob(toBlob([0.5, -2, 3])), [0.5, -2, 3]);
  assert.equal(runText({ task: 'iş', summary: 'oldu', score: 4 }), 'iş\noldu\npuan 4');
});

async function seed() {
  const db = await openDb(':memory:');
  const ins = db.prepare(`INSERT INTO runs (id, source, method, target, model, status, task, summary, score, started_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-11-28T10:00:00Z', '2026-11-28T10:05:00Z')`);
  ins.run('hub-1', 'hub', 'worker', 'codex', null, 'done', 'router.mjs incele ikinci görüş', 'iki bulgu', 5);
  ins.run('hub-2', 'hub', 'worker', 'codex', null, 'done', 'panel api incele', 'temiz', 4);
  ins.run('hub-3', 'hub', 'worker', 'codex', null, 'done', 'collector incele', 'bir bulgu', null);
  ins.run('hub-4', 'hub', 'worker', 'claude', 'sonnet', 'failed', 'ingest incele', null, null);
  ins.run('cs:1', 'collector', 'session', 'claude', 'claude-opus-5-5', 'done', 'mimari incele ve seç', null, null);
  ins.run('cx:1', 'collector', 'session', null, null, 'done', 'workers incele', null, 4);
  ins.run('sa:1:x', 'collector', 'subagent', null, 'sonnet', 'done', 'incele alt ajan', null, null);
  ins.run('hub-5', 'hub', 'worker', 'codex', null, 'running', 'incele hala sürüyor', null, null);
  return db;
}

test('similarRuns finds finished hub runs and sessions, not subagents or running work', async () => {
  const db = await seed();
  const list = similarRuns(db, { text: 'bu modülü incele' }, { k: 10 });
  const ids = list.map((r) => r.id);
  assert.ok(!ids.includes('sa:1:x') && !ids.includes('hub-5'));
  assert.equal(list.length, 6);
  const cs = list.find((r) => r.id === 'cs:1');
  assert.deepEqual([cs.target, cs.method], ['interactive', 'single']);
  assert.equal(list.find((r) => r.id === 'cx:1').target, 'codex');
  assert.equal(list[0].duration_s, 300);
  assert.deepEqual(similarRuns(db, { text: '' }), []);
  assert.ok(!similarRuns(db, { text: 'incele' }, { exclude: 'hub-1', k: 10 }).some((r) => r.id === 'hub-1'));
  db.close();
});

test('stored vectors lift a semantically close run that BM25 alone misses', async () => {
  const db = await seed();
  const put = db.prepare("INSERT INTO run_embeddings (run_id, model, dim, vec, ts) VALUES (?, 'm', 2, ?, 'x')");
  put.run('hub-2', toBlob([1, 0]));
  put.run('hub-1', toBlob([0, 1]));
  const list = similarRuns(db, { text: 'arayüz uçlarına bak' }, { k: 2, queryVec: [1, 0], model: 'm' });
  assert.equal(list[0].id, 'hub-2');
  const off = await similarRunsAsync(db, { text: 'panel incele' }, { fetchFn: async () => { throw new Error('off'); } });
  assert.ok(off.length > 0, 'falls back to BM25 when Ollama is off');
  db.close();
});

test('embedPending stores vectors for finished runs and does nothing while Ollama is off', async () => {
  const db = await seed();
  assert.equal(await embedPending(db, { model: 'm', embed: async () => null }), 0);
  const n = await embedPending(db, { model: 'm', embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3]) });
  assert.equal(n, 7, 'every finished run with a task, the running one excluded');
  assert.equal(await embedPending(db, { model: 'm', embed: async () => { throw new Error('should not be called'); } }), 0);
  assert.equal(db.prepare('SELECT dim FROM run_embeddings LIMIT 1').get().dim, 3);
  db.close();
});

const near = (target, score, extra = {}) => ({ id: `${target}-${score}-${Math.random()}`, target, score, model: null, status: 'done', duration_s: 60, ...extra });

test('decideFromSimilar needs a scored majority', () => {
  const hit = decideFromSimilar([near('codex', 5), near('codex', 4), near('codex', null), near('claude', 5)]);
  assert.deepEqual([hit.target, hit.method, hit.model], ['codex', 'worker', null]);
  assert.match(hit.reason, /benzer 3 iş codex ile yapılmış, ortalama puan 4\.5/);
  assert.equal(decideFromSimilar([near('codex', 5), near('codex', 4)]), null, 'two votes are not a majority of five');
  assert.equal(decideFromSimilar([near('codex', 5), near('codex', null), near('codex', null)]), null, 'one score is not enough');
  assert.equal(decideFromSimilar([near('codex', 3), near('codex', 3), near('codex', 3)]), null, 'low scores do not decide');
  assert.equal(decideFromSimilar([near('codex', 5), near('codex', 5), near('codex', 5, { status: 'failed' })]), null, 'failed runs do not vote');
  const c = decideFromSimilar([near('claude', 4, { model: 'sonnet' }), near('claude2', 5, { model: 'sonnet' }), near('claude', null, { model: 'opus' })]);
  assert.deepEqual([c.target, c.model], ['claude', 'sonnet']);
  assert.equal(decideFromSimilar([]), null);
  assert.equal(targetOf({ id: 'cx:9' }), 'codex');
});

const q = (account, five_hour) => ({ account, five_hour, seven_day: 10, resets_at: null, age_min: 5 });
const roomy = [q('claude', 10), q('claude2', 20)];

test('route uses neighbours only when no rule matched, and always reports them', () => {
  const list = [near('codex', 5), near('codex', 4), near('codex', 4)];
  const d = route({ kind: 'other', text: 'x' }, { quota: roomy, similarRuns: list });
  assert.deepEqual([d.target, d.rule_id, d.method], ['codex', 'similar', 'worker']);
  assert.match(d.reason, /benzer işler: codex 5\/5 1 dk/);
  assert.equal(d.similar_runs.length, 3);
  assert.deepEqual(Object.keys(d.similar_runs[0]).sort(), ['id', 'score', 'target', 'text']);
  const r = route({ kind: 'review', text: 'x' }, { quota: roomy, similarRuns: list });
  assert.equal(r.rule_id, 'review', 'a matching rule wins over neighbours');
  assert.doesNotMatch(r.reason, /benzer işler/);
  const weak = route({ kind: 'other', text: 'x' }, { quota: roomy, similarRuns: [near('codex', 5)] });
  assert.equal(weak.rule_id, 'default');
  assert.match(weak.reason, /benzer işler: codex 5\/5/);
  assert.match(similarNote([near('codex', null, { duration_s: 20 })]), /codex <1 dk/);
  assert.equal(route({ kind: 'other' }, { quota: roomy }).similar_runs, undefined);
  assert.equal(similarNote([]), null);
});

test('a decision from neighbours still follows live quota', () => {
  const quota = [q('claude', 99), q('claude2', 1)];
  const list = [near('claude', 5), near('claude', 4), near('claude', 5)];
  const d = route({ kind: 'other', text: 'x' }, { quota, similarRuns: list });
  assert.equal(d.rule_id, 'similar');
  assert.equal(d.target, 'claude2');
});
