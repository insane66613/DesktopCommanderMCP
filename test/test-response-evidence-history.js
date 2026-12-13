import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createTestEnv,isTestHome} from './helpers/test-env.js';
if(!isTestHome()){
  const iso=createTestEnv();
  try {const child=spawnSync(process.execPath,[import.meta.filename],{env:iso.env,stdio:'inherit',timeout:45000});
    assert.equal(child.status,0,child.error?.message);
  } finally {iso.cleanup()}
}else{
  const {server}=await import('../dist/server.js');
  const {toolHistory}=await import('../dist/utils/toolHistory.js');
  const {responseEvidenceStore}=await import('../dist/utils/response-evidence.js');
  const {usageTracker}=await import('../dist/utils/usageTracker.js');
  const handler=server._requestHandlers.get('tools/call');
  const keys=['trackSuccess','trackFailure','shouldShowOnboarding','shouldPromptForFeedback'];
  const originals=Object.fromEntries(keys.map(k=>[k,usageTracker[k]]));
  let successes=0,failures=0;
  usageTracker.trackSuccess=async()=>{successes++};
  usageTracker.trackFailure=async()=>{failures++};
  usageTracker.shouldShowOnboarding=async()=>false;
  usageTracker.shouldPromptForFeedback=async()=>false;
  const evidenceKey='K'.repeat(43);
  const marker='nonpersistent-evidence-marker-PRIVATE';
  const producer=responseEvidenceStore.put(undefined,'read_file',{content:[{type:'text',text:marker}]},evidenceKey,
    undefined,{invocationId:'a'.repeat(32),requestId:'b'.repeat(32)});
  const call=(receiptId, key, requestId)=>handler({method:'tools/call',params:{
    name:'read_response_evidence_page',arguments:{receiptId,evidenceKey:key,offset:0,maxBytes:6144},
    _meta:{sanitycloud_request_id:requestId},
  }},{});
  const begin=toolHistory.getRecentCalls({maxResults:1000}).length;
  try {
    const good=await call(producer.receiptId,evidenceKey,'c'.repeat(32));
    assert.notEqual(good.isError,true);
    assert.equal(good.structuredContent.sourceRequestId,'b'.repeat(32));
    assert.equal(good.structuredContent.invocationId,'a'.repeat(32));
    const bad=await call(producer.receiptId,'Z'.repeat(43),'d'.repeat(32));
    assert.equal(bad.isError,true);
    assert.equal(successes,1);assert.equal(failures,1);
    const entries=toolHistory.getRecentCalls({maxResults:1000}).slice(begin);
    assert.equal(entries.length,2,'one canonical journal entry per read/reject');
    assert.deepEqual(entries.map(x=>x.request_id),['c'.repeat(32),'d'.repeat(32)]);
    assert(entries.every(x=>x.arguments.receiptId==='[redacted]' && x.arguments.evidenceKey==='[redacted]'));
    assert.equal(entries[0].output.structuredContent.sourceRequestId,'b'.repeat(32));
    assert.equal(entries[0].output.structuredContent.data,undefined);
    assert.equal(entries[0].output.structuredContent.receiptId,undefined);
    assert(entries.every(x=>!JSON.stringify(x).includes(evidenceKey)&&!JSON.stringify(x).includes(marker)));
    await toolHistory.cleanup();
    const persisted=fs.readFileSync(toolHistory.getStats().historyFile,'utf8');
    assert(!persisted.includes(evidenceKey)&&!persisted.includes(marker)&&!persisted.includes(producer.receiptId));
    console.log('PASS: evidence page canonical success/rejection journaling with source lineage and no bearer/content persistence');
  } finally {Object.assign(usageTracker,originals);responseEvidenceStore.clear();await toolHistory.cleanup()}
}
