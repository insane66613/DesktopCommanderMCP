import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ToolHistory } from '../dist/utils/toolHistory.js';

const token='a'.repeat(64);
const link='mcp-file://files/'+'b'.repeat(64)+'/chunk-aaaaaaaaaaaa-000000.part';
const publicDigest='c'.repeat(64);

test('transfer capability withheld from in-memory and persisted JSONL history',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'dc-transfer-history-test-'));
 try {
  const h=new ToolHistory(dir);
  h.addCall('stage_binary_artifact',{path:'safe.tar',expectedSha256:publicDigest,expectedByteCount:50},
    {content:[{type:'text',text:'Staged'}],structuredContent:{success:true,transferId:token,sha256:publicDigest,byteCount:50}});
  h.addCall('get_binary_artifact_chunk',{transferId:token,chunkIndex:0},
    {content:[{type:'resource_link',uri:link,name:'chunk-aaaaaaaaaaaa-000000.part',mimeType:'application/octet-stream',size:50}],
      structuredContent:{success:true,transferId:token,chunkSha256:publicDigest,chunkByteCount:50}});
  h.addCall('close_binary_artifact',{transferId:token},
    {content:[{type:'text',text:'Closed'}],structuredContent:{success:true,closed:true}});
  const mem=JSON.stringify(h.getRecentCalls({maxResults:10}));
  assert.equal(mem.includes(token),false);
  assert.equal(mem.includes(link),false);
  assert.ok(mem.includes('[redacted]'));
  assert.ok(mem.includes(publicDigest),'nonsensitive digest must remain');
  await h.cleanup();
  const stored=await readFile(path.join(dir,'tool-history.jsonl'),'utf8');
  assert.equal(stored.includes(token),false);
  assert.equal(stored.includes(link),false);
  assert.ok(stored.includes('stage_binary_artifact'));
  const reload=new ToolHistory(dir);
  const recovered=JSON.stringify(reload.getRecentCalls({maxResults:10}));
  assert.equal(recovered.includes(token),false);
  assert.equal(recovered.includes(link),false);
  await reload.cleanup();
 } finally {await rm(dir,{recursive:true,force:true})}
});
