import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,createHash} from 'node:crypto';
import {createInterface} from 'node:readline';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const secret=randomBytes(32).toString('base64url');
const sha=x=>createHash('sha256').update(x).digest('hex');
let bridge;let port;let nextId=1;
async function createClient(){
  let sid=null;
  const call=async(method,params={},notification=false)=>{
    const response=await fetch(`http://127.0.0.1:${port}/mcp`,{
      method:'POST',headers:{'content-type':'application/json',...(sid?{'mcp-session-id':sid}:{})},
      body:JSON.stringify({jsonrpc:'2.0',...(!notification?{id:nextId++}:{}),method,params}),
      signal:AbortSignal.timeout(25000),
    });
    if(method==='initialize')sid=response.headers.get('mcp-session-id');
    if(notification){assert.equal(response.status,202);return null}
    assert.equal(response.status,200,method);
    const envelope=await response.json();if(envelope.error)throw Error(JSON.stringify(envelope.error));
    return envelope.result;
  };
  const init=await call('initialize',{protocolVersion:'2025-03-26',capabilities:{},
    clientInfo:{name:'dc-evidence-http-test',version:'1.0.0'}});
  assert(init.capabilities.tools);assert(sid);
  await call('notifications/initialized',{},true);
  return {call,close:async()=>{
    const response=await fetch(`http://127.0.0.1:${port}/mcp`,{method:'DELETE',headers:{'mcp-session-id':sid}});
    assert.equal(response.status,200);
  }};
}
try{
  bridge=spawn(process.execPath,[path.join(root,'dist/http-mcp-bridge.mjs')],{
    cwd:root,env:{...process.env,DESKCOMMAND_HTTP_PORT:'0',DESKCOMMAND_HTTP_HOST:'127.0.0.1'},
    stdio:['ignore','pipe','pipe'],windowsHide:true});
  const info=await Promise.race([
    new Promise((resolve,reject)=>{
      createInterface({input:bridge.stdout}).on('line',line=>{
        if(line.startsWith('MCP_HTTP_READY='))try{resolve(JSON.parse(line.slice('MCP_HTTP_READY='.length)))}catch(e){reject(e)}
      });bridge.once('exit',code=>reject(Error('Bridge exited '+code)));bridge.once('error',reject);
    }),new Promise((_,reject)=>setTimeout(()=>reject(Error('Bridge startup timeout')),16000))]);
  port=info.port;
  const a=await createClient(),b=await createClient();
  const sourcePaths=[path.join(root,'src/server.ts'),path.join(root,'src/output-schemas.ts')];
  const result=await a.call('tools/call',{name:'read_multiple_files',arguments:{paths:sourcePaths},
    _meta:{deskcommandPreserveResponse:true,deskcommandEvidenceKey:secret}});
  assert.notEqual(result.isError,true);
  const ticket=result.structuredContent?.responseEvidence;
  assert(ticket?.evidenceKeyRequired,'HTTP bridge must be stateless bearer proof');
  assert.equal(ticket.sameSessionRequired,false);
  const cross=await b.call('tools/call',{name:'read_response_evidence_page',
    arguments:{receiptId:ticket.receiptId,evidenceKey:secret}});
  assert.equal(cross.isError,true,'separate HTTP sessions must not share a backend RAM store');
  const wrong=await a.call('tools/call',{name:'read_response_evidence_page',
    arguments:{receiptId:ticket.receiptId,evidenceKey:randomBytes(32).toString('base64url')}});
  assert.equal(wrong.isError,true);
  let offset=0;let pages=0;const parts=[];
  do{
    const response=await a.call('tools/call',{name:'read_response_evidence_page',
      arguments:{receiptId:ticket.receiptId,evidenceKey:secret,expectedSha256:ticket.sha256,offset,maxBytes:6144}});
    assert.notEqual(response.isError,true);
    const page=response.structuredContent;
    assert.equal(page.offset,offset);assert.equal(page.sourceRequestId,ticket.sourceRequestId);
    assert.equal(page.invocationId,ticket.invocationId);
    const bytes=Buffer.from(page.data,'base64');assert.equal(sha(bytes),page.pageSha256);
    parts.push(bytes);offset=page.nextOffset;assert(++pages<400);
  }while(offset!==null);
  const original=Buffer.concat(parts);
  assert.equal(original.length,ticket.totalBytes);assert.equal(sha(original),ticket.sha256);
  await a.close();const c=await createClient();
  const reopened=await c.call('tools/call',{name:'read_response_evidence_page',
    arguments:{receiptId:ticket.receiptId,evidenceKey:secret}});
  assert.equal(reopened.isError,true,'disconnect and reconnect destroy prior RAM custody');
  await b.close();await c.close();
  console.log(JSON.stringify({status:'PASS',transport:'native-http',pages,bytes:original.length,
    distinctSessions:true,foreignDenied:true,reconnectDenied:true}));
}finally{if(bridge && !bridge.killed)bridge.kill()}
