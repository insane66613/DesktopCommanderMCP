import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createTestEnv,isTestHome} from './helpers/test-env.js';
if(!isTestHome()){
  const env=createTestEnv();
  try{const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url)],{
    env:env.env,stdio:'inherit',timeout:60000
  });assert.equal(child.status,0,child.error?.message);}
  finally{env.cleanup();}
}else{
  const {server}=await import('../dist/server.js');
  const {usageTracker}=await import('../dist/utils/usageTracker.js');
  const {toolHistory}=await import('../dist/utils/toolHistory.js');
  const folder=mkdtempSync(join(tmpdir(),'dc-bounded-native-'));
  const fixture=join(folder,'enormous.txt');
  writeFileSync(fixture,'A'.repeat(12*1024*1024));
  const previousJSON=JSON.stringify;
  const oldSuccess=usageTracker.trackSuccess, oldFailure=usageTracker.trackFailure;
  const oldOnboarding=usageTracker.shouldShowOnboarding;
  const oldFeedback=usageTracker.shouldPromptForFeedback;
  let rawSerializationCalls=0, executions=0;
  JSON.stringify=function(value,replacer,...rest){
    if(value?.content?.[0]?.text?.length>2*1024*1024 &&
       typeof replacer!=='function'){
      rawSerializationCalls++;
      throw new Error('unbounded serialization intercepted');
    }
    return previousJSON.call(this,value,replacer,...rest);
  };
  usageTracker.trackSuccess=async name=>{if(name==='read_file')executions++};
  usageTracker.trackFailure=async()=>{};
  usageTracker.shouldShowOnboarding=async()=>false;
  usageTracker.shouldPromptForFeedback=async()=>false;
  try{
    const handler=server._requestHandlers.get('tools/call');
    const response=await handler({method:'tools/call',params:{
      name:'read_file',arguments:{path:fixture},
      _meta:{deskcommandPreserveResponse:true,deskcommandEvidenceKey:'A'.repeat(43)}
    }},{});
    assert.equal(executions,1,'one underlying execution');
    assert.notEqual(response.isError,true,'executed read must not become a failure');
    assert.match(response.content[0].text,/Response limited/);
    assert.equal(response.structuredContent?.responseEvidence,undefined,
      '12 MiB result must never create a RAM evidence receipt');
    assert.equal(rawSerializationCalls,0,
      'no complete JSON.stringify of the giant source before admission');
    assert(Buffer.byteLength(previousJSON(response),'utf8')<=32768);
    console.log('PASS native giant read once, bounded fallback, no full result serialization');
  }finally{
    JSON.stringify=previousJSON;usageTracker.trackSuccess=oldSuccess;
    usageTracker.trackFailure=oldFailure;usageTracker.shouldShowOnboarding=oldOnboarding;
    usageTracker.shouldPromptForFeedback=oldFeedback;
    rmSync(folder,{recursive:true,force:true});await toolHistory.cleanup();
  }
}
