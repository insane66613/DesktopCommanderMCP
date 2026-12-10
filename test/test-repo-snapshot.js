import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import PizZip from 'pizzip';
import { createRepoSnapshot } from '../dist/utils/repo-snapshot.js';
import { handleCreateRepoSnapshot } from '../dist/handlers/filesystem-handlers.js';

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
  git('add', 'src/app.js', 'package.json', '.env');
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
  console.log('AI-017 DeskCommand snapshot: 13 security, Git identity, and ZIP integrity checks passed');
} finally {
  await fs.rm(base, { recursive: true, force: true });
}
