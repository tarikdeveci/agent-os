import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { agentOsHome } from '../scripts/hooks/state.mjs';

export const DEFAULT_PORT = 7077;
export const HOST = '127.0.0.1';

export function hubPort(env = process.env) {
  const n = Number(env.AGENT_OS_HUB_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
}

export function tokenPath(home = agentOsHome()) {
  return path.join(home, 'hub.token');
}

// Reads the token, creating a random one on first use. Never logged.
export function ensureToken(home = agentOsHome()) {
  const file = tokenPath(home);
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(t)) return t;
  } catch { /* missing: create below */ }
  fs.mkdirSync(home, { recursive: true });
  const t = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  return t;
}

function sameToken(given, expected) {
  const a = Buffer.from(String(given));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

/**
 * One-time codes that open the panel. The browser gets its URL on the command line, which other
 * programs can read, so the URL holds a short-lived code and the page trades it for the token.
 */
export function createOpenCodes({ ttlMs = 120000, max = 20, now = Date.now } = {}) {
  const codes = new Map();
  return {
    issue() {
      for (const [c, until] of codes) if (until <= now()) codes.delete(c);
      if (codes.size >= max) codes.delete(codes.keys().next().value);
      const code = crypto.randomBytes(32).toString('hex');
      codes.set(code, now() + ttlMs);
      return code;
    },
    take(code) {
      const until = codes.get(code);
      codes.delete(code);
      return until !== undefined && until > now();
    },
  };
}

/** Reads a JSON request body up to `max` bytes; throws { status } on bad input. */
export async function readJson(req, max = 64 * 1024) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw Object.assign(new Error('content-type must be application/json'), { status: 415 });
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch {
    throw Object.assign(new Error('invalid json'), { status: 400 });
  }
}

// Only loopback Host headers are accepted, so a web page on another origin
// cannot reach the hub through DNS rebinding.
function hostAllowed(host, port) {
  return host === `${HOST}:${port}` || host === `localhost:${port}`;
}

/**
 * routes: array of { method, path (string or RegExp), auth (default true), handler(req, res, match) }.
 * Later tasks add routes (api, panel); the core only does host check, auth and dispatch.
 */
export function createHub({ home = agentOsHome(), port = hubPort(), routes = [], token = ensureToken(home) } = {}) {
  const codes = createOpenCodes();
  const table = [
    { method: 'POST', path: '/open-code', handler: (req, res) => sendJson(res, 200, { code: codes.issue() }) },
    {
      // No token yet, but readJson wants a JSON content type, which a page on another origin cannot send.
      method: 'POST',
      path: '/open-code/redeem',
      auth: false,
      handler: async (req, res) => {
        const body = await readJson(req, 1024);
        if (!codes.take(body?.code)) return sendJson(res, 401, { error: 'kod gecersiz ya da suresi dolmus' });
        sendJson(res, 200, { token });
      },
    },
    { method: 'GET', path: '/health', auth: false, handler: (req, res) => sendJson(res, 200, { ok: true, pid: process.pid }) },
    ...routes,
  ];
  let bound = port;
  const server = http.createServer(async (req, res) => {
    try {
      if (!hostAllowed(req.headers.host, bound)) return sendJson(res, 421, { error: 'host not allowed' });
      const url = new URL(req.url, `http://${HOST}:${bound}`);
      let found;
      for (const r of table) {
        if (r.method !== req.method) continue;
        const m = typeof r.path === 'string' ? (r.path === url.pathname ? [url.pathname] : null) : url.pathname.match(r.path);
        if (m) { found = { r, m }; break; }
      }
      const needsAuth = found ? found.r.auth !== false : true;
      if (needsAuth) {
        const h = String(req.headers.authorization || '');
        if (!h.startsWith('Bearer ') || !sameToken(h.slice(7), token)) return sendJson(res, 401, { error: 'unauthorized' });
      }
      if (!found) return sendJson(res, 404, { error: 'not found' });
      await found.r.handler(req, res, found.m, url);
    } catch (err) {
      if (err && Number.isInteger(err.status) && err.status < 500) {
        if (!res.headersSent) sendJson(res, err.status, { error: err.message });
        return;
      }
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.end();
      process.stderr.write(`agent-os hub: ${err?.stack || err}\n`);
    }
  });
  return {
    server,
    get port() { return bound; },
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, HOST, () => { server.off('error', reject); bound = server.address().port; resolve(bound); });
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
