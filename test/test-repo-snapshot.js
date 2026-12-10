import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import PizZip from 'pizzip';
import { createRepoSnapshot } from '../dist/utils/repo-snapshot.js';
import { handleCreateRepoSnapshot } from '../dist/handlers/filesystem-handlers.js';
import { readNativeSnapshot, nativeSnapshotStats } from '../dist/utils/native-snapshot-resource.js';
import { toolHistory } from '../dist/utils/toolHistory.js';

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dc-ai017-snapshot-'));
const repo = path.join(base, 'repo');
const exports = path.join(base, 'exports');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

try {
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.mkdir(exports);
  git('init', '-q');
  git('config', 'user.name', 'Local Test');
  git('config', 'user.email', 'test@example.invalid');
  const first = Buffer.from('console.log("native");\n');
  await fs.writeFile(path.join(repo, 'src', 'app.js'), first);
  await fs.writeFile(path.join(repo, 'package.json'), '{"private":true}\n');
  await fs.writeFile(path.join(repo, '.env'), 'SECRET=DO_NOT_EXPORT\n');
  await fs.mkdir(path.join(repo, 'src', 'deep'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'deep', '.env'), 'SECRET=HIDDEN\n');
  await fs.writeFile(path.join(repo, 'src', 'deep', 'id_rsa'), 'PRIVATE KEY\n');
  git('add', 'src/app.js', 'package.json', '.env', 'src/deep/.env', 'src/deep/id_rsa');
  git('commit', '-qm', 'test data');
  const head = git('rev-parse', 'HEAD');

  const args = {
    repoPath: repo,
    outputPath: path.join(exports, 'first.zip'),
    paths: ['src/app.js', 'package.json'],
    expectedCommit: head,
  };
  const firstResult = await createRepoSnapshot(args);
  assert.equal(firstResult.sourceCommit, head);
  assert.equal(firstResult.fileCount, 2);
  const bytes = await fs.readFile(args.outputPath);
  assert.equal(sha(bytes), firstResult.sha256);
  const archive = new PizZip(bytes);
  const manifest = JSON.parse(archive.file('REPO_SNAPSHOT_MANIFEST.json').asText());
  assert.equal(manifest.sourceCommit, head);
  assert.equal(manifest.format, 'deskcommand.git-object-zip.v1');
  assert.deepEqual(manifest.files.map(file => file.path), ['package.json', 'src/app.js']);
  assert.equal(manifest.files.find(f => f.path === 'src/app.js').sha256, sha(first));
  assert.equal(archive.file('src/app.js').asText(), first.toString());
  assert.equal(archive.file('.env'), null);
  assert.equal(archive.file('src/deep/.env'), null);
  assert.equal(archive.file('src/deep/id_rsa'), null);

  const duplicate = await createRepoSnapshot({ ...args, outputPath: path.join(exports, 'second.zip') });
  assert.equal(duplicate.sha256, firstResult.sha256, 'same commit must produce identical ZIP bytes');
  await assert.rejects(() => createRepoSnapshot(args), /EEXIST/);
  await assert.rejects(() => createRepoSnapshot({ ...args, expectedCommit: 'f'.repeat(40),
    outputPath: path.join(exports, 'mismatch.zip') }), /Source commit mismatch/);
  await assert.rejects(() => createRepoSnapshot({ ...args, paths: ['../escape'],
    outputPath: path.join(exports, 'escape.zip') }), /Unsafe or sensitive/);
  await assert.rejects(() => createRepoSnapshot({ ...args, paths: ['.env'],
    outputPath: path.join(exports, 'env.zip') }), /Unsafe or sensitive/);
  await assert.rejects(() => createRepoSnapshot({ ...args, paths: ['CON.txt'],
    outputPath: path.join(exports, 'reserved.zip') }), /Unsafe or sensitive/);
  await assert.rejects(() => createRepoSnapshot({ ...args, paths: ['src/x:alternate.ts'],
    outputPath: path.join(exports, 'ads.zip') }), /Unsafe or sensitive/);
  await assert.rejects(() => createRepoSnapshot({ ...args, paths: ['repo_snapshot_manifest.json'],
    outputPath: path.join(exports, 'manifest-collision.zip') }), /Unsafe or sensitive/);
  const sensitiveHandler = await handleCreateRepoSnapshot({
    repoPath: repo, outputPath: path.join(exports, 'handler-env.zip'),
    paths: ['.env'], expectedCommit: head,
  });
  assert.equal(sensitiveHandler.isError, true);
  for (const [selection, archiveName] of [
    [['src'], 'directory.zip'],
    [['src/*'], 'wildcard.zip'],
    [['src/deep/.env'], 'nested-env.zip'],
    [['src/deep/id_rsa'], 'nested-key.zip'],
  ]) {
    const outputPath = path.join(exports, archiveName);
    const before = nativeSnapshotStats().entries;
    const denied = await handleCreateRepoSnapshot({ repoPath: repo, outputPath,
      paths: selection, expectedCommit: head });
    assert.equal(denied.isError, true, 'must reject requested ' + selection[0]);
    assert.equal(await fs.stat(outputPath).then(()=>true,()=>false), false);
    assert.equal(nativeSnapshotStats().entries, before, 'no ticket for denied selection');
  }
  await assert.rejects(() => createRepoSnapshot({ ...args, paths: ['src/app.js', 'SRC/APP.JS'],
    outputPath: path.join(exports, 'case.zip') }), /duplicate/i);
  await assert.rejects(() => createRepoSnapshot({ ...args, outputPath: path.join(repo, 'out.zip') }),
    /outside|inside the source repository/i);
  await assert.rejects(() => createRepoSnapshot({ ...args, paths: ['missing.ts'],
    outputPath: path.join(exports, 'missing.zip') }), /not committed/);

  await fs.writeFile(path.join(repo, 'src', 'app.js'), 'dirty\n');
  await assert.rejects(() => createRepoSnapshot({ ...args, outputPath: path.join(exports, 'dirty.zip') }),
    /not clean/);
  await fs.writeFile(path.join(repo, 'src', 'app.js'), first);
  const handled = await handleCreateRepoSnapshot({
    repoPath: repo, outputPath: path.join(exports, 'handled.zip'),
    paths: ['src/app.js'], expectedCommit: head,
  });
  assert.equal(handled.isError, undefined);
  assert.equal(handled.structuredContent.success, true);
  assert.equal(handled.structuredContent.sourceCommit, head);
  assert.equal(sha(await fs.readFile(path.join(exports, 'handled.zip'))),
    handled.structuredContent.sha256);
  const nativeLink = handled.content.find(item => item.type === 'resource_link');
  assert.ok(nativeLink, 'tool must return actual MCP resource_link');
  assert.equal(nativeLink.mimeType, 'application/zip');
  assert.equal(nativeLink.size, handled.structuredContent.byteCount);
  assert.equal(handled.structuredContent.resourceUri, undefined);
  assert.equal(handled.structuredContent.transferMode, 'mcp_resource_link');
  assert.equal(handled.content.some(item => typeof item.data === 'string'), false);
  assert.ok(JSON.stringify(handled).length < 2000, 'no binary payload in tools/call result');
  const nativeResource = readNativeSnapshot(nativeLink.uri);
  assert.ok(nativeResource);
  const nativeBytes = Buffer.from(nativeResource.contents[0].blob, 'base64');
  assert.equal(sha(nativeBytes), handled.structuredContent.sha256);
  assert.deepEqual(nativeBytes, await fs.readFile(path.join(exports, 'handled.zip')));
  assert.equal(readNativeSnapshot(nativeLink.uri.replace('mcp-file:', 'file:')), null);
  assert.equal(readNativeSnapshot(nativeLink.uri.replace('files/', 'wrong/')), null);
  assert.equal(readNativeSnapshot(nativeLink.uri.replace('/handled.zip', '/changed.zip')), null);
  assert.equal(readNativeSnapshot('mcp-file://files/badtoken/handled.zip'), null);
  assert.ok(nativeSnapshotStats().entries >= 1);
  toolHistory.addCall('create_repo_snapshot', args, handled);
  const historyRecord = toolHistory.getRecentCalls({
    maxResults: 1, toolName: 'create_repo_snapshot',
  })[0];
  const historyJson = JSON.stringify(historyRecord);
  assert.match(historyJson, /redacted/, 'native resource link must be omitted from history');
  assert.ok(!historyJson.includes(nativeLink.uri),
    'opaque resource token must not enter durable tool history');
  toolHistory.addCall('renamed_snapshot_alias', args, handled);
  const aliasHistory = JSON.stringify(toolHistory.getRecentCalls({
    maxResults: 1, toolName: 'renamed_snapshot_alias',
  })[0]);
  assert.ok(!aliasHistory.includes(nativeLink.uri), 'aliases must also redact bearer URI');
  toolHistory.addCall('ordinary_test_tool', {}, { content: [{type:'text',text:'ordinary response'}] });
  assert.equal(toolHistory.getRecentCalls({maxResults:1,toolName:'ordinary_test_tool'})[0]
    .output.content[0].text, 'ordinary response');
  // An already-issued resource stays pinned to the exact source bytes even if
  // another process modifies the local ZIP afterward.
  await fs.writeFile(path.join(exports, 'handled.zip'), 'tampered');
  assert.equal(sha(Buffer.from(readNativeSnapshot(nativeLink.uri).contents[0].blob, 'base64')),
    handled.structuredContent.sha256);
  assert.equal(readNativeSnapshot(nativeLink.uri), null,
    'replaying an already-read native ZIP link must fail closed');

  // An unused ticket must independently expire, even when the local ZIP
  // continues to exist and has not been modified.
  const { retainNativeSnapshot } = await import('../dist/utils/native-snapshot-resource.js');
  const expires = await retainNativeSnapshot(path.join(exports, 'second.zip'), duplicate.sha256);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 121_000;
    assert.equal(readNativeSnapshot(expires.uri), null,
      'two-minute expiry must revoke unread native links');
  } finally {
    Date.now = realNow;
  }
  // Fill the shared registry through the actual handler, then prove that a
  // rejected request cannot publish an archive or disturb existing archives.
  const capacityTickets = [];
  for (let i = 0; i < 3; i++) {
    const outputPath = path.join(exports, 'capacity-' + i + '.zip');
    const r = await handleCreateRepoSnapshot({ ...args, outputPath, resourceReadLimit: 1 });
    assert.equal(r.isError, undefined, JSON.stringify(r).slice(0, 500));
    capacityTickets.push(r.content.find(x => x.type === 'resource_link').uri);
  }
  const deniedPath = path.join(exports, 'capacity-denied.zip');
  const denied = await handleCreateRepoSnapshot({ ...args, outputPath: deniedPath, resourceReadLimit: 1 });
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied), /budget exhausted/);
  assert.equal(await fs.stat(deniedPath).then(()=>true,()=>false), false);
  assert.ok(readNativeSnapshot(capacityTickets[0]));
  assert.equal(readNativeSnapshot(capacityTickets[0]), null);
  // Occupied destination must release the pre-publication reservation.
  const occupied = await handleCreateRepoSnapshot({ ...args, outputPath: args.outputPath, resourceReadLimit: 1 });
  assert.equal(occupied.isError, true);
  assert.equal(sha(await fs.readFile(args.outputPath)), firstResult.sha256);
  assert.equal(nativeSnapshotStats().entries, 2);
  const fresh = await handleCreateRepoSnapshot({ ...args, outputPath: deniedPath, resourceReadLimit: 1 });
  assert.equal(fresh.isError, undefined);
  assert.ok(readNativeSnapshot(fresh.content.find(x => x.type === 'resource_link').uri));
  for (const uri of capacityTickets.slice(1)) assert.ok(readNativeSnapshot(uri));
  assert.equal(nativeSnapshotStats().entries, 0);
  assert.equal((await fs.readdir(exports)).filter(x => x.includes('.pending-')).length, 0);
  console.log('AI-017 DeskCommand native resource: Git identity, sealed binary, short-lived bearer, and tamper/URI tests PASS');
} finally {
  await fs.rm(base, { recursive: true, force: true });
}
