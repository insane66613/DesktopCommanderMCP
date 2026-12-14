import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import PizZip from 'pizzip';
import { createRepoSnapshot } from '../dist/utils/repo-snapshot.js';

if (process.argv[2] === '--recover') {
  console.log(JSON.stringify(await createRepoSnapshot(JSON.parse(process.argv[3]))));
  process.exit(0);
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dc-snapshot-idempotency-'));
const repo = path.join(base, 'repo');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
try {
  await fs.mkdir(repo);
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  await fs.writeFile(path.join(repo, 'a.ts'), 'const a = 1;\n');
  await fs.writeFile(path.join(repo, 'b.ts'), 'const b = 2;\n');
  git('add', '.'); git('commit', '-qm', 'fixture');
  const args = { repoPath: repo, outputPath: path.join(base, 'first.zip'), paths: ['a.ts', 'b.ts'], expectedCommit: git('rev-parse','HEAD'), idempotencyKey: 'a'.repeat(64) };
  let reserved = 0, released = 0;
  const reserve = () => { reserved++; return () => { released++; }; };
  const first = await createRepoSnapshot(args, reserve);
  assert.equal(first.publicationState, 'published');
  const original = await fs.readFile(args.outputPath);
  const before = await fs.stat(args.outputPath);
  const manifest = JSON.parse(new PizZip(original).file('REPO_SNAPSHOT_MANIFEST.json').asText());
  assert.equal(manifest.requestFingerprint, first.requestFingerprint);
  assert.ok(!JSON.stringify(manifest).includes(args.idempotencyKey));
  const retry = await createRepoSnapshot({...args, paths: ['b.ts','a.ts']}, reserve);
  assert.equal(retry.publicationState, 'recovered'); assert.equal(retry.sha256, first.sha256);
  assert.equal(retry.requestFingerprint, first.requestFingerprint);
  assert.equal((await fs.stat(args.outputPath)).mtimeMs, before.mtimeMs);
  assert.equal(reserved, 2);
  const restarted = JSON.parse(execFileSync(process.execPath, [process.argv[1], '--recover', JSON.stringify(args)], { encoding: 'utf8' }));
  assert.equal(restarted.publicationState, 'recovered'); assert.equal(restarted.sha256, first.sha256);
  await assert.rejects(() => createRepoSnapshot(args, () => { throw new Error('resource budget exhausted'); }), /resource budget exhausted/);
  assert.deepEqual(await fs.readFile(args.outputPath), original);
  await assert.rejects(() => createRepoSnapshot({...args, idempotencyKey: 'b'.repeat(64)}, reserve), {code:'EEXIST'});
  await assert.rejects(() => createRepoSnapshot({...args, paths: ['a.ts']}, reserve), {code:'EEXIST'});
  await assert.rejects(() => createRepoSnapshot({...args, idempotencyKey: undefined}, reserve), {code:'EEXIST'});
  await assert.rejects(() => createRepoSnapshot({...args, expectedCommit: undefined}), /exact expectedCommit/);
  await assert.rejects(() => createRepoSnapshot({...args, idempotencyKey: 'bad'}), /hex key/);
  assert.equal(reserved, 2);
  const tampered = Buffer.from(original); tampered[0] ^= 1; await fs.writeFile(args.outputPath, tampered);
  await assert.rejects(() => createRepoSnapshot(args, reserve), {code:'EEXIST'});
  assert.deepEqual(await fs.readFile(args.outputPath), tampered);
  // New destination is a different scope. Concurrent requests may recover, but only one publishes.
  const concurrent = {...args, outputPath: path.join(base, 'race.zip')};
  const results = await Promise.all([createRepoSnapshot(concurrent,reserve),createRepoSnapshot(concurrent,reserve)]);
  assert.deepEqual(results.map(r=>r.publicationState).sort(), ['published','recovered']);
  assert.equal(results[0].sha256, results[1].sha256);
  assert.notEqual(results[0].requestFingerprint, first.requestFingerprint);
  assert.equal(reserved - released, 4);
  assert.equal((await fs.readdir(base)).filter(n=>n.includes('.pending-')).length, 0);
  // An occupied symlink must never be recovered, even when its destination contains exact bytes.
  if(process.platform !== 'win32') {
    const actual = concurrent.outputPath;
    await fs.rename(actual, actual+'.saved'); await fs.symlink(actual+'.saved',actual);
    await assert.rejects(()=>createRepoSnapshot(concurrent,reserve), {code:'EEXIST'});
  }
  // Recovery must still enforce source authorization and clean current HEAD.
  await fs.writeFile(path.join(repo,'a.ts'),'dirty');
  await assert.rejects(()=>createRepoSnapshot(concurrent,reserve), /not clean/);
  console.log('PASS: destination-scoped immutable request receipt, exact recovery, conflict/tamper rejection, concurrent publication, no overwrite, reauthorization');
} finally { await fs.rm(base,{recursive:true,force:true}); }
