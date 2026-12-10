import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {retainNativeSnapshot,readNativeSnapshot,nativeSnapshotStats}
  from '../dist/utils/native-snapshot-resource.js';
const root=await mkdtemp(path.join(os.tmpdir(),'dc-ai017-blob-budget-'));
const sha=b=>createHash('sha256').update(b).digest('hex');
const SIZE=12*1024*1024;
try{
 const a=randomBytes(SIZE),b=randomBytes(SIZE);
 const pa=path.join(root,'one.zip'),pb=path.join(root,'two.zip');
 await writeFile(pa,a);await writeFile(pb,b);
 const first=await retainNativeSnapshot(pa,sha(a));
 const second=await retainNativeSnapshot(pb,sha(b));
 assert.equal(nativeSnapshotStats().retainedBytes,2*SIZE);
 const read1=readNativeSnapshot(first.uri);assert.ok(read1);
 assert.equal(sha(Buffer.from(read1.contents[0].blob,'base64')),sha(a));
 const read2=readNativeSnapshot(second.uri);assert.ok(read2);
 assert.equal(sha(Buffer.from(read2.contents[0].blob,'base64')),sha(b));
 assert.equal(nativeSnapshotStats().generatedBlobBytesInWindow,32*1024*1024);
 const read3=readNativeSnapshot(first.uri);assert.ok(read3);
 assert.equal(nativeSnapshotStats().generatedBlobBytesInWindow,48*1024*1024);
 assert.equal(readNativeSnapshot(second.uri),null,'must cap cumulative encoded output');
 assert.equal(nativeSnapshotStats().generatedBlobBytesInWindow,48*1024*1024);
 assert.equal(nativeSnapshotStats().retainedBytes,SIZE,
   'first ticket should expire by read exhaustion');
 const real=Date.now;
 try{
  Date.now=()=>real()+31_000;
  assert.equal(nativeSnapshotStats().generatedBlobBytesInWindow,0);
  assert.ok(readNativeSnapshot(second.uri),'rejected read must not consume ticket');
  assert.equal(readNativeSnapshot(second.uri),null,'two reads exhaust ticket');
 }finally{Date.now=real}
 console.log('PASS: 2x12MiB binary resources, 48MiB/30s encoded-byte emission cap, rejected-read retry, ticket exhaustion and SHA-256');
}finally{await rm(root,{recursive:true,force:true})}
