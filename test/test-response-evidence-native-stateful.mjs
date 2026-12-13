import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createTestEnv,isTestHome} from './helpers/test-env.js';
if(!isTestHome()){
  const env=createTestEnv();
  try{const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url)],{
    env:env.env,stdio:'inherit',timeout:45000});
    assert.equal(child.status,0,child.error?.message);
  }finally{env.cleanup()}
}else{
  const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
  const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
  const {server}=await import('../dist/server.js');
  const {responseEvidenceStore}=await import('../dist/utils/response-evidence.js');
  const {usageTracker}=await import('../dist/utils/usageTracker.js');
  const originals=Object.fromEntries(['trackSuccess','trackFailure','shouldShowOnboarding','shouldPromptForFeedback']
    .map(k=>[k,usageTracker[k]]));
  usageTracker.trackSuccess=async()=>{};usageTracker.trackFailure=async()=>{};
  usageTracker.shouldShowOnboarding=async()=>false;usageTracker.shouldPromptForFeedback=async()=>false;
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  serverTransport.sessionId='SDK-STATEFUL-SAME-ID';
  global.mcpTransport=serverTransport;
  const client=new Client({name:'evidence-stateful-scope-test',version:'1.0.0'},{capabilities:{}});
  try{
    await server.connect(serverTransport);await client.connect(clientTransport);
    const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
    const original=await client.callTool({name:'read_multiple_files',arguments:{paths:[
      path.join(root,'src/server.ts'),path.join(root,'src/output-schemas.ts')]},
      _meta:{deskcommandPreserveResponse:true,deskcommandEvidenceKey:'A'.repeat(43)}});
    const receipt=original.structuredContent?.responseEvidence;
    assert(receipt,'true MCP session needs a valid receipt');
    assert.equal(receipt.sameSessionRequired,true);
    assert.equal(receipt.evidenceKeyRequired,false);
    const page={name:'read_response_evidence_page',arguments:{receiptId:receipt.receiptId,maxBytes:6144}};
    const good=await client.callTool(page);assert.notEqual(good.isError,true);
    assert.equal(good.structuredContent.sourceRequestId,receipt.sourceRequestId);
    serverTransport.sessionId='FOREIGN-SDK-SESSION';
    const foreign=await client.callTool(page);assert.equal(foreign.isError,true);
    serverTransport.sessionId='SDK-STATEFUL-SAME-ID';
    // The proof key cannot downgrade or bypass an authenticated SDK session.
    const irrelevantKey=await client.callTool({name:page.name,arguments:{...page.arguments,evidenceKey:'B'.repeat(43)}});
    assert.notEqual(irrelevantKey.isError,true);
    // A second server-controlled ingress object, with the same literal session ID,
    // may not read a receipt from this transport instance.
    global.mcpTransport={};
    const foreignTransport=await client.callTool(page);assert.equal(foreignTransport.isError,true);
    global.mcpTransport=serverTransport;
    const restored=await client.callTool(page);assert.notEqual(restored.isError,true);
    assert(responseEvidenceStore.metrics().entries>0,'pre-close evidence should exist');
    await server.close();
    assert.deepEqual(responseEvidenceStore.metrics(),{entries:0,bytes:0},
      'SDK server close must zeroize and discard retained custody');
    console.log('PASS: SDK in-memory native stateful custody, foreign session and transport instance rejection, no bearer downgrade');
  }finally{
    global.mcpTransport=undefined;
    responseEvidenceStore.clear();
    Object.assign(usageTracker,originals);
    await client.close().catch(()=>{});
    await server.close().catch(()=>{});
  }
}
