import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const sha256 = b => createHash('sha256').update(b).digest('hex');
const here = path.dirname(fileURLToPath(import.meta.url));
const base = await mkdtemp(path.join(os.tmpdir(), 'dc-ai017-native-mcp-'));
const repo = path.join(base, 'repo');
const out = path.join(base, 'snapshot.zip');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const bytes = Buffer.from('export const safe = "native";\n');
let client;

try {
  await mkdir(path.join(repo, 'src'), { recursive: true });
  git('init', '-q');
  git('config', 'user.name', 'Native Test');
  git('config', 'user.email', 'native-test@example.invalid');
  await writeFile(path.join(repo, 'src', 'a.ts'), bytes);
  git('add', 'src/a.ts');
  git('commit', '-qm', 'safe fixture');
  const commit = git('rev-parse', 'HEAD');
  client = new Client({ name: 'ai017-native-acceptance', version: '1.0.0' },
    { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(here, '../dist/index.js')],
    env: { ...process.env, DC_TELEMETRY_ENABLED: 'false' },
    stderr: 'pipe',
  });
  await client.connect(transport);
  const tools = await client.listTools();
  const snapshotTool = tools.tools.find(t => t.name === 'create_repo_snapshot');
  assert.ok(snapshotTool, 'repository ZIP tool must be discoverable');
  assert.equal(snapshotTool.outputSchema?.type, 'object');
  assert.deepEqual(snapshotTool.outputSchema.required, [
    'filePath', 'sha256', 'byteCount', 'sourceCommit', 'fileCount',
    'manifestName', 'transferMode', 'success',
  ]);
  const result = await client.callTool({
    name: 'create_repo_snapshot',
    arguments: { repoPath: repo, outputPath: out, paths: ['src/a.ts'], expectedCommit: commit },
  });
  assert.equal(result.isError, undefined);
  const resource = result.content.find(item => item.type === 'resource_link');
  assert.ok(resource, 'MCP tool must emit a native resource_link');
  assert.equal(resource.mimeType, 'application/zip');
  assert.equal(result.structuredContent.transferMode, 'mcp_resource_link');
  assert.equal(result.structuredContent.sha256.length, 64);
  for (const field of snapshotTool.outputSchema.required) {
    assert.ok(Object.hasOwn(result.structuredContent, field),
      `native snapshot missing declared outputSchema field ${field}`);
  }
  assert.equal(result.structuredContent.fileCount, 1);
  assert.equal(result.structuredContent.sourceCommit, commit);
  assert.equal(result.structuredContent.manifestName, 'REPO_SNAPSHOT_MANIFEST.json');
  assert.equal(result.structuredContent.success, true);
  assert.equal(result.structuredContent.resourceUri, undefined,
    'model-visible structured content must not duplicate opaque bearer URI');
  assert.equal(result.content.some(item => item.type === 'image' || item.type === 'resource'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4096, 'no ZIP bytes in model tool response');

  const read = await client.readResource({ uri: resource.uri });
  assert.equal(read.contents.length, 1);
  assert.equal(read.contents[0].mimeType, 'application/zip');
  const nativeBytes = Buffer.from(read.contents[0].blob, 'base64');
  assert.equal(nativeBytes.length, resource.size);
  assert.equal(sha256(nativeBytes), result.structuredContent.sha256);
  assert.ok(nativeBytes.subarray(0, 2).equals(Buffer.from('PK')));

  // Pin bytes: mutations to local archive cannot change a previously issued
  // resource or hijack an existing ChatGPT sandbox import.
  await writeFile(out, 'attacker replaced on-disk ZIP');
  const reread = await client.readResource({ uri: resource.uri });
  assert.equal(sha256(Buffer.from(reread.contents[0].blob, 'base64')),
    result.structuredContent.sha256);

  await assert.rejects(() => client.readResource({
    uri: resource.uri.replace('mcp-file:', 'file:'),
  }));
  console.log('PASS: native MCP initialize, tools/list, create_repo_snapshot, resource_link, resources/read, SHA-256, sealed-resource tamper controls. No Base64 tools/call payload.');
} finally {
  if (client) await client.close();
  await rm(base, { recursive: true, force: true });
}
