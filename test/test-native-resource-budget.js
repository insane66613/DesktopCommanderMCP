import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {retainNativeSnapshot,retainNativeSnapshotBytes,releaseNativeSnapshot,readNativeSnapshot,nativeSnapshotStats}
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
 const tiny=Buffer.from('fixture');
 const real2=Date.now;
 try {
  Date.now=()=>real2()+121000;
  const tickets=Array.from({length:3},(_,i)=>retainNativeSnapshotBytes('small'+i+'.zip',tiny,sha(tiny),1));
  assert.throws(()=>retainNativeSnapshotBytes('fourth.zip',tiny,sha(tiny),1),/budget exhausted/);
  assert.ok(readNativeSnapshot(tickets[0].uri));
  assert.equal(readNativeSnapshot(tickets[0].uri),null);
  const next=retainNativeSnapshotBytes('fourth.zip',tiny,sha(tiny),1);
  assert.equal(releaseNativeSnapshot(next.uri),true);
  assert.equal(readNativeSnapshot(next.uri),null);
  for(const ticket of tickets.slice(1))assert.equal(releaseNativeSnapshot(ticket.uri),true);
 } finally {Date.now=real2;}
 console.log('PASS: 2x12MiB binary resources, 48MiB/30s encoded-byte emission cap, rejected-read retry, ticket exhaustion and SHA-256');
}finally{await rm(root,{recursive:true,force:true})}
