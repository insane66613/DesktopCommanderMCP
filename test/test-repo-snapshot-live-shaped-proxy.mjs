import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const proxy='X:/MCP/runtimes/mcp-proxy-0.14.0-20261103/Scripts/mcp-proxy.exe';
const node=process.execPath;
const tmp=await mkdtemp(path.join(os.tmpdir(),'ai017-prodproxy-'));
const repo=path.join(tmp,'repo');const git=(...a)=>execFileSync('git',['-C',repo,...a],{encoding:'utf8'}).trim();
const sha=b=>createHash('sha256').update(b).digest('hex');
const children=[];const clients=[];
async function port(){return await new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p))})})}
async function awaitClient(p) {
 const url=new URL('http://127.0.0.1:'+p+'/mcp');
 let last;
 for(let k=0;k<40;k++){
  const client=new Client({name:'ai017-real-proxy-'+p,version:'1.0'},{capabilities:{}});
  try {await client.connect(new StreamableHTTPClientTransport(url));clients.push(client);return client;}
  catch(err){last=err;try{await client.close()}catch{};await new Promise(r=>setTimeout(r,250))}
 }
 throw new Error('Proxy '+p+' failed startup: '+last?.message);
}
async function check(client,label,commit) {
 const list=await client.listTools();assert.ok(list.tools.some(x=>x.name==='create_repo_snapshot'));
 const result=await client.callTool({name:'create_repo_snapshot',arguments:{repoPath:repo,outputPath:path.join(tmp,label+'.zip'),paths:['small.ts'],expectedCommit:commit}});
 assert.notEqual(result.isError,true,JSON.stringify(result).slice(0,320));
 const link=result.content.find(x=>x.type==='resource_link');assert.ok(link,'resource_link required');
 const resource=await client.readResource({uri:link.uri});
 const b=Buffer.from(resource.contents[0].blob,'base64');
 assert.equal(sha(b),result.structuredContent.sha256);
 console.log('PASS: '+label+' live-shaped MCP proxy tool->resource read, '+b.length+' bytes');
 return link.uri;
}
try {
 await mkdir(repo);git('init','-q');git('config','user.name','Acceptance');git('config','user.email','accepted@example.invalid');
 await writeFile(path.join(repo,'small.ts'),Buffer.from('export const verified = true;\n'));
 git('add','small.ts');git('commit','-qm','fixture');const commit=git('rev-parse','HEAD');
 const p1=await port();const proc=spawn(proxy,['--host','127.0.0.1','--port',String(p1),'--',node,path.join(root,'dist/index.js')],{
  stdio:['ignore','pipe','pipe'],windowsHide:true});
 children.push(proc);
 const first=await awaitClient(p1);const uri=await check(first,'production_mcpproxy',commit);
 const secondIndependent=await awaitClient(p1);
 const exposed=await secondIndependent.listResources();
 assert.ok(!exposed.resources.some(item=>item.uri===uri),
  'unlisted bearer resource must never be publicly discoverable');
 const borrowed=await secondIndependent.readResource({uri});
 assert.equal(borrowed.contents.length,1,'the live proxy shares the backend and recognizes valid bearer tickets');
 let replayAllowed=false;
 try{await first.readResource({uri});replayAllowed=true}catch{}
 assert.equal(replayAllowed,false,'two-read limit must reject further replay');
 console.log('PASS: cross-client bearer capability is not listable and expires after two reads (not strict client binding)');
 const p2=await port(); const python='X:/MCP/runtimes/mcp-proxy-0.14.0-20261103/Scripts/python.exe';
 const portalBridge='X:/Deployments/SanityCloudPortal/portal-0e49ad0/tools/desktop_commander_resilient_client.py';
 const second=spawn(proxy,['--host','127.0.0.1','--port',String(p2),'--',python,portalBridge,'http://127.0.0.1:'+p1+'/mcp'],{
  stdio:['ignore','pipe','pipe'],windowsHide:true});
 children.push(second);
 const via=await awaitClient(p2);await check(via,'production_resilient_proxy_chain',commit);
}finally{
 for(const c of clients){try{await c.close()}catch{}}
 for(const c of children){if(c.pid){try{execFileSync('taskkill',['/PID',String(c.pid),'/T','/F'],{timeout:8000,stdio:'ignore',windowsHide:true})}catch{try{c.kill()}catch{}}}}
 await rm(tmp,{recursive:true,force:true});
}
