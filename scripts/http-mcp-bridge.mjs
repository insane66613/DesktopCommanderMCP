#!/usr/bin/env node
// Opt-in local Streamable HTTP (JSON response mode) bridge for the existing MCP stdio server.
// Each HTTP session owns one independent Desktop Commander child. No live server is replaced.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = resolve(process.env.DESKCOMMAND_STDIO_ENTRY || join(root, 'dist', 'index.js'));
const host = process.env.DESKCOMMAND_HTTP_HOST || '127.0.0.1';
const port = Number(process.env.DESKCOMMAND_HTTP_PORT ?? 3032);
const maxSessions = Number(process.env.DESKCOMMAND_HTTP_MAX_SESSIONS ?? 8);
const requestTimeout = Number(process.env.DESKCOMMAND_HTTP_REQUEST_TIMEOUT_MS ?? 120000);
const idleTimeout = Number(process.env.DESKCOMMAND_HTTP_IDLE_MS ?? 600000);
const sessions = new Map();
const configuredOrigins = (process.env.DESKCOMMAND_HTTP_ALLOWED_ORIGINS || '')
  .split(',').map(value => value.trim()).filter(Boolean);
// A closing session still consumes capacity until its backend really exits.
const ownedChildren = new Set();
if (!existsSync(entry)) throw new Error('Built Desktop Commander entry missing: ' + entry);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
if (!Number.isSafeInteger(maxSessions) || maxSessions < 1 || maxSessions > 64) throw new Error('Invalid session limit');
if (!Number.isSafeInteger(requestTimeout) || requestTimeout < 1000 || requestTimeout > 600000) throw new Error('Invalid request timeout');
if (!Number.isSafeInteger(idleTimeout) || idleTimeout < 1000) throw new Error('Invalid idle timeout');

function originAllowed(origin, address) {
  if (origin === undefined) return true; // non-browser MCP clients have no Origin
  if (typeof origin !== 'string') return false;
  const listenPort = address?.port;
  const implicit = [`http://127.0.0.1:${listenPort}`, `http://localhost:${listenPort}`];
  return [...implicit, ...configuredOrigins].includes(origin);
}
function respond(res, status, data, extra = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...extra });
  res.end(JSON.stringify(data));
}
function closeSession(session, reason = 'Session closed') {
  if (session.closing) return;
  session.closing = true;
  sessions.delete(session.id);
  for (const pending of session.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error(reason)); }
  session.pending.clear();
  try { session.child.stdin.end(); } catch { /* process may already be gone */ }
  const killTimer = setTimeout(() => {
    if (ownedChildren.has(session)) session.child.kill();
  }, 1500);
  killTimer.unref();
}
function createSession() {
  if (ownedChildren.size >= maxSessions) return null;
  const child = spawn(process.execPath, [entry], {
    cwd: resolve(dirname(entry), '..'), env: { ...process.env, DESKCOMMAND_HTTP_BRIDGE_CHILD: '1' },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const session = { id: randomUUID(), child, pending: new Map(), lastUsed: Date.now(), closing: false };
  sessions.set(session.id, session);
  ownedChildren.add(session);
  createInterface({ input: child.stdout }).on('line', line => {
    let response;
    try { response = JSON.parse(line); } catch { return; }
    if (!response || !Object.hasOwn(response, 'id')) return;
    if (typeof response.method === 'string') {
      // JSON-only HTTP cannot carry backend-initiated sampling/elicitation.
      // Never misclassify a server request as a pending client response.
      session.child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: response.id,
        error: { code: -32601, message: 'Server-initiated requests not supported in JSON mode' },
      }) + '\n');
      return;
    }
    if (!Object.hasOwn(response, 'result') && !Object.hasOwn(response, 'error')) return;
    const key = JSON.stringify(response.id);
    const pending = session.pending.get(key);
    if (!pending) return;
    session.pending.delete(key);
    clearTimeout(pending.timer);
    session.lastUsed = Date.now();
    pending.resolve(response);
  });
  let stderrBytes = 0;
  child.stderr.on('data', chunk => {
    if (stderrBytes >= 2048) return;
    stderrBytes += chunk.length;
    process.stderr.write('[session ' + session.id.slice(0, 8) + '] ' + String(chunk).slice(0, 2048));
  });
  child.stdin.on('error', err => closeSession(session, 'Backend stdin failed: ' + err.message));
  child.on('error', err => {
    if (!child.pid) ownedChildren.delete(session); // spawn failed before a process existed
    closeSession(session, 'Backend process failed: ' + err.message);
  });
  child.on('close', (code, signal) => {
    ownedChildren.delete(session);
    closeSession(session, 'Backend exited: ' + (signal || code));
  });
  return session;
}
function forward(session, message) {
  session.lastUsed = Date.now();
  if (!Object.hasOwn(message, 'id')) {
    session.child.stdin.write(JSON.stringify(message) + '\n');
    session.lastUsed = Date.now();
    return Promise.resolve(null);
  }
  const key = JSON.stringify(message.id);
  if (session.pending.has(key)) return Promise.reject(new Error('Concurrent duplicate JSON-RPC ID'));
  return new Promise((resolveResponse, reject) => {
    const timer = setTimeout(() => {
      session.pending.delete(key);
      closeSession(session, 'Backend response timed out; session invalidated');
      reject(new Error('Backend response timed out; session invalidated'));
    }, requestTimeout);
    timer.unref();
    session.pending.set(key, { resolve: resolveResponse, reject, timer });
    session.child.stdin.write(JSON.stringify(message) + '\n', err => {
      if (!err) return;
      const pending = session.pending.get(key);
      if (!pending) return;
      session.pending.delete(key);
      clearTimeout(timer);
      reject(err);
    });
  });
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
const listener = http.createServer(async (req, res) => {
  if (req.url === '/health' && req.method === 'GET') {
    return respond(res, 200, { status: 'ready', sessions: sessions.size, children: ownedChildren.size,
      transport: 'streamable-http-json' });
  }
  if (req.url !== '/mcp') return respond(res, 404, { error: 'Not found' });
  if (!originAllowed(req.headers.origin, listener.address())) {
    return respond(res, 403, { error: 'Disallowed Origin' });
  }
  if (req.method === 'GET') return respond(res, 405, { error: 'SSE not supported; use JSON response mode' }, { allow: 'POST, DELETE' });
  if (req.method === 'DELETE') {
    const session = sessions.get(req.headers['mcp-session-id']);
    if (!session) return respond(res, 404, { error: 'Unknown session' });
    closeSession(session);
    res.writeHead(200); return res.end();
  }
  if (req.method !== 'POST') return respond(res, 405, { error: 'Method not allowed' }, { allow: 'POST, DELETE' });
  if (!(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
    return respond(res, 415, { error: 'Content-Type must be application/json' });
  }
  let message;
  try { message = await readBody(req); } catch (err) {
    return respond(res, 400, { jsonrpc: '2.0', id: null,
      error: { code: -32700, message: 'Invalid JSON body' } });
  }
  if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return respond(res, 400, { jsonrpc: '2.0', id: message && Object.hasOwn(message,'id') ? message.id : null,
      error: { code: -32600, message: 'Invalid JSON-RPC request or notification' } });
  }
  const requestedId = req.headers['mcp-session-id'];
  const isInit = message.method === 'initialize';
  if (requestedId && typeof requestedId !== 'string') return respond(res, 400, { error: 'Invalid session header' });
  if (isInit && requestedId) return respond(res, 400, { error: 'Initialization requires a new session' });
  if (isInit && (!Object.hasOwn(message, 'id') || !message.params ||
      typeof message.params.clientInfo?.name !== 'string')) {
    return respond(res, 400, { error: 'Malformed initialization request' });
  }
  if (!isInit && !requestedId) return respond(res, 400, { error: 'Missing MCP session' });
  const session = isInit ? createSession() : sessions.get(requestedId);
  if (!session) return respond(res, isInit ? 503 : 404, { error: isInit ? 'Session capacity exhausted' : 'Unknown session' });
  try {
    const result = await forward(session, message);
    if (!result) { res.writeHead(202, { 'mcp-session-id': session.id }); return res.end(); }
    if (isInit && result.error) {
      closeSession(session, 'Initialization rejected');
      return respond(res, 400, result);
    }
    return respond(res, 200, result, { 'mcp-session-id': session.id });
  } catch (err) {
    if (isInit) closeSession(session, 'Initialization failed');
    return respond(res, 502, { error: err.message });
  }
});
listener.requestTimeout = 130000;
listener.headersTimeout = 30000;
const sweep = setInterval(() => {
  for (const session of sessions.values()) {
    if (!session.pending.size && Date.now() - session.lastUsed > idleTimeout) closeSession(session, 'Idle session expired');
  }
}, Math.min(30000, idleTimeout));
sweep.unref();
function shutdown() { listener.close(); for (const session of sessions.values()) closeSession(session, 'Bridge stopping'); }
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
listener.listen(port, host, () => {
  console.log('MCP_HTTP_READY=' + JSON.stringify({ host, port: listener.address().port, entry, mode: 'json-session-isolated' }));
});
