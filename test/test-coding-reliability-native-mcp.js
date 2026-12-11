import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = await mkdtemp(path.join(os.tmpdir(), 'dc-native-reliability-'));
const repo = path.join(base, 'repo');
const patchPath = path.join(base, 'fix.patch');
const logPath = path.join(base, 'tests.log');
const stage = path.join(base, 'staged');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
let client;

try {
  await mkdir(path.join(repo, 'src'), { recursive: true });
  git('init', '-q');
  git('config', 'user.name', 'Local Test');
  git('config', 'user.email', 'test@example.invalid');
  const src = path.join(repo, 'src', 'case.ts');
  await writeFile(src, 'const answer = 1;\n');
  git('add', 'src/case.ts');
  git('commit', '-qm', 'source');
  const commit = git('rev-parse', 'HEAD');
  const branch = git('symbolic-ref', '--short', 'HEAD');
  await writeFile(src, 'const answer = 2;\n');
  const patch = execFileSync('git', ['-C', repo, 'diff', '--', 'src/case.ts']);
  await writeFile(patchPath, patch);
  git('restore', '--', 'src/case.ts');
  await writeFile(logPath, 'TAP version 13\n# pass 5\n# fail 0\n# skipped 1\n');
  client = new Client({ name: 'dc-reliability-native-mcp', version: '1.0.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(here, '../dist/index.js')],
    env: { ...process.env, DC_TELEMETRY_ENABLED: 'false' }, stderr: 'pipe',
  });
  await client.connect(transport);
  const listed = await client.listTools();
  assert.equal(listed.tools.length, 40, 'MCP release inventory must include session-local evidence paging and existing tools');
  assert.ok(listed.tools.some(t => t.name === 'query_context_index'),
    'Native MCP context query tool must be discoverable');
  for (const name of ['inspect_repo_identity', 'stage_repo_patch', 'inspect_source_batch',
    'summarize_test_log', 'get_coding_efficiency',
    'stage_binary_artifact', 'get_binary_artifact_chunk', 'close_binary_artifact']) {
    const tool = listed.tools.find(t => t.name === name);
    assert.ok(tool, 'Missing native MCP tool: ' + name);
    assert.equal(tool.inputSchema?.type, 'object');
    assert.equal(tool.outputSchema?.type, 'object');
    if (name === 'stage_repo_patch') {
      assert.equal(tool.outputSchema.properties?.success?.const, true);
      assert.equal(tool.outputSchema.properties?.published?.const, false);
    }
  }
  const identity = await client.callTool({ name: 'inspect_repo_identity',
    arguments: { repoPath: repo } });
  assert.equal(identity.isError, undefined);
  assert.equal(identity.structuredContent.commit, commit);
  const inspected = await client.callTool({ name: 'inspect_source_batch', arguments: {
    repoPath: repo, expectedCommit: commit,
    requests: [{ path: 'src/case.ts', startLine: 1, endLine: 1 }],
  } });
  assert.equal(inspected.isError, undefined);
  assert.equal(inspected.structuredContent.files[0].content.trim(), 'const answer = 1;');
  const compact = await client.callTool({ name: 'inspect_source_batch', arguments: {
    repoPath: repo, expectedCommit: commit, responseMode: 'compact',
    requests: [{ path: 'src/case.ts', startLine: 1, endLine: 1 }]
  } });
  assert.equal(compact.isError, undefined);
  assert.equal(compact.structuredContent.files[0].content.trim(), 'const answer = 1;');
  assert.ok(!compact.content[0].text.includes('const answer = 1;'));
  const omitted = await client.callTool({ name: 'inspect_source_batch', arguments: {
    repoPath: repo, expectedCommit: commit, responseMode: 'compact',
    requests: [{ path: 'src/case.ts', startLine: 1, endLine: 1,
      knownSelectedSha256: compact.structuredContent.files[0].selectedSha256 }]
  } });
  assert.equal(omitted.isError, undefined);
  assert.equal(omitted.structuredContent.files[0].contentOmitted, true);
  assert.equal(omitted.structuredContent.returnedBytes, 0);
  const tests = await client.callTool({ name: 'summarize_test_log',
    arguments: { path: logPath, exitCode: 0 } });
  assert.equal(tests.isError, undefined);
  assert.equal(tests.structuredContent.passed, 5);
  const staged = await client.callTool({ name: 'stage_repo_patch', arguments: {
    repoPath: repo, patchPath, stagingPath: stage,
    expectedCommit: commit, expectedBranch: branch,
    expectedPatchSha256: sha256(patch), allowedPaths: ['src/case.ts'],
  } });
  assert.equal(staged.isError, undefined,
    'staging error: ' + JSON.stringify(staged).slice(0, 1200));
  assert.equal(staged.structuredContent.published, false);
  assert.equal((await readFile(src, 'utf8')).replaceAll('\r\n', '\n'), 'const answer = 1;\n');
  const efficiency = await client.callTool({ name: 'get_coding_efficiency',
    arguments: { maxResults: 10 } });
  assert.equal(efficiency.isError, undefined, JSON.stringify(efficiency).slice(0, 1800));
  assert.equal(efficiency.structuredContent.success, true);
  console.log('PASS native MCP tools/list and calls for identity, Git source slices, test summary, commit-bound staging, efficiency metrics');
} finally {
  if (client) await client.close();
  await rm(base, { recursive: true, force: true });
}
