import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createTestEnv,isTestHome} from './helpers/test-env.js';
if(!isTestHome()){
  const iso=createTestEnv();
  try{const child=spawnSync(process.execPath,[import.meta.filename],
    {env:iso.env,stdio:'inherit',timeout:50000});assert.equal(child.status,0,child.error?.message)}
  finally{iso.cleanup()}
}else{
  const {server}=await import('../dist/server.js');
  const {toolHistory}=await import('../dist/utils/toolHistory.js');
  const {usageTracker}=await import('../dist/utils/usageTracker.js');
  const {responseEvidenceStore,transportScopedSessionId}=await import('../dist/utils/response-evidence.js');
  const oldTransport=global.mcpTransport;
  const ownedTransport={};global.mcpTransport=ownedTransport;
  const original=Object.fromEntries(['trackSuccess','trackFailure','shouldShowOnboarding','shouldPromptForFeedback']
    .map(k=>[k,usageTracker[k]]));
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dc-evidence-scope-'));
  const fixture=path.join(dir,'source.txt');
  const firstContent='custody-A-'.repeat(12500),secondContent='custody-B-'.repeat(12500);
  fs.writeFileSync(fixture,firstContent);
  let executions=0,release,entered;
  const held=new Promise(resolve=>{release=resolve});
  const observed=new Promise(resolve=>{entered=resolve});
  usageTracker.trackSuccess=async tool=>{
    if(tool==='read_file') {executions++; entered(); await held;}
  };
  usageTracker.trackFailure=async()=>{};
  usageTracker.shouldShowOnboarding=async()=>false;
  usageTracker.shouldPromptForFeedback=async()=>false;
  const handler=server._requestHandlers.get('tools/call');
  const ridA='1'.repeat(32),ridB='2'.repeat(32);
  const call=(id,sessionId)=>handler({method:'tools/call',params:{
    name:'read_file',arguments:{path:fixture},
    _meta:{sanitycloud_request_id:id,deskcommandPreserveResponse:true},
  }},{sessionId});
  try{
    const before=toolHistory.getRecentCalls({maxResults:1000}).length;
    const leader=call(ridA,'native-scope-A');
    await observed;
    fs.writeFileSync(fixture,secondContent);
    const follower=call(ridB,'native-scope-B');
    await new Promise(resolve=>setTimeout(resolve,15));
    release();
    const [a,b]=await Promise.all([leader,follower]);
    assert.equal(executions,2,'distinct trusted sessions MUST execute separately');
    const ra=a.structuredContent?.responseEvidence;
    const rb=b.structuredContent?.responseEvidence;
    assert(ra&&rb,'both opted-in responses should receive receipts');
    assert.notEqual(ra.sourceRequestId,rb.sourceRequestId,'producer lineage belongs to each custody');
    assert.equal(ra.sourceRequestId,ridA);
    assert.equal(rb.sourceRequestId,ridB);
    const sa=transportScopedSessionId('native-scope-A',ownedTransport);
    const sb=transportScopedSessionId('native-scope-B',ownedTransport);
    const pa=responseEvidenceStore.page(sa,{receiptId:ra.receiptId});
    const pb=responseEvidenceStore.page(sb,{receiptId:rb.receiptId});
    assert.notEqual(pa.sha256,pb.sha256,'actual read values must reflect distinct execution contexts');
    assert.throws(()=>responseEvidenceStore.page(sb,{receiptId:ra.receiptId}),/invalid|expired/i);
    assert.throws(()=>responseEvidenceStore.page(sa,{receiptId:rb.receiptId}),/invalid|expired/i);
    const history=toolHistory.getRecentCalls({maxResults:1000}).slice(before);
    assert.equal(history.filter(r=>r.toolName==='read_file').length,2);
    assert.equal(history.filter(r=>r.toolName==='response_evidence_receipt_issued').length,2);
    console.log('PASS cross-custody identical request does not coalesce or reveal foreign result');
  }finally{release?.();global.mcpTransport=oldTransport;
    fs.rmSync(dir,{recursive:true,force:true});responseEvidenceStore.clear();
    Object.assign(usageTracker,original);await toolHistory.cleanup()}
}
