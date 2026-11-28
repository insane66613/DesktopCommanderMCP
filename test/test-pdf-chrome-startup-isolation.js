/**
 * Chrome for Testing must remain untouched during native MCP initialization.
 * This recovers the valuable startup-side-effect regression without importing
 * obsolete helper modules from the historical lazy-Chrome branch.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createTestEnv } from './helpers/test-env.js';

const fixture = createTestEnv();
const browserRel = process.platform === 'win32'
  ? path.join('chrome-win64', 'chrome.exe')
  : process.platform === 'darwin'
  ? path.join('chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents',
    'MacOS', 'Google Chrome for Testing')
  : path.join('chrome-linux64', 'chrome');

const chromeRoot = path.join(fixture.home, '.claude-server-commander',
  'puppeteer-cache', 'chrome');
const versions = ['test-100.0.0.0', 'test-101.0.0.0'];
for (const version of versions) {
  const browser = path.join(chromeRoot, version, browserRel);
  fs.mkdirSync(path.dirname(browser), {recursive: true});
  fs.writeFileSync(browser, 'inert browser fixture: ' + version);
}
const snapshot = () => versions.map(version => {
  const browser = path.join(chromeRoot, version, browserRel);
  return {version, present: fs.existsSync(browser),
    bytes: fs.existsSync(browser) ? fs.readFileSync(browser, 'utf8') : null};
});
const before = snapshot();
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
  env: fixture.env, stderr: 'pipe',
});
const client = new Client({name:'chrome-startup-isolation',version:'1.0.0'},
  {capabilities:{}});
try {
  await client.connect(transport, {timeout: 30000});
  const tools = (await client.listTools()).tools;
  assert.ok(tools.some(t => t.name === 'write_pdf'),
    'PDF tool must still be discoverable after startup');
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.deepEqual(snapshot(), before,
    'MCP initialize/tools-list unexpectedly deleted or changed cached Chrome builds');
  assert.deepEqual(fs.readdirSync(chromeRoot).sort(), [...versions].sort(),
    'MCP startup unexpectedly pruned cached browser build directories');
  assert.equal(os.homedir().startsWith(fixture.home), false,
    'Parent process must not run under its child test home');
  console.log('PASS: native MCP startup and tool discovery do not acquire or prune cached Chrome');
} finally {
  await client.close().catch(() => {});
  fixture.cleanup();
}
