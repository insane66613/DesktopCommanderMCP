import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRepoSnapshot } from '../dist/utils/repo-snapshot.js';

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dc-snapshot-recovery-'));
const repo = path.join(base, 'repo');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
const hash = b => createHash('sha256').update(b).digest('hex');
try {
  await fs.mkdir(repo);
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  await fs.writeFile(path.join(repo, 'source.ts'), 'export const n = 42;\n');
  await fs.writeFile(path.join(repo, 'other.ts'), 'export const n = 43;\n');
  git('add', '.'); git('commit', '-qm', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  const args = { repoPath: repo, outputPath: path.join(base, 'snapshot.zip'), paths: ['source.ts'], expectedCommit: commit };
  let reserved = 0, released = 0;
  const reserve = () => { reserved++; return () => { released++; }; };
  const initial = await createRepoSnapshot(args, reserve);
  assert.equal(reserved, 1);
  const original = await fs.readFile(args.outputPath);
  const verifyCollision = error => {
    assert.equal(error.code, 'EEXIST');
    assert.match(error.message, /Existing bytes are UNVERIFIED/);
    assert.match(error.message, /stage_binary_artifact/);
    assert.match(error.message, /do not replay snapshot creation/);
    assert.ok(error.message.includes(`sha256=${initial.sha256}`));
    assert.ok(error.message.includes(`byteCount=${initial.byteCount}`));
    assert.ok(error.message.includes(`sourceCommit=${commit}`));
    return true;
  };
  await assert.rejects(() => createRepoSnapshot(args, reserve), verifyCollision);
  assert.equal(reserved, 1, 'known collision must not reserve another ticket');
  assert.deepEqual(await fs.readFile(args.outputPath), original);
  const foreign = Buffer.from('foreign data');
  await fs.writeFile(args.outputPath, foreign);
  await assert.rejects(() => createRepoSnapshot(args, reserve), verifyCollision);
  assert.deepEqual(await fs.readFile(args.outputPath), foreign, 'conflicting destination is never modified');
  await assert.rejects(() => createRepoSnapshot({ ...args, paths: ['other.ts'] }), e => {
    assert.equal(e.code, 'EEXIST');
    assert.ok(!e.message.includes(`sha256=${initial.sha256}`));
    return true;
  });
  // Concurrent publication of the same output: exactly one winner, no corruption.
  const concurrent = { ...args, outputPath: path.join(base, 'race.zip') };
  const startReserved = reserved, startReleased = released;
  const results = await Promise.allSettled([createRepoSnapshot(concurrent, reserve), createRepoSnapshot(concurrent, reserve)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  verifyCollision(results.find(r => r.status === 'rejected').reason);
  assert.equal(reserved - startReserved - (released - startReleased), 1, 'only winner retains reservation');
  assert.equal(hash(await fs.readFile(concurrent.outputPath)), initial.sha256);
  assert.equal((await fs.readdir(base)).filter(n => n.includes('.pending-')).length, 0);
  // Reject Windows aliases before any publication, regardless of execution host.
  for (const name of ['source.ts.', 'source.ts ', 'folder./source.ts']) {
    await assert.rejects(() => createRepoSnapshot({ ...args, paths: [name] }), /Unsafe or sensitive/);
  }
  // An occupied path can be a dangling symlink. Never follow it or create its target.
  if (process.platform !== 'win32') {
    const symlink = path.join(base, 'link.zip'), missing = path.join(base, 'missing.zip');
    await fs.symlink(missing, symlink);
    await assert.rejects(() => createRepoSnapshot({ ...args, outputPath: symlink }, reserve), verifyCollision);
    assert.equal(await fs.readlink(symlink), missing);
    await assert.rejects(() => fs.stat(missing), { code: 'ENOENT' });
  }
  console.log('PASS: same and conflicting retries, candidate-only recovery identity, reservation accounting, concurrent publication, no overwrite, no leftover pending files, path aliases, symlink');
} finally { await fs.rm(base, { recursive: true, force: true }); }
