#!/usr/bin/env node
// Real SDK-client acceptance against the isolated JSON-mode HTTP bridge.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bridge = spawn(process.execPath, [join(root,'dist','http-mcp-bridge.mjs')], {
  cwd: root, env: { ...process.env, DESKCOMMAND_HTTP_PORT: '0',
    DESKCOMMAND_HTTP_MAX_SESSIONS: '2', DESKCOMMAND_HTTP_IDLE_MS: '20000',
    DESKCOMMAND_STDIO_ENTRY: join(root,'dist','index.js') },
  windowsHide: true, stdio: ['ignore','pipe','pipe'],
});
const stderr = [];
bridge.stderr.on('data', data => stderr.push(String(data).slice(0,512)));
const lines = createInterface({input:bridge.stdout});
const ready = new Promise((resolveReady,reject) => {
  const timer = setTimeout(() => reject(new Error('HTTP bridge startup timed out')), 12000);
  lines.on('line', line => {
    if (!line.startsWith('MCP_HTTP_READY=')) return;
    clearTimeout(timer);
    resolveReady(JSON.parse(line.slice('MCP_HTTP_READY='.length)));
  });
  bridge.once('exit',(code) => reject(new Error('Bridge exited early: '+code+' '+stderr.join(' '))));
});
const clients = [];
async function waitForExit(pid) {
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch (err) {
      if (err.code === 'ESRCH') return;
      throw err;
    }
    await new Promise(resolveDelay => setTimeout(resolveDelay, 80));
  }
  throw new Error('Backend process still alive after session DELETE: ' + pid);
}
async function connect(url,name) {
  const client = new Client({name,version:'1.0'}, {capabilities:{}});
  const transport = new StreamableHTTPClientTransport(url);
  await client.connect(transport);
  clients.push({client,transport});
  return {client,transport};
}
try {
  const info = await ready;
  assert.equal(info.mode, 'json-session-isolated');
  const url = new URL('http://' + info.host + ':' + info.port + '/mcp');
  const healthUrl = new URL('/health', url);
  const [a,b] = await Promise.all([connect(url,'wave28-sdk-A'),connect(url,'wave28-sdk-B')]);
  assert.ok(a.transport.sessionId);
  assert.ok(b.transport.sessionId);
  assert.notEqual(a.transport.sessionId,b.transport.sessionId);
  const [at,bt] = await Promise.all([a.client.listTools(),b.client.listTools()]);
  const expectedToolCount = 30;
  for (const {tools} of [at, bt]) {
    assert.equal(tools.length, expectedToolCount);
    const viewRange = tools.find(tool => tool.name === 'read_file')?.inputSchema?.properties?.view_range;
    assert.equal(viewRange?.items?.type, 'integer');
  }
  const [sameSessionTools,sameSessionPrompt] = await Promise.all([
    a.client.listTools(),a.client.listPrompts(),
  ]);
  assert.equal(sameSessionTools.tools.length, expectedToolCount);
  assert.ok(Array.isArray(sameSessionPrompt.prompts));
  const [ae,be] = await Promise.all([
    a.client.callTool({name:'get_environment_info',arguments:{}}),
    b.client.callTool({name:'get_environment_info',arguments:{}}),
  ]);
  assert.notEqual(ae.isError,true);
  assert.notEqual(be.isError,true);
  assert.ok(ae.structuredContent?.process?.pid > 0);
  assert.ok(be.structuredContent?.process?.pid > 0);
  assert.notEqual(ae.structuredContent.process.pid, be.structuredContent.process.pid);
  assert.equal(ae.structuredContent.process.cwd, root);
  assert.equal(be.structuredContent.process.cwd, root);
  const health = await (await fetch(healthUrl)).json();
  assert.equal(health.sessions,2);
  const third = await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',method:'initialize',id:333,
      params:{protocolVersion:'2025-03-26',clientInfo:{name:'third',version:'1'},capabilities:{}}})});
  assert.equal(third.status,503);
  const malformed = await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',method:'initialize',params:{}})});
  assert.equal(malformed.status,400);
  const get = await fetch(url);
  assert.equal(get.status,405);
  const wrong = await fetch(url,{method:'POST',headers:{
    'content-type':'application/json','mcp-session-id':'bogus'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})});
  assert.equal(wrong.status,404);
  const duplicate = await fetch(url,{method:'POST',headers:{
    'content-type':'application/json','mcp-session-id':a.transport.sessionId},
    body:JSON.stringify({jsonrpc:'2.0',id:4,method:'initialize',params:{}})});
  assert.equal(duplicate.status,400);
  const oldId = a.transport.sessionId;
  await a.transport.terminateSession();
  await a.client.close();
  await waitForExit(ae.structuredContent.process.pid);
  const after = await b.client.listTools();
  assert.equal(after.tools.length, expectedToolCount);
  const closed = await fetch(url,{method:'POST',headers:{
    'content-type':'application/json','mcp-session-id':oldId},
    body:JSON.stringify({jsonrpc:'2.0',id:8,method:'tools/list',params:{}})});
  assert.equal(closed.status,404);
  await b.transport.terminateSession();
  await b.client.close();
  await waitForExit(be.structuredContent.process.pid);
  const done = await (await fetch(healthUrl)).json();
  assert.equal(done.sessions,0);
  console.log('PASS: two real SDK clients, 30 tools each, concurrent calls, distinct sessions, capacity, cleanup and isolation');
} catch (error) {
  console.error('FAIL: '+error.stack);
  process.exitCode = 1;
} finally {
  for (const {client} of clients) { try { await client.close(); } catch {} }
  bridge.kill();
}
