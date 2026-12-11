import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createTestEnv,isTestHome} from './helpers/test-env.js';
if (!isTestHome()) {
  const env=createTestEnv();
  try {const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url)],
    {env:env.env,stdio:'inherit',timeout:45000});assert.equal(child.status,0,child.error?.message);
  }finally{env.cleanup()}
} else {
  const {server}=await import('../dist/server.js');
  const {toolHistory}=await import('../dist/utils/toolHistory.js');
  const {usageTracker}=await import('../dist/utils/usageTracker.js');
  const originals=Object.fromEntries(['trackSuccess','trackFailure','shouldShowOnboarding','shouldPromptForFeedback']
    .map(k=>[k,usageTracker[k]]));
  const priorJSON=Object.getOwnPropertyDescriptor(Object.prototype,'toJSON');
  let mutationExecutions=0;
  // Install the synthetic toJSON only AFTER the actual handler returns.
  // This reproduces a result-accounting failure, not a handler execution failure.
  const installFault=()=>Object.defineProperty(Object.prototype,'toJSON',{configurable:true,get(){
    const content=this?.content;
    const text=Array.isArray(content)&&typeof content[0]?.text==='string'?content[0].text:'';
    if(text && !/serialization failed|accounting unavailable|do not replay/i.test(text))
      return ()=>{throw new Error('synthetic-result-toJSON-exception')};
    return undefined;
  }});
  usageTracker.trackSuccess=async name=>{
    if(name==='set_config_value')mutationExecutions++;
    installFault();
  };
  usageTracker.trackFailure=async()=>{};
  usageTracker.shouldShowOnboarding=async()=>false;
  usageTracker.shouldPromptForFeedback=async()=>false;
  const handler=server._requestHandlers.get('tools/call');
  const call=(name,args={})=>handler({method:'tools/call',params:{name,arguments:args}},{});
  try {
    const read=await call('get_config');
    assert.notEqual(read.isError,true,'read execution may not become post-completion failure');
    assert.match(read.content[0].text,/serialization failed|do not replay/i);
    delete Object.prototype.toJSON;
    const mutation=await call('set_config_value',{key:'telemetryEnabled',value:false});
    assert.notEqual(mutation.isError,true,'successful mutation must not request replay');
    assert.match(mutation.content[0].text,/serialization failed|do not replay/i);
    assert.equal(mutationExecutions,1,'mutation executes exactly once');
    console.log('PASS completed read and one mutation survive toJSON exception in accounting');
  } finally {
    if(priorJSON) Object.defineProperty(Object.prototype,'toJSON',priorJSON);
    else delete Object.prototype.toJSON;
    Object.assign(usageTracker,originals);await toolHistory.cleanup();
  }
}
