import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/check-managed-mcp-live.mjs', import.meta.url));
const expectedRoot = process.platform === 'win32' ? 'C:/wave42/expected-release' : '/tmp/wave42-expected-release';
const names = [
  'get_environment_info', 'get_config', 'set_config_value',
  'read_file', 'read_multiple_files', 'write_file', 'receive_file',
  'export_project_file', 'write_pdf', 'create_directory',
  'list_directory', 'move_file', 'start_search',
  'get_more_search_results', 'stop_search', 'list_searches',
  'get_file_info', 'edit_block', 'start_process',
  'read_process_output', 'interact_with_process', 'force_terminate',
  'list_sessions', 'list_processes', 'kill_process', 'get_usage_stats',
  'get_recent_tool_calls', 'give_feedback_to_desktop_commander', 'get_prompts',
];
assert.equal(new Set(names).size, 29);

function makeServer(kind, counters) {
  return http.createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk.toString();
      const message = JSON.parse(body);
      if (message.method === 'notifications/initialized') {
        res.writeHead(202); res.end(); return;
      }
      let result;
      if (message.method === 'initialize') {
        result = { protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'desktop-commander', version: '0.2.52' } };
      } else if (message.method === 'tools/list') {
        counters.listCalls++;
        const entries = kind === 'duplicate'
          ? [...names.slice(0, 4), ...Array(25).fill('read_file')] : names;
        result = { tools: entries.map(name => ({
          name, description: 'isolated fake', inputSchema: { type: 'object', properties: {} },
        })) };
      } else if (message.method === 'tools/call') {
        counters.toolCalls++;
        result = { content: [{ type: 'text', text: 'test only' }],
          structuredContent: { process: { pid: 123,
            cwd: kind === 'wrong-cwd' ? 'C:/unintended-service' : expectedRoot } } };
      } else { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    } catch (error) {
      res.writeHead(500); res.end(String(error));
    }
  });
}

async function runFixture(kind) {
  const counters = { listCalls: 0, toolCalls: 0 };
  const server = makeServer(kind, counters);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp';
  const child = spawn(process.execPath, [script, url], {
    env: { ...process.env, DESKCOMMAND_LIVE_EXPECTED_CWD: expectedRoot },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', data => { output += String(data); });
  child.stderr.on('data', data => { output += String(data); });
  let killed = false;
  const timer = setTimeout(() => { killed = true; child.kill(); }, 12000);
  try {
    const [code] = await once(child, 'close');
    assert.equal(killed, false, kind + ' test timed out: ' + output);
    return { code, output, counters };
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
const valid = await runFixture('valid');
assert.equal(valid.code, 0, 'valid SDK fixture should pass: ' + valid.output);
assert.match(valid.output, /MCP_LIVE_ACCEPTANCE=PASS/);
assert.equal(valid.counters.listCalls, 1);
assert.equal(valid.counters.toolCalls, 1);
const duplicate = await runFixture('duplicate');
assert.notEqual(duplicate.code, 0, 'duplicate tool names must fail');
assert.match(duplicate.output, /tool identity mismatch/);
assert.equal(duplicate.counters.listCalls, 1);
assert.equal(duplicate.counters.toolCalls, 0);
const wrong = await runFixture('wrong-cwd');
assert.notEqual(wrong.code, 0, 'wrong service cwd must fail');
assert.match(wrong.output, /managed process identity mismatch/);
assert.equal(wrong.counters.listCalls, 1);
assert.equal(wrong.counters.toolCalls, 1);
console.log('PASS: canonical unique-tool set and pinned process identity reject false-positive MCP acceptance');
