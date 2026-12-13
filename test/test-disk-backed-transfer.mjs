import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, unlink, readFile, symlink, rm, mkdir, utimes, stat, readdir } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  stageBinaryArtifact, getBinaryArtifactChunk, closeBinaryArtifact,
  binaryTransferStats, CHUNK_BYTES, MAX_ARTIFACT_BYTES,
} from '../dist/utils/disk-backed-transfer.js';
import { readNativeSnapshot, nativeSnapshotStats, retainNativeSnapshotBytes, releaseNativeSnapshot } from '../dist/utils/native-snapshot-resource.js';
import { privateArtifactSpoolRoot, reapAbandonedBinarySpools, ORPHAN_GRACE_MS } from '../dist/utils/private-artifact-spool.js';

const sha = b => createHash('sha256').update(b).digest('hex');
const folder = await mkdtemp(path.join(tmpdir(), 'dc-test-chunks-'));
const source = path.join(folder,'nonsecret-test.tar');
try {
  const bytes = randomBytes(CHUNK_BYTES * 2 + 37);
  await writeFile(source, bytes);
  const digest = sha(bytes);
  test('RED/GREEN: stage exact source and resume chunks in arbitrary order with verified bytes', async () => {
    const m = await stageBinaryArtifact({ sourcePath: source, expectedSha256:digest, expectedByteCount:bytes.length });
    const aboveLegacyCeiling = Buffer.alloc(16 * 1024 * 1024 + 1);
    assert.throws(() => retainNativeSnapshotBytes('legacy-large.zip', aboveLegacyCeiling, sha(aboveLegacyCeiling)), /16 MiB/);
    assert.equal(m.sha256,digest);
    assert.equal(m.chunkCount,3);
    assert.equal(m.byteCount,bytes.length);
    assert.equal(binaryTransferStats().reservedBytes,bytes.length);
    const result=Buffer.allocUnsafe(bytes.length);
    for (const index of [2,0,1]) {
      const ch=await getBinaryArtifactChunk({transferId:m.transferId,chunkIndex:index});
      assert.equal(ch.chunkOffset,index*CHUNK_BYTES);
      assert.equal(ch.resource.mimeType,'application/octet-stream');
      const native=readNativeSnapshot(ch.resource.uri);
      assert.equal(native?.contents?.length,1);
      const data=Buffer.from(native.contents[0].blob,'base64');
      assert.equal(sha(data),ch.chunkSha256);
      data.copy(result,ch.chunkOffset);
      assert.equal(readNativeSnapshot(ch.resource.uri),null); // native read limit 1
    }
    assert.deepEqual(result,bytes);
    assert.equal(sha(result),m.sha256);
    assert.equal(await closeBinaryArtifact(m.transferId),true);
    assert.equal(binaryTransferStats().count,0);
    await assert.rejects(getBinaryArtifactChunk({transferId:m.transferId,chunkIndex:0}),/missing/);
  });
  test('declared size mismatch and expected digest mismatch fail closed, with no retained spool quota', async () => {
    await assert.rejects(stageBinaryArtifact({sourcePath:source,expectedSha256:digest,expectedByteCount:bytes.length-1}),/exact/);
    await assert.rejects(stageBinaryArtifact({sourcePath:source,expectedSha256:'0'.repeat(64),expectedByteCount:bytes.length}),/hash/);
    assert.equal(binaryTransferStats().count,0);
  });
  test('invalid transfer IDs, out-of-range chunks and oversized artifact declarations rejected', async () => {
    await assert.rejects(stageBinaryArtifact({sourcePath:source,expectedSha256:digest,expectedByteCount:MAX_ARTIFACT_BYTES+1}),/size/);
    await assert.rejects(getBinaryArtifactChunk({transferId:'x'.repeat(64),chunkIndex:0}),/identifier/);
    await assert.rejects(closeBinaryArtifact('../etc'),/identifier/);
    const m=await stageBinaryArtifact({sourcePath:source,expectedSha256:digest,expectedByteCount:bytes.length});
    await assert.rejects(getBinaryArtifactChunk({transferId:m.transferId,chunkIndex:m.chunkCount}),/range/);
    await assert.rejects(getBinaryArtifactChunk({transferId:m.transferId,chunkIndex:-1}),/index/);
    await closeBinaryArtifact(m.transferId);
  });
  test('bounded aggregate artifact reservation rejects ninth simultaneous transfer', async () => {
    const manifests=[];
    try {
      for (let i=0; i<8; i++) {
        manifests.push(await stageBinaryArtifact({sourcePath:source,expectedSha256:digest,expectedByteCount:bytes.length}));
      }
      assert.equal(binaryTransferStats().count,8);
      await assert.rejects(stageBinaryArtifact({sourcePath:source,expectedSha256:digest,expectedByteCount:bytes.length}),/quota/);
    } finally {
      for (const m of manifests) await closeBinaryArtifact(m.transferId);
    }
    assert.equal(binaryTransferStats().count,0);
  });
  test('close revokes an issued but unread chunk resource without touching unrelated tickets', async () => {
    const m = await stageBinaryArtifact({sourcePath: source, expectedSha256: digest, expectedByteCount: bytes.length});
    const c = await getBinaryArtifactChunk({transferId: m.transferId, chunkIndex: 0});
    const unrelatedBytes = Buffer.from('safe unrelated native snapshot');
    const unrelated = retainNativeSnapshotBytes('unrelated.zip', unrelatedBytes, sha(unrelatedBytes));
    assert.equal(await closeBinaryArtifact(m.transferId), true);
    assert.equal(readNativeSnapshot(c.resource.uri), null,
      'the previously issued bearer must be revoked immediately upon close');
    assert.ok(readNativeSnapshot(unrelated.uri)?.contents?.length === 1,
      'closing one transfer must not invalidate another native resource');
    // This unrelated ticket allows two reads and would otherwise leak into
    // the next test's deliberately saturated three-ticket registry.
    assert.equal(releaseNativeSnapshot(unrelated.uri), true);
  });
  test('resuming a chunk invalidates the previous unread link without unbounded tickets', async () => {
    const m = await stageBinaryArtifact({sourcePath: source, expectedSha256:digest, expectedByteCount:bytes.length});
    const original = await getBinaryArtifactChunk({transferId:m.transferId, chunkIndex:0});
    const second = await getBinaryArtifactChunk({transferId:m.transferId, chunkIndex:1});
    const third = await getBinaryArtifactChunk({transferId:m.transferId, chunkIndex:2});
    // Native registry is at its three-ticket limit. Replacement must release
    // the earlier ticket *before* resource admission, not fail quota checks.
    const replacement = await getBinaryArtifactChunk({transferId:m.transferId, chunkIndex:0});
    assert.notEqual(original.resource.uri, replacement.resource.uri);
    assert.equal(readNativeSnapshot(original.resource.uri), null,
      'a retried chunk must revoke its older unread ticket');
    assert.ok(readNativeSnapshot(replacement.resource.uri)?.contents?.length === 1);
    assert.ok(readNativeSnapshot(second.resource.uri)?.contents?.length === 1);
    assert.ok(readNativeSnapshot(third.resource.uri)?.contents?.length === 1);
    await closeBinaryArtifact(m.transferId);
  });
  test('failed cleanup remains accounted and retries without deleting unrelated state', async () => {
    const m=await stageBinaryArtifact({sourcePath:source,expectedSha256:digest,expectedByteCount:bytes.length});
    await assert.rejects(() => closeBinaryArtifact(m.transferId,
      async () => {throw Object.assign(new Error('simulated access denied'), {code:'EACCES'});}), /access denied/);
    assert.equal(binaryTransferStats().count,1,'failed removal must retain one slot');
    assert.equal(binaryTransferStats().reservedBytes,bytes.length,'failed removal must retain byte reservation');
    const ch=await getBinaryArtifactChunk({transferId:m.transferId,chunkIndex:0});
    const received=readNativeSnapshot(ch.resource.uri);
    assert.ok(received?.contents?.length===1);
    assert.equal(await closeBinaryArtifact(m.transferId),true);
    assert.equal(binaryTransferStats().reservedBytes,0);
  });
  test('failed staging cleanup remains reserved, never exposes invalid staged bytes, and retries', async () => {
    const bad='f'.repeat(64);
    await assert.rejects(stageBinaryArtifact({sourcePath:source,expectedSha256:bad,expectedByteCount:bytes.length},
      async () => {throw Object.assign(new Error('simulated Windows deletion denial'),{code:'EACCES'});}), /hash/);
    assert.equal(binaryTransferStats().count,1,'staging failure with blocked deletion still occupies quota');
    const good=await stageBinaryArtifact({sourcePath:source,expectedSha256:digest,expectedByteCount:bytes.length});
    assert.equal(binaryTransferStats().count,1,'next operation sweeps pending invalid stage before admission');
    assert.equal(await closeBinaryArtifact(good.transferId),true);
    assert.equal(binaryTransferStats().count,0);
  });
  test('expired transfers cannot resume and release disk reservation on next read', async () => {
    const m=await stageBinaryArtifact({sourcePath:source,expectedSha256:digest,expectedByteCount:bytes.length});
    const clock=Date.now;
    try {
      Date.now=()=>clock()+16*60*1000;
      await assert.rejects(getBinaryArtifactChunk({transferId:m.transferId,chunkIndex:0}),/expired|missing/);
    } finally {Date.now=clock;}
    assert.equal(binaryTransferStats().count,0);
  });
  test('private spool has an owner-only parent and reaps only stale owned-format roots', async () => {
    const current = await privateArtifactSpoolRoot();
    const parent = path.dirname(current);
    const orphan = path.join(parent, 'instance-999999-' + randomBytes(12).toString('hex'));
    const stillAlive = path.join(parent, 'instance-' + process.pid + '-' + randomBytes(12).toString('hex'));
    const unrelated = path.join(parent, 'unrelated-' + randomBytes(4).toString('hex'));
    await mkdir(orphan);
    await mkdir(stillAlive);
    await writeFile(path.join(stillAlive, '.instance-heartbeat'), '', {mode: 0o600});
    await writeFile(path.join(orphan, '.instance-heartbeat'), '', {mode: 0o600});
    await mkdir(unrelated);
    const past = new Date(Date.now() - ORPHAN_GRACE_MS - 90_000);
    await utimes(path.join(orphan, '.instance-heartbeat'), past, past);
    await utimes(path.join(stillAlive, '.instance-heartbeat'), past, past);
    try {
      const removed = await reapAbandonedBinarySpools();
      assert.ok(removed >= 1, 'a synthetic stale owned-format directory is reaped');
      await assert.rejects(stat(orphan));
      assert.ok((await stat(unrelated)).isDirectory(), 'unrelated directory must not be reaped');
      assert.ok((await stat(stillAlive)).isDirectory(), 'a stale but live PID must survive');
      assert.ok((await stat(current)).isDirectory(), 'active process root must survive');
      if (process.platform !== 'win32') {
        const secured = await stat(parent);
        assert.equal(secured.mode & 0o077, 0, 'POSIX parent must be private');
      } else {
        // Windows chmod(0700) is insufficient; require the native DACL readback.
        const icaclsExe = path.win32.join(process.env.SystemRoot, 'System32', 'icacls.exe');
        const acl = execFileSync(icaclsExe, [parent], {encoding: 'utf8'});
        assert.doesNotMatch(acl, /Authenticated Users|CodexSandboxUsers|BUILTIN\\Users:/i);
        assert.match(acl, /Administrators/i);
        const staged = await stageBinaryArtifact({
          sourcePath: source, expectedSha256: digest, expectedByteCount: bytes.length,
        });
        try {
          const folder = (await readdir(current)).find(name => name.startsWith('dc-mcp-transfer-'));
          assert.ok(folder);
          const fileAcl = execFileSync(icaclsExe, [path.join(current, folder, 'artifact.bin')], {encoding:'utf8'});
          assert.doesNotMatch(fileAcl, /Authenticated Users|CodexSandboxUsers|BUILTIN\\Users:/i);
        } finally {
          await closeBinaryArtifact(staged.transferId);
        }
      }
    } finally {
      await rm(orphan, {recursive: true, force: true});
      await rm(stillAlive, {recursive: true, force: true});
      await rm(unrelated, {recursive: true, force: true});
    }
  });
  test('two reapers share one atomic stale-directory claim', async () => {
    const parent = path.dirname(await privateArtifactSpoolRoot());
    const stale = path.join(parent, 'instance-999998-' + randomBytes(12).toString('hex'));
    await mkdir(stale);
    await writeFile(path.join(stale, '.instance-heartbeat'), '');
    const past = new Date(Date.now() - ORPHAN_GRACE_MS - 90_000);
    await utimes(path.join(stale, '.instance-heartbeat'), past, past);
    try {
      const [a,b] = await Promise.all([reapAbandonedBinarySpools(), reapAbandonedBinarySpools()]);
      assert.equal(a+b,1,'only one reaper may claim and delete the exact stale object');
      await assert.rejects(stat(stale));
    } finally { await rm(stale,{recursive:true,force:true}); }
  });
  test('precreated Windows spool with arbitrary-SID Modify fails without staging', async (t) => {
    if (process.platform !== 'win32') return t.skip('Windows DACL contract');
    const sandbox = await mkdtemp(path.join(folder, 'spool-attacker-'));
    const ownerParent = path.join(sandbox, 'SanityCloud');
    const unsafe = path.join(ownerParent, 'deskcommand-private-binary-spool-v3');
    try {
      await mkdir(ownerParent);
      const tool = path.win32.join(process.env.SystemRoot, 'System32', 'icacls.exe');
      const whoami = path.win32.join(process.env.SystemRoot, 'System32', 'whoami.exe');
      const ownerSid = execFileSync(whoami, ['/user','/fo','csv','/nh'], {encoding:'utf8'}).match(/S-1-5-(?:\d+-)+\d+/)?.[0];
      assert.ok(ownerSid, 'test fixture must prove an actual owner SID');
      execFileSync(tool,[ownerParent, '/inheritance:r']);
      execFileSync(tool,[ownerParent,'/grant:r',`*${ownerSid}:(OI)(CI)(F)`,
        '*S-1-5-18:(OI)(CI)(F)','*S-1-5-32-544:(OI)(CI)(F)']);
      await mkdir(unsafe);
      execFileSync(tool, [unsafe, '/grant', '*S-1-5-32-545:(OI)(CI)(M)']);
      const sourceUrl = new URL('../dist/utils/private-artifact-spool.js', import.meta.url).href;
      const probe = `const m=await import(${JSON.stringify(sourceUrl)}); try {
        await m.privateArtifactSpoolRoot(); process.exitCode=3;
      } catch { process.exitCode=0; }`;
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probe],
        {env: {...process.env, LOCALAPPDATA:sandbox, TEMP:sandbox, TMP:sandbox}, timeout:15_000, encoding:'utf8'});
      assert.equal(result.status, 0, result.stderr || 'Untrusted precreated root was accepted');
      assert.deepEqual(await readdir(unsafe), [], 'no instance or staged bytes on ACL rejection');
    } finally { await rm(sandbox, {recursive:true, force:true}); }
  });
  test('source symlink rejected and private staged copy remains original after source is replaced', async (t) => {
    const link=path.join(folder,'test-link.tar');
    let linked=false;
    try {await symlink(source,link);linked=true;}
    catch (error) {if (['EPERM','EACCES','ENOTSUP'].includes(error.code)) {t.diagnostic('Symlink privilege unavailable on this platform');} else throw error;}
    if (linked) {
      try {await assert.rejects(stageBinaryArtifact({sourcePath:link,expectedSha256:digest,expectedByteCount:bytes.length}),/regular/)}
      finally {await unlink(link)}
    }
    const m=await stageBinaryArtifact({sourcePath:source,expectedSha256:digest,expectedByteCount:bytes.length});
    await writeFile(source,Buffer.alloc(bytes.length));
    const c=await getBinaryArtifactChunk({transferId:m.transferId,chunkIndex:2});
    const read=readNativeSnapshot(c.resource.uri);
    assert.deepEqual(Buffer.from(read.contents[0].blob,'base64'),bytes.subarray(2*CHUNK_BYTES));
    await closeBinaryArtifact(m.transferId);
  });
} finally {
  // top-level test callbacks are asynchronous; node:test awaits them before process exit
  after(async () => { await rm(folder,{recursive:true,force:true}); });
}
