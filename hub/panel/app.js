// agent-os panel. `npm run hub:open` puts a one-time code in the URL fragment. It leaves the address
// bar at once and is traded for the token, which stays in sessionStorage and goes out as a header.
'use strict';

const ACTIVE = ['queued', 'awaiting_approval', 'running'];
const FINAL = ['done', 'failed', 'stopped'];
const STATUS_TR = { queued: 'sırada', awaiting_approval: 'onay bekliyor', running: 'çalışıyor', done: 'bitti', failed: 'hata', stopped: 'durduruldu' };
const STALE_MIN = 30;
const state = { runs: [], quota: [], approvals: [], selected: null, detail: null, replyTo: null, project: '', lastStep: new Map() };
const $ = (id) => document.getElementById(id);

let token = null;
async function takeToken() {
  const m = /^#code=([0-9a-f]{64})$/.exec(location.hash);
  if (m) {
    history.replaceState(null, '', location.pathname);
    try {
      const r = await fetch('/open-code/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: m[1] }) });
      if (r.ok) sessionStorage.setItem('aosToken', (await r.json()).token);
    } catch { /* hub is down: the notice below says how to open the panel */ }
  }
  return sessionStorage.getItem('aosToken');
}

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) n.append(k instanceof Node ? k : String(k));
  return n;
}

function notice(text) {
  const n = $('notice');
  n.hidden = !text;
  n.textContent = text || '';
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) notice('Token geçersiz. Paneli `npm run hub:open` ile yeniden aç.');
  if (!r.ok) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { status: r.status });
  return data;
}

// ISO strings, unix seconds (quota files) and milliseconds all land here.
function toDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  const d = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
function fmtTime(v) {
  const d = toDate(v);
  if (!d) return '';
  const today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString('tr-TR', today ? { hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function fmtDur(run) {
  const a = Date.parse(run.started_at || run.created_at);
  if (!a) return '';
  const s = Math.max(0, Math.round(((run.ended_at ? Date.parse(run.ended_at) : Date.now()) - a) / 1000));
  if (s < 60) return `${s} sn`;
  if (s < 3600) return `${Math.floor(s / 60)} dk`;
  return `${Math.floor(s / 3600)} sa ${Math.floor((s % 3600) / 60)} dk`;
}
const runTitle = (r) => r.agent_type || r.task || r.id;
const runAccount = (r) => r.account || r.target || '';
const inProject = (r) => !state.project || r.project === state.project;
const statusTr = (s) => STATUS_TR[s] ?? s;
// A job whose accounts are all at their limit stays queued until the first one resets.
const waiting = (r) => r.status === 'queued' && Boolean(r.not_before);
const statusLine = (r) => (waiting(r) ? `limit bekliyor, ${fmtTime(r.not_before)} devam eder` : statusTr(r.status));
// Run ids look like cs:<uuid>; the server matches the raw path, so ':' must stay as it is.
const rid = (id) => encodeURIComponent(id).replace(/%3A/gi, ':');

// ---- quota
function meter(label, pct) {
  const known = typeof pct === 'number';
  const high = known && pct >= 85;
  const fill = el('div', { class: 'fill' });
  fill.style.width = `${known ? Math.min(pct, 100) : 0}%`; // CSSOM, not a style attribute: the CSP blocks those
  return el('div', { class: `meter${high ? ' high' : ''}` },
    el('div', { class: 'lbl' }, el('span', {}, label), el('b', {}, known ? `%${Math.round(pct)}` : '?')),
    el('div', { class: 'track', role: 'meter', 'aria-label': `${label} kullanım`, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': known ? String(pct) : null }, fill));
}
function renderQuota() {
  const box = $('quota');
  if (!state.quota.length) return box.replaceChildren(el('p', { class: 'empty' }, 'Kota okunamadı.'));
  box.replaceChildren(...state.quota.map((q) => {
    const age = q.age_min;
    const stale = age === null || age === undefined || age > STALE_MIN;
    const note = age === null || age === undefined ? 'veri yok' : age < 1 ? 'şimdi' : `${age} dk önce`;
    const weekFull = q.seven_day >= 100 && q.seven_resets_at;
    const fiveFull = q.five_hour >= 100 && q.resets_at;
    return el('div', { class: 'acct' },
      el('div', { class: 'acct-head' }, el('strong', {}, q.account),
        el('span', { class: `note${stale ? ' stale' : ''}`, title: stale ? 'Veri eski; Yenile ile tazele' : null }, note)),
      el('div', { class: 'bars' }, meter('5 saat', q.five_hour), meter('Haftalık', q.seven_day)),
      weekFull ? el('div', { class: 'full' }, `Haftalık dolu, ${fmtTime(q.seven_resets_at)} açılır`)
        : fiveFull ? el('div', { class: 'full' }, `5 saatlik dolu, ${fmtTime(q.resets_at)} açılır`) : null);
  }));
}
async function refreshQuota() {
  const b = $('q-refresh');
  b.disabled = true; b.textContent = 'Yenileniyor…';
  try {
    const r = await api('/api/quota/refresh', { method: 'POST' });
    state.quota = r.quota || state.quota;
    renderQuota();
  } catch (e) { notice(`Kota yenilenemedi: ${e.message}`); } finally { b.disabled = false; b.textContent = 'Yenile'; }
}

// ---- sidebar: approvals and runs
function renderApprovals() {
  const list = state.approvals.filter(inProject);
  $('approval-count').textContent = String(list.length);
  $('approvals-box').hidden = !list.length;
  $('approvals').replaceChildren(...list.map((a) => el('li', {},
    el('button', { class: 'ap', type: 'button', onclick: () => select(a.run_id) },
      el('span', { class: 't' }, a.task || a.run_id),
      el('span', { class: 'm' }, `Risk: ${a.risk}`)))));
}
function renderRuns() {
  const runs = state.runs.filter(inProject);
  const ids = new Set(runs.map((r) => r.id));
  const kids = new Map();
  for (const r of runs) {
    const p = r.parent_id && ids.has(r.parent_id) ? r.parent_id : null;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(r);
  }
  const node = (r) => {
    const children = kids.get(r.id) || [];
    const live = ACTIVE.includes(r.status);
    const meta = [runAccount(r), (live && !waiting(r) && state.lastStep.get(r.id)) || statusLine(r), fmtDur(r)].filter(Boolean).join(' · ');
    return el('li', { role: 'treeitem', 'aria-expanded': children.length ? 'true' : null },
      el('button', { class: `row${live ? '' : ' old'}`, type: 'button', 'aria-selected': state.selected === r.id ? 'true' : 'false', title: r.summary || runTitle(r), onclick: () => select(r.id) },
        el('span', { class: `dot ${r.status}`, 'aria-hidden': 'true' }),
        el('span', { class: 't' }, runTitle(r)),
        el('span', { class: 'm' }, meta)),
      children.length ? el('ul', { role: 'group' }, children.map(node)) : null);
  };
  const avg = new Map();
  for (const r of runs) {
    if (!r.score) continue;
    const a = avg.get(r.target) || { sum: 0, n: 0 };
    avg.set(r.target, { sum: a.sum + r.score, n: a.n + 1 });
  }
  $('scores').textContent = avg.size ? `puan ${[...avg].map(([t, a]) => `${t} ${(a.sum / a.n).toFixed(1)}`).join(', ')}` : '';
  const roots = kids.get(null) || [];
  $('runs').replaceChildren(...(roots.length ? roots.map(node) : [el('li', { class: 'empty' }, 'Henüz iş yok.')]));
}
function renderProjects() {
  const sel = $('project');
  const names = [...new Set(state.runs.map((r) => r.project).filter(Boolean))].sort();
  sel.replaceChildren(el('option', { value: '' }, 'Hepsi'), ...names.map((n) => el('option', { value: n, selected: n === state.project }, n)));
}

// ---- conversation
let loadSeq = 0;
let stick = true; // follow the newest message unless the user scrolled up

function renderThread(thread) {
  const out = [];
  for (const t of thread) {
    // After a usage limit the same request goes on elsewhere; repeating it would look like a new message.
    out.push(t.hop ? el('div', { class: 'msg tool' }, t.reason || 'başka hesapla devam') : el('div', { class: 'msg user' }, t.prompt || ''));
    for (const m of t.messages || []) {
      if (m.role === 'tool') out.push(el('div', { class: 'msg tool', title: fmtTime(m.ts) }, m.text));
      else out.push(el('div', { class: 'msg assistant' }, el('div', { class: 'who' }, `${t.target || 'ajan'}${t.model ? ` · ${t.model}` : ''}`), el('div', {}, m.text)));
    }
    const live = ACTIVE.includes(t.status);
    const showSummary = !live && t.summary && !(t.messages || []).length;
    out.push(el('div', { class: `turnline${live ? ' live' : ''}` },
      el('span', { class: `dot ${t.status}`, 'aria-hidden': 'true' }),
      [statusLine(t), waiting(t) ? '' : t.target, t.started_at ? fmtDur(t) : '', live && !waiting(t) ? 'yazıyor…' : '', showSummary ? t.summary : ''].filter(Boolean).join(' · ')));
  }
  $('thread').replaceChildren(...out);
  const chat = $('chat');
  if (stick) chat.scrollTop = chat.scrollHeight;
}
function renderMore(d) {
  const r = d.run;
  const kv = (k, v) => (v === null || v === undefined || v === '' ? [] : [el('dt', {}, k), el('dd', {}, String(v))]);
  $('more-body').replaceChildren(...[
    el('dl', { class: 'kv' },
      kv('Durum', statusLine(r)), kv('Hesap', runAccount(r)), kv('Model', r.model), kv('Proje', r.project),
      kv('Süre', fmtDur(r)), kv('Puan', r.score ? `${r.score}/5` : null),
      kv('Yönlendirme', d.route ? `${d.route.target}${d.route.rule_id ? ` (${d.route.rule_id})` : ''}: ${d.route.reason || ''}` : r.reason),
      kv('Branch', d.branch), kv('Klasör', r.cwd), kv('Transkript', d.transcript), kv('Kimlik', r.id)),
    d.diff ? [el('h3', {}, 'Değişen dosyalar'), el('pre', {}, [d.diff.stat || 'değişiklik yok', ...(d.diff.untracked || []).map((f) => `\n? ${f}`)].join(''))] : null,
    d.approvals?.length ? [el('h3', {}, 'Onaylar'), el('ul', { class: 'events' }, d.approvals.map((a) => el('li', {}, `${a.status} · ${a.risk}${a.note ? ` · ${a.note}` : ''}`)))] : null,
    el('h3', {}, 'Son olaylar'),
    d.events?.length ? el('ul', { class: 'events' }, d.events.map((e) => el('li', {}, `${fmtTime(e.ts)} ${e.event}`))) : el('p', { class: 'empty' }, 'Olay yok.'),
  ].flat().filter(Boolean));
}
async function decide(id, action, note) {
  try {
    await api(`/api/approvals/${id}`, { method: 'POST', body: { action, note: note || null } });
    await refresh();
  } catch (e) { notice(`Onay işlenemedi: ${e.message}`); }
}
function renderApproval(last) {
  const box = $('approval');
  const a = last && last.status === 'awaiting_approval' ? state.approvals.find((x) => x.run_id === last.id) : null;
  box.hidden = !a;
  $('composer').hidden = Boolean(a);
  if (!a) return box.replaceChildren();
  const note = el('textarea', { 'aria-label': 'Düzeltme notu', placeholder: 'İşçiye iletilecek düzeltme ya da gerekçe (isteğe bağlı)' });
  box.replaceChildren(
    el('h2', {}, `Onay gerekiyor: ${a.risk}`),
    a.reason ? el('div', { class: 'muted small' }, a.reason) : null,
    a.cwd ? el('div', { class: 'muted small' }, `Klasör: ${a.cwd}`) : null,
    el('pre', {}, a.prompt || ''),
    note,
    el('div', { class: 'actions' },
      el('button', { class: 'primary', type: 'button', onclick: () => decide(a.id, 'approve', note.value) }, 'Onayla'),
      el('button', { class: 'danger', type: 'button', onclick: () => decide(a.id, 'reject', note.value) }, 'Reddet')));
}
function setHeader(last) {
  const chip = $('status');
  if (!last) {
    $('title').textContent = 'Yeni istek';
    chip.hidden = true;
    $('stop').hidden = true;
    $('more-toggle').hidden = true;
    return;
  }
  $('title').textContent = runTitle(state.detail.run);
  chip.hidden = false;
  chip.className = `chip ${last.status}`;
  chip.replaceChildren(el('span', { class: `dot ${last.status}`, 'aria-hidden': 'true' }), waiting(last) ? 'limit bekliyor' : statusTr(last.status));
  $('stop').hidden = !(ACTIVE.includes(last.status) && last.source !== 'collector' && (state.detail.run.source === 'hub' || last.source === 'hub'));
  $('stop').onclick = () => stopRun(last.id);
  $('more-toggle').hidden = false;
}
// The hub can only continue runs it started; a terminal or desktop session it merely watches gets
// a "new request in this folder" button instead of a reply box the server would refuse.
function setComposer(last) {
  const reply = Boolean(last);
  const foreign = reply && last.source !== 'hub';
  const ok = !reply || (!foreign && FINAL.includes(last.status));
  $('c-new').hidden = reply;
  $('c-ctx').hidden = !reply;
  $('c-ctx').textContent = !reply ? ''
    : foreign ? 'Bu oturum terminalde ya da masaüstünde açık; hub buradan devam ettiremez.'
    : `${last.target || runAccount(last) || 'ajan'} ile devam`;
  $('c-here').hidden = !foreign;
  $('c-send').hidden = foreign;
  $('c-prompt').disabled = !ok;
  $('c-send').disabled = !ok;
  $('c-prompt').placeholder = !reply ? 'Ne yapılsın?'
    : foreign ? 'Cevabı oturumun kendi penceresine yaz'
    : ok ? 'Cevap yaz' : 'İş sürerken cevap yazılamaz';
  $('c-send').textContent = reply ? 'Cevapla' : 'Gönder';
  state.replyTo = reply && ok ? last.id : null;
}
function newRequestHere() {
  const cwd = state.detail?.run?.cwd;
  newRequest();
  const sel = $('c-folder');
  // An older mirrored session has no folder on record: ask for the path rather than guess one.
  if (cwd && [...sel.options].some((o) => o.value === cwd)) sel.value = cwd;
  else { sel.value = '__other'; $('c-path').value = cwd || ''; }
  onFolderChange();
  if (cwd) $('c-prompt').focus();
}
async function stopRun(id) {
  try { await api(`/api/runs/${rid(id)}/stop`, { method: 'POST' }); await refresh(); } catch (e) { notice(`Durdurulamadı: ${e.message}`); }
}
function newRequest() {
  state.selected = null; state.detail = null; loadSeq++;
  $('welcome').hidden = false; $('thread').hidden = true;
  showMore(false);
  setHeader(null); setComposer(null); renderApproval(null); renderRuns();
  $('c-info').textContent = '';
  $('c-prompt').focus();
}
async function select(id) {
  if (state.selected !== id) stick = true;
  state.selected = id;
  renderRuns();
  const seq = ++loadSeq;
  let d;
  try { d = await api(`/api/runs/${rid(id)}`); } catch (e) { return notice(`Ayrıntı okunamadı: ${e.message}`); }
  if (seq !== loadSeq) return; // a newer selection won
  state.detail = d;
  const thread = d.thread && d.thread.length ? d.thread : [{ ...d.run, messages: [] }];
  const last = { source: d.run.source, ...thread[thread.length - 1] };
  $('welcome').hidden = true; $('thread').hidden = false;
  renderThread(thread);
  renderMore(d);
  setHeader(last); setComposer(last); renderApproval(last);
}
function showMore(on) {
  $('more').hidden = !on;
  $('more-toggle').setAttribute('aria-expanded', String(on));
}

// ---- composer
async function loadFolders() {
  let folders = [];
  try { folders = (await api('/api/folders')).folders || []; } catch { /* a typed path still works */ }
  const sel = $('c-folder');
  const cur = sel.value;
  sel.replaceChildren(...folders.map((f) => el('option', { value: f, title: f }, f.split(/[\\/]/).filter(Boolean).slice(-2).join('/'))), el('option', { value: '__other' }, 'Başka klasör…'));
  if (cur && [...sel.options].some((o) => o.value === cur)) sel.value = cur;
  onFolderChange();
}
function onFolderChange() {
  const other = $('c-folder').value === '__other';
  const was = $('c-path').hidden;
  $('c-path').hidden = !other;
  if (other && was) $('c-path').focus();
}
function decisionLine(res) {
  const dec = res.decision || {};
  const head = [dec.target ? `${dec.target}${dec.model ? ` · ${dec.model}` : ''}` : '', dec.reason || ''].filter(Boolean).join(': ');
  return res.status === 'awaiting_approval' ? `${head} Onay bekliyor.`.trim() : head;
}
async function send(e) {
  if (e) e.preventDefault();
  const prompt = $('c-prompt').value.trim();
  const info = $('c-info');
  if (!prompt) return void (info.textContent = 'Önce bir şey yaz.');
  const reply = state.replyTo;
  if (state.selected && !reply) return; // a selected run that takes no reply must not turn into a new request
  const cwd = ($('c-folder').value === '__other' ? $('c-path').value : $('c-folder').value).trim();
  if (!reply && !cwd) return void (info.textContent = 'Bir klasör seç ya da yaz.');
  const btn = $('c-send');
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Gönderiliyor…';
  try {
    const res = reply
      ? await api(`/api/runs/${rid(reply)}/reply`, { method: 'POST', body: { prompt } })
      : await api('/api/runs', { method: 'POST', body: { prompt, cwd, target: $('c-target').value, writes: $('c-writes').checked } });
    $('c-prompt').value = '';
    autosize();
    info.textContent = decisionLine(res);
    stick = true;
    await refresh();
    await select(res.run_id);
    if (!reply) loadFolders();
  } catch (err) {
    info.textContent = `Gönderilemedi: ${err.message}`;
    btn.disabled = false; btn.textContent = label;
  }
}
function autosize() {
  const t = $('c-prompt');
  t.style.height = 'auto';
  t.style.height = `${Math.min(t.scrollHeight, window.innerHeight * 0.4)}px`;
}
function initComposer() {
  $('composer').addEventListener('submit', send);
  $('c-here').addEventListener('click', newRequestHere);
  $('c-prompt').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(e); });
  $('c-prompt').addEventListener('input', autosize);
  $('c-folder').addEventListener('change', onFolderChange);
  $('new').addEventListener('click', newRequest);
  $('q-refresh').addEventListener('click', refreshQuota);
  $('more-toggle').addEventListener('click', () => showMore($('more').hidden));
  $('more-close').addEventListener('click', () => showMore(false));
  $('chat').addEventListener('scroll', () => { const c = $('chat'); stick = c.scrollHeight - c.scrollTop - c.clientHeight < 40; });
  loadFolders();
}

// ---- data
async function refresh() {
  try {
    const [runs, quota, approvals] = await Promise.all([api('/api/runs?limit=300'), api('/api/quota'), api('/api/approvals')]);
    Object.assign(state, { runs, quota, approvals });
    renderProjects(); renderQuota(); renderApprovals(); renderRuns();
    if (state.selected && runs.some((r) => r.id === state.selected)) select(state.selected);
  } catch (e) { if (e.status !== 401) notice(`Hub'a ulaşılamadı: ${e.message}`); }
}
let pending = null;
const soon = () => { clearTimeout(pending); pending = setTimeout(refresh, 300); };

function setConn(text, cls) { const c = $('conn'); c.textContent = text; c.className = `conn ${cls}`; }

// SSE over fetch(): EventSource cannot send the Authorization header.
async function listen() {
  for (;;) {
    try {
      const r = await fetch('/api/stream', { headers: { authorization: `Bearer ${token}` } });
      if (r.status === 401) { setConn('yetki yok', 'down'); return; }
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
      setConn('canlı', 'live');
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const name = /^event: (.+)$/m.exec(block)?.[1];
          const raw = /^data: (.+)$/m.exec(block)?.[1];
          if (!name || !raw) continue;
          const data = JSON.parse(raw);
          if (name === 'event' && data.run_id) state.lastStep.set(data.run_id, data.event);
          if (name === 'event' || name === 'run' || name === 'quota') soon();
        }
      }
    } catch { /* reconnect below */ }
    setConn('koptu', 'down');
    await new Promise((res) => setTimeout(res, 3000));
  }
}

function initTheme() {
  const saved = localStorage.getItem('aosTheme');
  if (saved) document.documentElement.dataset.theme = saved;
  $('theme').addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('aosTheme', next);
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  initTheme();
  token = await takeToken();
  initComposer();
  newRequest();
  $('project').addEventListener('change', (e) => { state.project = e.target.value; renderApprovals(); renderRuns(); });
  if (!token) {
    setConn('token yok', 'down');
    notice('Giriş yok ya da açılış kodunun süresi doldu. Paneli `npm run hub:open` ile yeniden aç.');
    return;
  }
  refresh();
  listen();
  setInterval(renderRuns, 30000);
});
