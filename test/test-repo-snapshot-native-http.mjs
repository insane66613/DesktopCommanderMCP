import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = await mkdtemp(path.join(os.tmpdir(), 'dc-ai017-mcp-http-'));
const repo = path.join(tmp, 'repo');
const out = path.join(tmp, 'export.zip');
const source = Buffer.from('export default "native-http";\n');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
let bridge;
let session;
let address;
try {
  await mkdir(repo, { recursive: true });
  git('init', '-q');
  git('config', 'user.name', 'Native HTTP Test');
  git('config', 'user.email', 'test@example.invalid');
  await writeFile(path.join(repo, 'source.ts'), source);
  git('add', 'source.ts');
  git('commit', '-qm', 'fixture');
  const expectedCommit = git('rev-parse', 'HEAD');
  bridge = spawn(process.execPath, [path.join(root, 'dist', 'http-mcp-bridge.mjs')], {
    cwd: root,
    env: { ...process.env, DESKCOMMAND_HTTP_PORT: '0', DESKCOMMAND_HTTP_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let startupTimer;
  const ready = await Promise.race([
    new Promise((resolve, reject) => {
      createInterface({ input: bridge.stdout }).on('line', line => {
        if (line.startsWith('MCP_HTTP_READY=')) {
          try { resolve(JSON.parse(line.slice('MCP_HTTP_READY='.length))); } catch (e) { reject(e); }
        }
      });
      bridge.once('exit', code => reject(new Error('Bridge terminated: ' + code)));
      bridge.once('error', reject);
    }),
    new Promise((_, reject) => {
      startupTimer = setTimeout(() => reject(new Error('HTTP bridge startup timeout')), 12000);
    }),
  ]);
  clearTimeout(startupTimer);
  address = 'http://127.0.0.1:' + ready.port + '/mcp';
  let nextId = 1;
  async function mcp(method, params = {}, notification = false) {
    const message = { jsonrpc: '2.0', ...(!notification && { id: nextId++ }), method, params };
    const response = await fetch(address, {
      method: 'POST', headers: {
        'content-type': 'application/json',
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(15000),
    });
    if (method === 'initialize') session = response.headers.get('mcp-session-id');
    if (notification) { assert.equal(response.status, 202); return null; }
    assert.equal(response.status, 200, 'HTTP ' + method + ' should succeed');
    const data = await response.json();
    if (data.error) throw new Error(method + ': ' + JSON.stringify(data.error));
    return data.result;
  }
  const initialized = await mcp('initialize', {
    protocolVersion: '2025-03-26', capabilities: {},
    clientInfo: { name: 'ai017-native-http-test', version: '1.0.0' },
  });
  assert.ok(initialized.capabilities.resources);
  assert.ok(session);
  await mcp('notifications/initialized', {}, true);
  const list = await mcp('tools/list', {});
  assert.ok(list.tools.some(t => t.name === 'create_repo_snapshot'));
  const result = await mcp('tools/call', {
    name: 'create_repo_snapshot',
    arguments: { repoPath: repo, outputPath: out, paths: ['source.ts'], expectedCommit },
  });
  assert.equal(result.isError, undefined);
  const link = result.content.find(x => x.type === 'resource_link');
  assert.ok(link && link.uri.startsWith('mcp-file://files/'));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4000);
  const native = await mcp('resources/read', { uri: link.uri });
  const decoded = Buffer.from(native.contents[0].blob, 'base64');
  assert.equal(sha(decoded), result.structuredContent.sha256);
  assert.equal(decoded.length, link.size);
  assert.ok(decoded.subarray(0, 2).equals(Buffer.from('PK')));
  const deleted = await fetch(address, { method: 'DELETE', headers: { 'mcp-session-id': session } });
  assert.equal(deleted.status, 200);
  session = null;
  console.log('PASS: isolated native HTTP MCP initialize/list/call -> resource_link -> resources/read, exact SHA-256, no model-context Base64');
} finally {
  if (bridge && !bridge.killed) bridge.kill();
  await rm(tmp, { recursive: true, force: true });
}
