// A conversation in the panel: a hub run and its replies (each reply is a run whose parent_id is
// the previous one). Messages are rebuilt from the worker's stream lines stored as events.
const MAX_RUNS = 50;
const MAX_EVENTS = 500;
const TEXT_CHARS = 8000;

const clip = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}...` : s);

function toolLine(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const what = i.command || i.file_path || i.path || i.pattern || i.url || i.query || i.description || i.prompt;
  return clip(`${name}${what ? `: ${String(what)}` : ''}`, 300);
}

/** Stream lines (claude stream-json or codex --json) to chat messages. */
export function messagesOf(events) {
  const out = [];
  for (const e of events) {
    let o;
    try { o = JSON.parse(e.data); } catch { continue; }
    if (o?.type === 'assistant' && Array.isArray(o.message?.content)) {
      for (const c of o.message.content) {
        if (c?.type === 'text' && c.text?.trim()) out.push({ role: 'assistant', text: clip(c.text, TEXT_CHARS), ts: e.ts });
        else if (c?.type === 'tool_use' && typeof c.name === 'string') out.push({ role: 'tool', text: toolLine(c.name, c.input), ts: e.ts });
      }
    } else if (o?.type === 'item.completed' && o.item) {
      const it = o.item;
      if (it.type === 'agent_message' && it.text?.trim()) out.push({ role: 'assistant', text: clip(it.text, TEXT_CHARS), ts: e.ts });
      else if (it.type === 'command_execution' && it.command) out.push({ role: 'tool', text: clip(`$ ${it.command}`, 300), ts: e.ts });
      else if (it.type === 'file_change' && Array.isArray(it.changes)) {
        out.push({ role: 'tool', text: clip(`dosya: ${it.changes.map((c) => c.path).filter(Boolean).join(', ')}`, 300), ts: e.ts });
      }
    }
  }
  return out;
}

/** The whole conversation a hub run belongs to, oldest first. */
export function threadOf(db, id) {
  const get = db.prepare("SELECT id, parent_id, status, target, model, prompt, summary, reason, hop, not_before, started_at, ended_at, created_at FROM runs WHERE id = ? AND source = 'hub'");
  let root = get.get(id);
  if (!root) return [];
  for (let i = 0; i < MAX_RUNS && root.parent_id; i++) {
    const up = get.get(root.parent_id);
    if (!up) break;
    root = up;
  }
  const next = db.prepare("SELECT id FROM runs WHERE parent_id = ? AND source = 'hub' ORDER BY created_at, id LIMIT 1");
  const evs = db.prepare(`SELECT ts, data FROM events WHERE run_id = ? AND event LIKE 'worker:%' ORDER BY id LIMIT ${MAX_EVENTS}`);
  const out = [];
  for (let r = root; r && out.length < MAX_RUNS;) {
    const { parent_id, created_at, ...rest } = r;
    out.push({ ...rest, prompt: clip(r.prompt, TEXT_CHARS), messages: messagesOf(evs.all(r.id)) });
    const n = next.get(r.id);
    r = n ? get.get(n.id) : null;
  }
  return out;
}
