import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const tmp=await mkdtemp(path.join(os.tmpdir(),'ai017-affinity-'));
const repo=path.join(tmp,'repo');
const git=(...a)=>execFileSync('git',['-C',repo,...a],{encoding:'utf8'}).trim();
let bridge;const clients=[];
async function connect(url,name) {
 const c=new Client({name,version:'1'},{capabilities:{}});
 const t=new StreamableHTTPClientTransport(url);
 await c.connect(t);clients.push(c);return c;
}
try{
 await mkdir(repo);git('init','-q');git('config','user.name','Test');git('config','user.email','test@example.invalid');
 await writeFile(path.join(repo,'a.txt'),'repository source\n');
 git('add','a.txt');git('commit','-qm','fixture');
 const sha=git('rev-parse','HEAD');
 bridge=spawn(process.execPath,[path.join(root,'dist','http-mcp-bridge.mjs')],{
  cwd:root,env:{...process.env,DESKCOMMAND_HTTP_PORT:'0',DESKCOMMAND_HTTP_MAX_SESSIONS:'2'},stdio:['ignore','pipe','pipe'],windowsHide:true,
 });
 let timeout;
 const ready=await Promise.race([
  new Promise((resolve,reject)=>{
   createInterface({input:bridge.stdout}).on('line',line=>{
    if(line.startsWith('MCP_HTTP_READY='))resolve(JSON.parse(line.slice(15)));
   });
   bridge.once('exit',code=>reject(Error('Exited before startup '+code)));
  }),
  new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('startup timeout')),12000)})
 ]);
 clearTimeout(timeout);
 const url=new URL('http://127.0.0.1:'+ready.port+'/mcp');
 const a=await connect(url,'affinity-a');const b=await connect(url,'affinity-b');
 const resp=await a.callTool({name:'create_repo_snapshot',arguments:{repoPath:repo,outputPath:path.join(tmp,'snapshot.zip'),paths:['a.txt'],expectedCommit:sha}});
 const link=resp.content.find(x=>x.type==='resource_link');assert.ok(link);
 assert.ok((await a.readResource({uri:link.uri})).contents[0].blob);
 let blocked=false;
 try{await b.readResource({uri:link.uri})}catch{blocked=true}
 assert.equal(blocked,true,'cross-session resource must remain inaccessible');
 console.log('PASS: resource ticket is session-local, cross-session reads refused');
} finally{
 for(const c of clients){try{await c.close()}catch{}}
 if(bridge&&!bridge.killed)bridge.kill();
 await rm(tmp,{recursive:true,force:true});
}
