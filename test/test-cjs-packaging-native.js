// Verifies current source can form a CommonJS MCP entry point for a future SEA.
// It uses external npm dependencies: it does NOT claim a standalone executable.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createTestEnv } from './helpers/test-env.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const outfile = path.join(root, 'dist', 'sea-cjs-test-' + process.pid + '.cjs');
const env = createTestEnv();
let client;
let childPid;
try {
  await build({
    entryPoints: [path.join(root, 'src', 'index.ts')],
    bundle: true, platform: 'node', target: 'node22',
    packages: 'external', format: 'cjs', outfile,
    define: { 'import.meta.url': '__bundledModuleUrl' },
    banner: { js: 'globalThis.__DESKCOMMAND_BUNDLED_MCP__ = true; const __bundledModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
    logLevel: 'error',
  });
  client = new Client({name: 'cjs-compat-regression',version:'1.0'}, {capabilities:{}});
  const transport = new StdioClientTransport({
    command: process.execPath, args: [outfile], env: env.env, stderr: 'pipe',
  });
  await client.connect(transport, {timeout: 20000});
  childPid = transport.pid;
  const tools = (await client.listTools()).tools;
  assert.ok(tools.some(tool => tool.name === 'get_environment_info'));
  assert.ok(tools.some(tool => tool.name === 'read_file'));
  const result = await client.callTool({name:'get_environment_info',arguments:{}});
  assert.equal(result.isError, undefined);
  const payload = JSON.parse(result.content.find(item => item.type === 'text').text);
  assert.equal(typeof payload.system.platform, 'string');
  const { VERSION } = await import('../dist/version.js');
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(VERSION, pkg.version, 'the generated version module must resolve');
  await assert.rejects(fs.stat(path.join(env.home, '.desktop-commander-device')),
    { code: 'ENOENT' }, 'bundled MCP must not start the remote device');
  console.log('PASS CommonJS MCP startup, version, dormant remote and tool invocation');
} finally {
  try {
    if (client) {
      let timeout;
      try {
        await Promise.race([
          client.close(),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('MCP client close timeout')), 4000);
          }),
        ]);
        if (childPid) {
          assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' },
            'MCP child must exit after client.close');
        }
      } finally {
        clearTimeout(timeout);
      }
    }
  } finally {
    await fs.rm(outfile, { force: true });
    env.cleanup();
  }
}
