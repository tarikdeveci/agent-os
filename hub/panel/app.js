// agent-os panel. The token arrives in the URL fragment from `npm run hub:open`, moves to
// sessionStorage and leaves the address bar at once. Every API call sends it as a header.
'use strict';

const ACTIVE = ['queued', 'awaiting_approval', 'running'];
const STATUS_TR = { queued: 'sırada', awaiting_approval: 'onay bekliyor', running: 'çalışıyor', done: 'bitti', failed: 'hata', stopped: 'durduruldu' };
const state = { runs: [], quota: [], approvals: [], selected: null, replyTo: null, project: '', lastStep: new Map() };
const $ = (id) => document.getElementById(id);

function takeToken() {
  const m = /^#token=([0-9a-f]{64})$/.exec(location.hash);
  if (m) {
    sessionStorage.setItem('aosToken', m[1]);
    history.replaceState(null, '', location.pathname);
  }
  return sessionStorage.getItem('aosToken');
}
const token = takeToken();

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined) n.append(k instanceof Node ? k : String(k));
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

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('tr-TR', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }) : '');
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

// ---- quota
function meter(label, pct) {
  const known = typeof pct === 'number';
  const high = known && pct >= 85;
  const fill = el('div', { class: `fill${high ? ' high' : ''}` });
  fill.style.width = `${known ? Math.min(pct, 100) : 0}%`; // CSSOM, not a style attribute: the CSP blocks those
  return el('div', { class: 'meter' },
    el('span', {}, label),
    el('div', { class: 'track', role: 'meter', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': known ? String(pct) : null }, fill),
    el('span', { class: `pct${high ? ' high' : ''}` }, known ? `%${Math.round(pct)}` : 'bilinmiyor'));
}
function renderQuota() {
  const box = $('quota');
  box.replaceChildren(...state.quota.map((q) => el('div', { class: 'acct' },
    el('div', { class: 'acct-head' },
      el('strong', {}, q.account),
      el('small', {}, [q.resets_at ? `sıfırlanma ${fmtTime(q.resets_at)}` : '', q.age_min === null || q.age_min === undefined ? 'veri yok' : `${q.age_min} dk önceki veri`].filter(Boolean).join(' · '))),
    meter('5 saat', q.five_hour),
    meter('Haftalık', q.seven_day))));
  if (!state.quota.length) box.replaceChildren(el('p', { class: 'empty' }, 'Kota okunamadı.'));
}

// ---- approvals
async function decide(id, action, note) {
  try {
    await api(`/api/approvals/${id}`, { method: 'POST', body: { action, note: note || null } });
    await refresh();
  } catch (e) { notice(`Onay işlenemedi: ${e.message}`); }
}
function renderApprovals() {
  const list = state.approvals.filter(inProject);
  $('approval-count').textContent = String(list.length);
  const box = $('approvals');
  if (!list.length) return box.replaceChildren(el('p', { class: 'empty' }, 'Bekleyen onay yok.'));
  box.replaceChildren(...list.map((a) => {
    const note = el('textarea', { 'aria-label': 'Düzeltme notu', placeholder: 'İşçiye iletilecek düzeltme ya da gerekçe', hidden: true });
    return el('article', { class: 'approval', 'aria-label': `Onay ${a.id}` },
      el('div', {}, el('strong', {}, a.task || a.run_id), ' ', el('span', { class: 'muted' }, `${a.target || ''} ${a.model || ''} · ${a.project || ''}`)),
      el('div', {}, 'Risk: ', el('span', { class: 'risk' }, a.risk)),
      a.reason ? el('div', { class: 'muted' }, a.reason) : null,
      el('pre', {}, a.prompt || ''),
      note,
      el('div', { class: 'actions' },
        el('button', { class: 'primary', type: 'button', onclick: () => decide(a.id, 'approve', note.value) }, 'Onayla'),
        el('button', { type: 'button', onclick: () => { if (note.hidden) { note.hidden = false; note.focus(); } else decide(a.id, 'approve', note.value); } }, 'Düzelt'),
        el('button', { class: 'danger', type: 'button', onclick: () => decide(a.id, 'reject', note.value) }, 'Reddet')));
  }));
}

// ---- runs tree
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
    const step = state.lastStep.get(r.id) || r.summary || (STATUS_TR[r.status] ?? r.status);
    const children = kids.get(r.id) || [];
    return el('li', { role: 'treeitem', 'aria-expanded': children.length ? 'true' : null },
      el('button', { class: 'row', type: 'button', 'aria-selected': state.selected === r.id ? 'true' : 'false', onclick: () => select(r.id) },
        el('span', { class: `dot ${r.status}`, title: STATUS_TR[r.status] ?? r.status }),
        el('span', { title: runTitle(r) }, runTitle(r)),
        el('span', {}, runAccount(r)),
        el('span', { class: 'opt' }, r.model || ''),
        el('span', { class: 'opt' }, fmtDur(r)),
        el('span', { class: 'opt', title: r.score ? 'Codex puanı' : null }, r.score ? `${r.score}/5` : ''),
        el('span', { class: 'step opt', title: step }, step)),
      children.length ? el('ul', { role: 'group' }, children.map(node)) : null);
  };
  const avg = new Map();
  for (const r of runs) {
    if (!r.score) continue;
    const a = avg.get(r.target) || { sum: 0, n: 0 };
    avg.set(r.target, { sum: a.sum + r.score, n: a.n + 1 });
  }
  $('scores').textContent = avg.size
    ? `Ortalama puan: ${[...avg].map(([t, a]) => `${t} ${(a.sum / a.n).toFixed(1)} (${a.n})`).join(', ')}`
    : '';
  const roots = kids.get(null) || [];
  $('runs').replaceChildren(...(roots.length ? roots.map(node) : [el('li', { class: 'empty' }, 'İş yok.')]));
}

function renderProjects() {
  const sel = $('project');
  const names = [...new Set(state.runs.map((r) => r.project).filter(Boolean))].sort();
  const keep = state.project;
  sel.replaceChildren(el('option', { value: '' }, 'Hepsi'), ...names.map((n) => el('option', { value: n, selected: n === keep }, n)));
}

// ---- detail: conversation
const FINAL = ['done', 'failed', 'stopped'];
let loadSeq = 0;
let stick = true; // follow the newest message unless the user scrolled up

async function stopRun(id) {
  try { await api(`/api/runs/${encodeURIComponent(id)}/stop`, { method: 'POST' }); await refresh(); } catch (e) { notice(`Durdurulamadı: ${e.message}`); }
}
function bubble(cls, who, text) {
  return el('div', { class: `msg ${cls}` }, el('div', { class: 'who' }, who), el('div', { class: 'txt' }, text));
}
function renderThread(thread) {
  const out = [];
  for (const t of thread) {
    out.push(bubble('user', 'Sen', t.prompt || ''));
    for (const m of t.messages || []) {
      if (m.role === 'tool') out.push(el('div', { class: 'msg tool', title: fmtTime(m.ts) }, m.text));
      else out.push(bubble('assistant', `${t.target || 'ajan'}${t.model ? ` · ${t.model}` : ''}`, m.text));
    }
    const live = ACTIVE.includes(t.status);
    out.push(el('div', { class: 'runline' },
      el('span', { class: `dot ${t.status}` }), ` ${STATUS_TR[t.status] ?? t.status}`,
      t.target ? ` · ${t.target}` : '', t.started_at ? ` · ${fmtDur(t)}` : '',
      live ? ' · yazıyor...' : '',
      !live && t.summary && !(t.messages || []).length ? ` · ${t.summary}` : ''));
  }
  const chat = $('chat');
  chat.replaceChildren(...out);
  if (stick) chat.scrollTop = chat.scrollHeight;
}
function renderMore(d) {
  const r = d.run;
  const kv = (k, v) => (v === null || v === undefined || v === '' ? [] : [el('dt', {}, k), el('dd', {}, String(v))]);
  $('more-body').replaceChildren(...[
    el('dl', { class: 'kv' },
      kv('İş', runTitle(r)), kv('Durum', STATUS_TR[r.status] ?? r.status), kv('Hesap', runAccount(r)), kv('Model', r.model),
      kv('Proje', r.project), kv('Süre', fmtDur(r)), kv('Özet', r.summary), kv('Puan', r.score ? `${r.score}/5` : null),
      kv('Yönlendirme', d.route ? `${d.route.target}${d.route.rule_id ? ` (${d.route.rule_id})` : ''}: ${d.route.reason || ''}` : r.reason),
      kv('Branch', d.branch), kv('Transkript', d.transcript), kv('Çalışma klasörü', r.cwd)),
    d.diff ? [el('h3', {}, 'Değişen dosyalar'), el('pre', {}, [d.diff.stat || 'değişiklik yok', ...(d.diff.untracked || []).map((f) => `\n? ${f}`)].join(''))] : null,
    d.approvals?.length ? [el('h3', {}, 'Onaylar'), el('ul', { class: 'events' }, d.approvals.map((a) => el('li', {}, `${a.status} · ${a.risk}${a.note ? ` · ${a.note}` : ''}`)))] : null,
    el('h3', {}, 'Son olaylar'),
    d.events?.length ? el('ul', { class: 'events' }, d.events.map((e) => el('li', {}, `${fmtTime(e.ts)} ${e.event}`))) : el('p', { class: 'empty' }, 'Olay yok.'),
  ].flat().filter(Boolean));
}
function renderReplyBox(d) {
  const last = (d.thread && d.thread[d.thread.length - 1]) || d.run;
  const ok = FINAL.includes(last.status);
  $('r-prompt').disabled = !ok;
  $('r-send').disabled = !ok;
  $('r-prompt').placeholder = ok ? 'Cevap yaz (Ctrl+Enter ile gönder)' : 'İş sürerken cevap yazılamaz';
  state.replyTo = ok ? last.id : null;
  const canStop = ACTIVE.includes(last.status) && (d.run.source === 'hub' || last.source === 'hub');
  $('h-detail').replaceChildren(el('span', {}, 'Konuşma'), ' ',
    canStop ? el('button', { class: 'danger small', type: 'button', onclick: () => stopRun(last.id) }, 'Durdur') : null);
}
async function select(id) {
  state.selected = id;
  renderRuns();
  const seq = ++loadSeq;
  let d;
  try { d = await api(`/api/runs/${encodeURIComponent(id)}`); } catch (e) { return notice(`Detay okunamadı: ${e.message}`); }
  if (seq !== loadSeq) return; // a newer selection won
  $('detail-empty').hidden = true;
  $('detail').hidden = false;
  renderThread(d.thread && d.thread.length ? d.thread : [{ ...d.run, messages: [] }]);
  renderMore(d);
  renderReplyBox(d);
}

// ---- composer
async function loadFolders() {
  let folders = [];
  try { folders = (await api('/api/folders')).folders || []; } catch { /* composer still works with a typed path */ }
  const sel = $('c-folder');
  const cur = sel.value;
  sel.replaceChildren(...folders.map((f) => el('option', { value: f }, f)), el('option', { value: '__other' }, 'Başka klasör yaz...'));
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
  return res.status === 'awaiting_approval' ? `${head} Onay kuyruğunda bekliyor.`.trim() : head;
}
async function sendComposer() {
  const prompt = $('c-prompt').value.trim();
  const cwd = ($('c-folder').value === '__other' ? $('c-path').value : $('c-folder').value).trim();
  const info = $('c-info');
  if (!prompt) return void (info.textContent = 'İstek boş olamaz.');
  if (!cwd) return void (info.textContent = 'Bir klasör seç ya da yaz.');
  const btn = $('c-send');
  btn.disabled = true; btn.textContent = 'Gönderiliyor...';
  try {
    const res = await api('/api/runs', { method: 'POST', body: { prompt, cwd, target: $('c-target').value, writes: $('c-writes').checked } });
    $('c-prompt').value = '';
    info.textContent = decisionLine(res);
    stick = true;
    await refresh();
    await select(res.run_id);
    loadFolders();
  } catch (e) { info.textContent = `Gönderilemedi: ${e.message}`; } finally { btn.disabled = false; btn.textContent = 'Gönder'; }
}
async function sendReply() {
  const prompt = $('r-prompt').value.trim();
  if (!prompt || !state.replyTo) return;
  const btn = $('r-send');
  btn.disabled = true; btn.textContent = 'Gönderiliyor...';
  try {
    const res = await api(`/api/runs/${encodeURIComponent(state.replyTo)}/reply`, { method: 'POST', body: { prompt } });
    $('r-prompt').value = '';
    $('r-info').textContent = decisionLine(res);
    stick = true;
    await refresh();
    await select(res.run_id);
  } catch (e) { $('r-info').textContent = `Cevap gönderilemedi: ${e.message}`; } finally { btn.textContent = 'Cevapla'; btn.disabled = !state.replyTo; }
}
const ctrlEnter = (fn) => (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); fn(); } };
function initComposer() {
  $('c-send').addEventListener('click', sendComposer);
  $('c-prompt').addEventListener('keydown', ctrlEnter(sendComposer));
  $('c-folder').addEventListener('change', onFolderChange);
  $('r-send').addEventListener('click', sendReply);
  $('r-prompt').addEventListener('keydown', ctrlEnter(sendReply));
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
    setConn('bağlantı koptu, yeniden deneniyor', 'down');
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

document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  initComposer();
  $('project').addEventListener('change', (e) => { state.project = e.target.value; renderApprovals(); renderRuns(); });
  if (!token) {
    setConn('token yok', 'down');
    notice('Token yok. Paneli `npm run hub:open` ile aç.');
    return;
  }
  refresh();
  listen();
  setInterval(renderRuns, 30000);
});
