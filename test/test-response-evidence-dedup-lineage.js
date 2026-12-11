import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createTestEnv,isTestHome} from './helpers/test-env.js';
if (!isTestHome()) {
  const env=createTestEnv();
  try {const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url)],
    {env:env.env,stdio:'inherit',timeout:45000}); assert.equal(child.status,0,child.error?.message);
  } finally {env.cleanup()}
} else {
  const {server}=await import('../dist/server.js');
  const {toolHistory}=await import('../dist/utils/toolHistory.js');
  const {responseEvidenceStore,transportScopedSessionId}=await import('../dist/utils/response-evidence.js');
  const {usageTracker}=await import('../dist/utils/usageTracker.js');
  const oldTransport=global.mcpTransport;
  const ownedTransport={};global.mcpTransport=ownedTransport;
  const keys=['trackSuccess','trackFailure','shouldShowOnboarding','shouldPromptForFeedback'];
  const original=Object.fromEntries(keys.map(k=>[k,usageTracker[k]]));
  let begin,release; let executions=0;
  const entered=new Promise(resolve=>{begin=resolve});
  const held=new Promise(resolve=>{release=resolve});
  usageTracker.trackSuccess=async name=>{
    if(name==='read_file'){executions++;begin();await held;}
  };
  usageTracker.trackFailure=async()=>{};
  usageTracker.shouldShowOnboarding=async()=>false;
  usageTracker.shouldPromptForFeedback=async()=>false;
  const handler=server._requestHandlers.get('tools/call');
  const fixture=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../src/server.ts');
  const ridA='a'.repeat(32),ridB='b'.repeat(32);
  const keyA='A'.repeat(43),keyB='B'.repeat(43);
  const call=(id,key,sessionId='custody-one')=>handler({method:'tools/call',params:{
    name:'read_file',arguments:{path:fixture},
    _meta:{sanitycloud_request_id:id,deskcommandPreserveResponse:true,deskcommandEvidenceKey:key},
  }},{sessionId});
  const scope=transportScopedSessionId('custody-one',ownedTransport);
  try {
    const prior=toolHistory.getRecentCalls({maxResults:1000}).length;
    const leader=call(ridA,keyA);
    await entered;
    const follower=call(ridB,keyB);
    await new Promise(resolve=>setTimeout(resolve,0));
    release();
    const [a,b]=await Promise.all([leader,follower]);
    assert.equal(executions,1,'singleflight must execute once');
    for(const [response,recipient,key,flag] of [[a,ridA,keyA,false],[b,ridB,keyB,true]]){
      assert.notEqual(response.isError,true);
      const ticket=response.structuredContent?.responseEvidence;
      assert(ticket,'oversized read needs receipt for leader and follower');
      assert.equal(ticket.receiptRequestId,recipient,'receipt receiving request identity');
      assert.equal(ticket.sourceRequestId,ridA,'receipts must identify leader execution');
      assert.equal(ticket.executionDeduplicated,flag);
      const page=responseEvidenceStore.page(scope,{receiptId:ticket.receiptId});
      assert.equal(page.sourceRequestId,ridA);
      assert.equal(page.receiptRequestId,recipient);
      assert.equal(page.invocationId,ticket.invocationId);
      assert.equal(page.executionDeduplicated,flag);
    }
    const ta=a.structuredContent.responseEvidence,tb=b.structuredContent.responseEvidence;
    assert.equal(ta.invocationId,tb.invocationId);
    assert.equal(ta.sha256,tb.sha256);
    assert.notEqual(ta.receiptId,tb.receiptId,'distinct receiving requests receive independent receipts');
    assert.equal(toolHistory.getRecentCalls({maxResults:1000}).slice(prior)
      .filter(x=>x.toolName==='read_file').length,1,'history records one actual execution');
    const receiptEvents=toolHistory.getRecentCalls({maxResults:1000}).slice(prior).filter(x=>x.toolName==='response_evidence_receipt_issued');
    assert.equal(receiptEvents.length,2,'two bounded recipient issuance records');
    assert.deepEqual(receiptEvents.map(e=>e.request_id).sort(),[ridA,ridB]);
    assert(receiptEvents.every(e=>e.output.structuredContent.sourceRequestId===ridA));
    const receiptJournal=JSON.stringify(receiptEvents);
    assert(!receiptJournal.includes(ta.receiptId)&&!receiptJournal.includes(tb.receiptId));
    assert(!receiptJournal.includes(keyA)&&!receiptJournal.includes(keyB));
    console.log('PASS same-custody dedup provenance, two receiving events and one execution');
  } finally {release?.();global.mcpTransport=oldTransport; responseEvidenceStore.clear();Object.assign(usageTracker,original);
    await toolHistory.cleanup()}
}
