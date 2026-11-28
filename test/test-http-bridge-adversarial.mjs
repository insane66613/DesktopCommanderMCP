#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = join(root,'test','fixtures','http-fake-stdio.mjs');
const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay,ms));
async function startBridge(extra = {}) {
  const child = spawn(process.execPath,[join(root,'dist','http-mcp-bridge.mjs')],{
    cwd:root,stdio:['ignore','pipe','pipe'],windowsHide:true,
    env:{...process.env,DESKCOMMAND_STDIO_ENTRY:fixture,
      DESKCOMMAND_HTTP_PORT:'0',DESKCOMMAND_HTTP_MAX_SESSIONS:'2',
      DESKCOMMAND_HTTP_REQUEST_TIMEOUT_MS:'1000',DESKCOMMAND_HTTP_IDLE_MS:'30000',...extra},
  });
  const ready = new Promise((done,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Bridge did not report readiness')),8000);
    createInterface({input:child.stdout}).on('line',line=>{
      if(!line.startsWith('MCP_HTTP_READY='))return;
      clearTimeout(timer);done(JSON.parse(line.slice(15)));
    });
    child.once('exit',code=>reject(new Error('Bridge exited early '+code)));
  });
  const info=await ready;
  const url='http://'+info.host+':'+info.port+'/mcp';
  const health=async()=>await(await fetch('http://'+info.host+':'+info.port+'/health')).json();
  return {child,url,health,stop:()=>child.kill()};
}
function request(method,id,params={}) {
  return {jsonrpc:'2.0',method,id,params};
}
async function post(url,body,sid,origin) {
  const headers={'content-type':'application/json'};
  if(sid)headers['mcp-session-id']=sid;
  if(origin)headers.origin=origin;
  return fetch(url,{method:'POST',headers,body:JSON.stringify(body)});
}
async function init(url,name,origin){
  const response=await post(url,request('initialize',1,
    {protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name,version:'1.0'}}),null,origin);
  return {response,id:response.headers.get('mcp-session-id')};
}
async function waitChildrenZero(health,timeout=4000){
  const end=Date.now()+timeout;
  while(Date.now()<end){if((await health()).children===0)return;await delay(100);}
  throw new Error('Backend children remain after session closure');
}
let bridge;
try {
  bridge=await startBridge();
  const a=await init(bridge.url,'fake-A');
  const b=await init(bridge.url,'fake-B');
  assert.equal(a.response.status,200);
  assert.equal(b.response.status,200);
  assert.equal((await bridge.health()).children,2);
  const deleted=await fetch(bridge.url,{method:'DELETE',headers:{'mcp-session-id':a.id}});
  assert.equal(deleted.status,200);
  assert.equal((await bridge.health()).sessions,1);
  assert.equal((await bridge.health()).children,2,'Closing process must retain capacity slot');
  assert.equal((await init(bridge.url,'fake-third')).response.status,503);
  const collision=await post(bridge.url,request('tools/list',4,
    {injectBackendRequest:true,marker:'real-client-response'}),b.id);
  assert.equal(collision.status,200);
  assert.equal((await collision.json()).result.marker,'real-client-response',
    'Backend-initiated request must never resolve a client request with the same ID');
  const timedOut=await post(bridge.url,request('tools/list',7,{delayMs:1800,marker:'old'}),b.id);
  assert.equal(timedOut.status,502);
  const reused=await post(bridge.url,request('tools/list',7,{marker:'new'}),b.id);
  assert.equal(reused.status,404,'Timed-out session must reject reused IDs');
  await waitChildrenZero(bridge.health);
  bridge.stop();

  bridge=await startBridge({DESKCOMMAND_HTTP_IDLE_MS:'1000',
    DESKCOMMAND_HTTP_REQUEST_TIMEOUT_MS:'3500'});
  const invalid=await fetch(bridge.url,{method:'POST',headers:{'content-type':'application/json'},
    body:'{not-json'});
  assert.equal(invalid.status,400);
  assert.equal((await invalid.json()).error.code,-32700);
  const denied=await init(bridge.url,'origin-denied','http://attacker.invalid');
  assert.equal(denied.response.status,403);
  assert.equal((await bridge.health()).children,0);
  const local=new URL(bridge.url);
  const permitted=await init(bridge.url,'origin-allowed','http://localhost:'+local.port);
  assert.equal(permitted.response.status,200);
  const slow=await post(bridge.url,request('tools/list',9,{delayMs:1500}),permitted.id);
  assert.equal(slow.status,200);
  await delay(250);
  assert.equal((await bridge.health()).sessions,1,'Idle timer must start at response completion');
  await delay(2450);
  assert.equal((await bridge.health()).sessions,0,'Idle session should expire');
  await waitChildrenZero(bridge.health);
  console.log('PASS: timeout ID invalidation, real child capacity, origin controls, malformed JSON, idle-after-response, backend reaping');
} catch(err) {
  console.error('FAIL: '+err.stack);process.exitCode=1;
} finally { if(bridge)bridge.stop(); }
