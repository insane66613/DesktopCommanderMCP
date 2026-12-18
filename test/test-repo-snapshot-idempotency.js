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

  // Reject occupied Windows file symlinks/reparse links even when their
  // destination contains exact, authorized ZIP bytes. The Windows test host
  // must support file symlinks; permission failure is a verification HOLD.
  const fileLink = path.join(base, 'symlink.zip');
  await fs.symlink(concurrent.outputPath, fileLink, 'file');
  const beforeLinkReservations = reserved;
  await assert.rejects(() => createRepoSnapshot({...concurrent, outputPath:fileLink}, reserve), {code:'EEXIST'});
  assert.equal(reserved, beforeLinkReservations, 'symlink rejection must not retain resource tickets');
  assert.equal((await fs.lstat(fileLink)).isSymbolicLink(), true);
  // Reject an output directory junction/symlink before publication.
  const realFolder = path.join(base, 'real-folder');
  const aliasFolder = path.join(base, 'alias-folder');
  await fs.mkdir(realFolder); await fs.symlink(realFolder, aliasFolder, 'junction');
  await assert.rejects(() => createRepoSnapshot({...concurrent, outputPath:path.join(aliasFolder, 'indirect.zip')}, reserve), /parent redirect rejected/);
  assert.equal(reserved, beforeLinkReservations);
  // Measure the actual Windows inode/device facts used to validate handles.
  const handle = await fs.open(concurrent.outputPath,'r');
  try {
    const a = await fs.lstat(concurrent.outputPath), b = await handle.stat();
    assert.ok(a.isFile() && !a.isSymbolicLink());
    assert.equal(a.dev,b.dev); assert.equal(a.ino,b.ino);
    if (process.platform === 'win32') assert.ok(a.ino > 0, 'Windows file identity must not be zero');
  } finally { await handle.close(); }
  // Reject names differently interpreted by Windows or the Python consumer,
  // even before Git checks whether they are committed.
  for (const bad of ['COM¹.txt','LPT².log','e\u0301.txt','control\x7f.txt','.git/config','CON.txt','dir./file','folder ','A/B','A/b']) {
    await assert.rejects(() => createRepoSnapshot({...concurrent,paths:[bad]},reserve), /Unsafe or sensitive|not committed/);
  }
  await assert.rejects(() => createRepoSnapshot({...concurrent,paths:['A','A/b']},reserve), /prefix source path conflict/);
  // Recovery must still enforce source authorization and clean current HEAD.
  await fs.writeFile(path.join(repo,'a.ts'),'dirty');
  await assert.rejects(()=>createRepoSnapshot(concurrent,reserve), /not clean/);
  console.log('PASS: destination-scoped immutable request receipt, exact recovery, conflict/tamper rejection, concurrent publication, no overwrite, reauthorization');
} finally { await fs.rm(base,{recursive:true,force:true}); }
