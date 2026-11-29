import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createTestEnv } from './helpers/test-env.js';
import { runIfMain } from './helpers/run-if-main.js';
export default async function runTests() {
  const fixture = createTestEnv();
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))], env: fixture.env, stderr: 'pipe' });
  const client = new Client({name:'pdf-lazy-native',version:'1.0.0'}, {capabilities:{}});
  try {
    await client.connect(transport, {timeout:30000});
    const sample = path.resolve('test/samples/01_sample_simple.pdf');
    const result = await client.callTool({name:'read_file',arguments:{path:sample,offset:0,length:1}}, undefined, {timeout:30000});
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.ok(result.content?.some(x => x.type === 'text' && x.text.length > 20), 'PDF first read should return text');
    console.log('PASS: native MCP first-use PDF read after lazy module initialization');
    return true;
  } finally { await client.close().catch(()=>{}); fixture.cleanup(); }
}
runIfMain(import.meta.url, runTests);
