#!/usr/bin/env node
// Deterministic fake stdio MCP process for HTTP lifecycle and correlation tests.
import { createInterface } from 'node:readline';
const lines = createInterface({input:process.stdin});
const send = payload => { try { process.stdout.write(JSON.stringify(payload) + '\n'); } catch {} };
lines.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || !Object.hasOwn(message,'id') || typeof message.method !== 'string') return;
  if (message.method === 'initialize') {
    return send({jsonrpc:'2.0',id:message.id,result:{protocolVersion:'2025-03-26',
      capabilities:{tools:{listChanged:false}},serverInfo:{name:'fake-mcp',version:'1.0'}}});
  }
  if (message.params?.injectBackendRequest) {
    send({jsonrpc:'2.0',id:message.id,method:'sampling/createMessage',params:{}});
  }
  const delayMs = Number(message.params?.delayMs || 0);
  setTimeout(() => send({jsonrpc:'2.0',id:message.id,
    result:{method:message.method,pid:process.pid,marker:message.params?.marker || ''}}),
    Math.min(5000,Math.max(0,delayMs)));
});
process.stdin.on('end', () => {
  // Preserve a closing process long enough to expose premature capacity release.
  setTimeout(() => process.exit(0), 5000);
});
