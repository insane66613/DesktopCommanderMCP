import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectRepoIdentity, stageRepoPatch } from '../dist/utils/repo-coding-transaction.js';

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'deskcommand-transaction-'));
const repo = path.join(base, 'repo');
const staged = path.join(base, 'stage-verified');
const patchPath = path.join(base, 'authorized.patch');
const source = path.join(repo, 'src', 'main.ts');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

try {
  await fs.mkdir(path.dirname(source), { recursive: true });
  git('init', '-q');
  git('config', 'user.name', 'Local Test');
  git('config', 'user.email', 'test@example.invalid');
  await fs.writeFile(source, 'export const answer = 1;\n');
  git('add', 'src/main.ts');
  git('commit', '-qm', 'initial source');
  const identity = await inspectRepoIdentity(repo);
  assert.equal(identity.clean, true);
  assert.equal(identity.repoPath, await fs.realpath(repo));
  assert.ok(identity.commit.length >= 40);
  assert.equal(identity.linkedWorktree, false);

  await fs.writeFile(source, 'export const answer = 2;\n');
  const patch = execFileSync('git', ['-C', repo, 'diff', '--', 'src/main.ts']);
  await fs.writeFile(patchPath, patch);
  git('restore', '--', 'src/main.ts');
  const request = {
    repoPath: repo, patchPath, stagingPath: staged,
    expectedCommit: identity.commit, expectedBranch: identity.branch,
    expectedPatchSha256: sha256(patch), allowedPaths: ['src/main.ts'],
  };
  await assert.rejects(() => stageRepoPatch({ ...request,
    expectedCommit: 'f'.repeat(40) }), /commit mismatch/);
  await assert.rejects(() => stageRepoPatch({ ...request,
    expectedBranch: 'another-branch' }), /branch mismatch/);
  await assert.rejects(() => stageRepoPatch({ ...request,
    expectedPatchSha256: 'f'.repeat(64) }), /SHA-256 mismatch/);
  await assert.rejects(() => stageRepoPatch({ ...request,
    allowedPaths: ['src/other.ts'] }), /allowedPaths/);
  await assert.rejects(() => stageRepoPatch({ ...request,
    stagingPath: path.join(repo, 'unsafe-stage') }), /overlaps/);
  assert.equal((await fs.stat(staged).catch(() => null)), null);
  const result = await stageRepoPatch(request);
  assert.equal(result.success, true);
  assert.equal(result.published, false);
  assert.equal(result.stagedCommit, identity.commit);
  assert.deepEqual(result.changedPaths, ['src/main.ts']);
  assert.equal((await fs.readFile(source, 'utf8')).replaceAll('\r\n', '\n'), 'export const answer = 1;\n');
  assert.equal((await fs.readFile(path.join(staged, 'src/main.ts'), 'utf8')).replaceAll('\r\n', '\n'),
    'export const answer = 2;\n');
  assert.deepEqual(execFileSync('git', ['-C', staged, 'diff', '--cached', '--name-only'],
    { encoding: 'utf8' }).trim(), 'src/main.ts');
  assert.equal((await inspectRepoIdentity(repo)).clean, true);
  await assert.rejects(() => stageRepoPatch(request), /already exists/);

  await fs.writeFile(source, 'uncommitted changes\n');
  await assert.rejects(() => stageRepoPatch({ ...request,
    stagingPath: path.join(base, 'stage-dirty') }), /dirty/);
  git('restore', '--', 'src/main.ts');
  const unsafePatch = Buffer.from(patch.toString('utf8').replaceAll('src/main.ts', '../escape.ts'));
  await fs.writeFile(patchPath, unsafePatch);
  await assert.rejects(() => stageRepoPatch({ ...request,
    stagingPath: path.join(base, 'stage-escape'),
    expectedPatchSha256: sha256(unsafePatch),
    allowedPaths: ['../escape.ts'] }), /safe|allowed/i);
  console.log('PASS repo coding transaction: identity, commit, branch, SHA, paths, staged diff, source isolation, dirty-state rejection');
} finally {
  // Only fixture-owned, uniquely generated test directories are removed.
  await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
