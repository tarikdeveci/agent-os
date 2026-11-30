#!/usr/bin/env node
// agent-os MCP bridge: a tiny stdio JSON-RPC server (one JSON message per line).
// Every client (both Claude accounts, Codex) starts its own bridge; the bridge
// talks to the local hub over HTTP. When the hub is down tools return a clear
// error instead of hanging the client.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { agentOsHome } from '../scripts/hooks/state.mjs';
import { KINDS } from './router.mjs';

export const PROTOCOL = '2025-06-18';
const VERSION = '0.1.0';
const TIMEOUT_MS = 5000;
const RUN_ID = { type: 'string', pattern: '^[A-Za-z0-9_:-]{1,120}$' };

const TASK = {
  kind: { type: 'string', enum: KINDS },
  text: { type: 'string', description: 'Isin kisa tarifi' },
  files_estimate: { type: 'integer', minimum: 0 },
  independent_tasks: { type: 'integer', minimum: 0 },
  writes: { type: 'string', enum: ['none', 'cwd', 'outside'] },
  destructive: { type: 'boolean' },
  external_action: { type: 'boolean', description: 'push, PR, publish gibi' },
  needs_browser: { type: 'boolean' },
};
const pickTask = (a) => Object.fromEntries(Object.keys(TASK).filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

// Descriptions stay short: every session loads them into its context.
export const TOOLS = [
  {
    name: 'route_task',
    description: 'Isi kimin yapacagina karar ver (claude, claude2, codex, interactive). Kotaya ve kurallara bakar, hicbir sey baslatmaz.',
    inputSchema: obj(TASK, ['kind']),
    call: (a) => ['POST', '/route', { task: pickTask(a) }],
  },
  {
    name: 'dispatch_task',
    description: 'Isi arka plan iscisine ver. Riskli isler onay bekler. run_id doner.',
    inputSchema: obj({ prompt: { type: 'string' }, cwd: { type: 'string', description: 'Mutlak klasor yolu' }, ...TASK }, ['prompt', 'cwd']),
    call: (a) => ['POST', '/dispatch', { prompt: a.prompt, cwd: a.cwd, task: pickTask(a) }],
  },
  {
    name: 'get_run',
    description: 'Bir isin durumu, ozeti ve son olaylari.',
    inputSchema: obj({ run_id: RUN_ID }, ['run_id']),
    call: (a) => ['GET', `/runs/${encodeURIComponent(a.run_id)}`],
  },
  {
    name: 'list_runs',
    description: 'Son isler, yeniden eskiye.',
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 500 } }),
    call: (a) => ['GET', `/runs?limit=${Number(a.limit) || 20}`],
  },
  {
    name: 'get_quota',
    description: 'Uc hesabin kotasi: 5 saatlik ve haftalik yuzde, verinin yasi (dakika).',
    inputSchema: obj({}),
    call: () => ['GET', '/quota'],
  },
  {
    name: 'approve_run',
    description: 'Onay bekleyen isi onayla (approve: true) ya da reddet (false).',
    inputSchema: obj({ run_id: RUN_ID, approve: { type: 'boolean' }, note: { type: 'string' } }, ['run_id', 'approve']),
    call: (a) => ['POST', `/runs/${encodeURIComponent(a.run_id)}/${a.approve ? 'approve' : 'reject'}`, { note: a.note ?? null }],
  },
];

/** Hub address and token come from files the hub writes; nothing is created here. */
export function hubTarget(home = agentOsHome(), env = process.env) {
  let port = Number(env.AGENT_OS_HUB_PORT) || 7077;
  try {
    const info = JSON.parse(fs.readFileSync(path.join(home, 'hub.pid'), 'utf8'));
    if (Number.isInteger(info.port)) port = info.port;
  } catch { /* hub never started: default port */ }
  let token = null;
  try { token = fs.readFileSync(path.join(home, 'hub.token'), 'utf8').trim(); } catch { /* none yet */ }
  return { port, token };
}

export function httpCaller(home = agentOsHome()) {
  return async (method, urlPath, body) => {
    const { port, token } = hubTarget(home);
    const down = `agent-os hub kapali (127.0.0.1:${port}). Baslatmak icin agent-os klasorunde: npm run hub`;
    if (!token) return { ok: false, text: down };
    let r;
    try {
      r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      return { ok: false, text: err?.name === 'TimeoutError' ? `agent-os hub ${TIMEOUT_MS} ms icinde cevap vermedi` : down };
    }
    const text = await r.text();
    if (r.ok) return { ok: true, text };
    let msg = text;
    try { msg = JSON.parse(text).error ?? text; } catch { /* plain text */ }
    return { ok: false, text: `hub ${r.status}: ${msg}` };
  };
}

const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/** One JSON-RPC message in, one response (or null for notifications) out. */
export async function handle(msg, call, env = process.env) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return fail(msg?.id ?? null, -32600, 'invalid request');
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null; // notifications need no answer
  if (method === 'initialize') {
    const asked = params?.protocolVersion;
    return reply(id, {
      protocolVersion: typeof asked === 'string' ? asked : PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-os', version: VERSION },
    });
  }
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS.map(({ call: _c, ...t }) => t) });
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return fail(id, -32602, `unknown tool: ${params?.name}`);
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    for (const k of tool.inputSchema.required) {
      if (args[k] === undefined) return reply(id, { content: [{ type: 'text', text: `eksik alan: ${k}` }], isError: true });
    }
    if ('run_id' in args && !new RegExp(RUN_ID.pattern).test(String(args.run_id))) {
      return reply(id, { content: [{ type: 'text', text: 'gecersiz run_id' }], isError: true });
    }
    // A hub worker must never approve work, its own or another's: approval is the human's gate.
    if (tool.name === 'approve_run' && env.AGENT_OS_RUN_ID) {
      return reply(id, { content: [{ type: 'text', text: 'bir hub iscisi onay veremez; onayi panelden ya da kendi oturumundan kullanici verir' }], isError: true });
    }
    const out = await call(...tool.call(args));
    return reply(id, { content: [{ type: 'text', text: out.text }], isError: !out.ok });
  }
  return fail(id, -32601, `method not found: ${method}`);
}

export function serve({ input = process.stdin, output = process.stdout, call = httpCaller() } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const write = (m) => { if (m) output.write(JSON.stringify(m) + '\n'); };
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { write(fail(null, -32700, 'parse error')); return; }
    handle(msg, call).then(write, (err) => write(fail(msg?.id ?? null, -32603, String(err?.message || err))));
  });
  return rl;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) serve();
