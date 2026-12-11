import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const here=path.dirname(fileURLToPath(import.meta.url));
const testRoot=await mkdtemp(path.join(os.tmpdir(),'dc-chunked-native-'));
const asset=path.join(testRoot,'sample.tar');
const bytes=Buffer.alloc(4*1024*1024+13,0x69);
const digest=createHash('sha256').update(bytes).digest('hex');
let client;
try {
  await writeFile(asset,bytes);
  client=new Client({name:'deskcommand-disk-binary-native-canary',version:'1.0.0'},{capabilities:{}});
  const transport=new StdioClientTransport({
    command:process.execPath,
    args:[path.resolve(here,'../dist/index.js')],
    env:{...process.env,DC_TELEMETRY_ENABLED:'false'},
    stderr:'pipe',
  });
  await client.connect(transport);
  const tools=await client.listTools();
  for(const name of ['stage_binary_artifact','get_binary_artifact_chunk','close_binary_artifact']){
    const t=tools.tools.find(x=>x.name===name);
    assert.ok(t,`missing discovery ${name}`);
    assert.equal(t.outputSchema?.type,'object',`missing output contract ${name}`);
  }
  const staged=await client.callTool({name:'stage_binary_artifact',arguments:{
    path:asset,expectedSha256:digest,expectedByteCount:bytes.length,
  }});
  assert.equal(staged.isError,undefined,JSON.stringify(staged).slice(0,800));
  const manifest=staged.structuredContent;
  assert.equal(manifest.success,true);
  assert.equal(manifest.chunkCount,2);
  assert.equal(manifest.sha256,digest);
  assert.equal(JSON.stringify(staged).includes('iWlpa'),false);
  const output=Buffer.allocUnsafe(bytes.length);
  for(const chunkIndex of [1,0]){
    const chunk=await client.callTool({name:'get_binary_artifact_chunk',arguments:{
      transferId:manifest.transferId,chunkIndex,
    }});
    assert.equal(chunk.isError,undefined,JSON.stringify(chunk).slice(0,800));
    const link=chunk.content.find(x=>x.type==='resource_link');
    assert.ok(link);
    assert.equal(link.mimeType,'application/octet-stream');
    const read=await client.readResource({uri:link.uri});
    const raw=Buffer.from(read.contents[0].blob,'base64');
    assert.equal(raw.length,chunk.structuredContent.chunkByteCount);
    assert.equal(createHash('sha256').update(raw).digest('hex'),chunk.structuredContent.chunkSha256);
    raw.copy(output,chunk.structuredContent.chunkOffset);
  }
  assert.deepEqual(output,bytes);
  assert.equal(createHash('sha256').update(output).digest('hex'),manifest.sha256);
  const closed=await client.callTool({name:'close_binary_artifact',arguments:{transferId:manifest.transferId}});
  assert.equal(closed.structuredContent.closed,true);
  const after=await client.callTool({name:'get_binary_artifact_chunk',arguments:{transferId:manifest.transferId,chunkIndex:0}});
  assert.equal(after.isError,true);
  console.log('PASS: native initialize/list/stage/chunk/resource/read/hash/reassembly/close; no production listener modified');
} finally {
  if(client)await client.close();
  await rm(testRoot,{recursive:true,force:true});
}
