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

    // Opted-in preserve:true read on an eligible tool (get_usage_stats) whose result fails
    // serialization (throwing toJSON, circular ref, throwing getter) must report serialization
    // failure without misreporting a 2 MiB overflow or creating an evidence receipt.
    const isOriginalResult = (obj) => {
      const c = obj?.content;
      const t = Array.isArray(c) && typeof c[0]?.text === 'string' ? c[0].text : '';
      return Boolean(t) && obj?.structuredContent !== undefined && !obj?.structuredContent?.responseTruncated &&
        !/serialization failed|Response limited|do not replay/i.test(t);
    };
    for (const [label, makeImpl] of [
      ['throwing-toJSON', () => () => { throw new Error('preserve-toJSON-fail'); }],
      ['circular-ref', () => () => { const cyc = {}; cyc.self = cyc; return cyc; }],
      ['throwing-getter', () => () => {
        const obj = {};
        Object.defineProperty(obj, 'bad', { enumerable: true, get() { throw new Error('preserve-getter-fail'); } });
        return obj;
      }],
    ]) {
      usageTracker.trackSuccess = async () => {
        Object.defineProperty(Object.prototype, 'toJSON', {
          configurable: true,
          get() { return isOriginalResult(this) ? makeImpl() : undefined; }
        });
      };
      const preservedFault = await handler({
        method: 'tools/call',
        params: { name: 'get_usage_stats', arguments: {}, _meta: { deskcommandPreserveResponse: true } }
      }, {});
      delete Object.prototype.toJSON;
      assert.notEqual(preservedFault.isError, true, `${label}: completed read must not become failure`);
      assert.match(preservedFault.content[0].text, /serialization failed|do not replay/i, `${label}: expected serialization notice`);
      assert.doesNotMatch(preservedFault.content[0].text, /exceeds 2097152 bytes/, `${label}: must not misclassify as 2MiB overflow`);
      assert.equal(preservedFault.structuredContent?.responseEvidence, undefined, `${label}: must not issue receipt`);
    }

    console.log('PASS completed read, one mutation, and preserve:true faults survive serialization exceptions without overflow misclassification');
  } finally {
    if(priorJSON) Object.defineProperty(Object.prototype,'toJSON',priorJSON);
    else delete Object.prototype.toJSON;
    Object.assign(usageTracker,originals);await toolHistory.cleanup();
  }
}
