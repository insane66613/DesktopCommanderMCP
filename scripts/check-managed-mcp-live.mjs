#!/usr/bin/env node
/** Read-only native MCP smoke check for the two managed DeskCommand ports.
 * Usage: node scripts/check-managed-mcp-live.mjs [http://host:port/mcp ...]
 * It never starts, restarts, stops or configures a production service.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const endpoints = process.argv.slice(2);
const targets = endpoints.length > 0 ? endpoints : [
  'http://127.0.0.1:3020/mcp', 'http://127.0.0.1:3022/mcp',
];
const requiredTools = ['get_environment_info', 'read_file', 'edit_block', 'get_config'];
let failures = 0;
for (const endpoint of targets) {
  const client = new Client({ name: 'deskcommand-managed-live-check', version: '1.0.0' },
    { capabilities: {} });
  try {
    const transport = new StreamableHTTPClientTransport(new URL(endpoint));
    await client.connect(transport, { timeout: 15000 });
    const tools = await client.listTools(undefined, { timeout: 15000 });
    const names = new Set(tools.tools.map(tool => tool.name));
    const missing = requiredTools.filter(name => !names.has(name));
    if (missing.length || tools.tools.length < 29) {
      throw new Error(`tool discovery incomplete: count=${tools.tools.length} missing=${missing.join(',')}`);
    }
    const environment = await client.callTool({
      name: 'get_environment_info', arguments: {},
    }, undefined, { timeout: 15000 });
    if (environment.isError || !environment.structuredContent?.process?.pid) {
      throw new Error('get_environment_info did not return a successful process identity');
    }
    console.log(`PASS ${endpoint}: tools=${tools.tools.length} pid=${environment.structuredContent.process.pid}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${endpoint}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await client.close().catch(() => {});
  }
}
console.log(`MCP_LIVE_ACCEPTANCE=${failures === 0 ? 'PASS' : 'FAIL'}`);
if (failures) process.exitCode = 1;
