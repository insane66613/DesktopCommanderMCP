// Reproducible isolated stdio benchmark. Never contacts production endpoints.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const here=path.dirname(fileURLToPath(import.meta.url));
const entry=process.argv[2] ? path.resolve(process.argv[2]) : path.join(here,'../dist/index.js');
const base=await fs.mkdtemp(path.join(os.tmpdir(),'dc-coding-bench-'));
const repo=path.join(base,'repo'), home=path.join(base,'home');
const sha=b=>createHash('sha256').update(b).digest('hex');
const git=(...a)=>execFileSync('git',['-C',repo,...a],{encoding:'utf8',windowsHide:true}).trim();
const stats=a=>{const s=[...a].sort((a,b)=>a-b);return {n:s.length,median:s[Math.floor(s.length/2)],p95:s[Math.ceil(s.length*.95)-1]}};
const client=new Client({name:'deskcommand-isolated-benchmark',version:'1.0.0'},{capabilities:{}});
const rows={};
async function sample(label,fn,n=5){
 const ms=[],bytes=[];
 for(let i=0;i<n;i++){const t=performance.now();const x=await fn(i);ms.push(performance.now()-t);bytes.push(Buffer.byteLength(JSON.stringify(x)));}
 rows[label]={latencyMs:stats(ms),serializedBytes:stats(bytes)};
}
async function call(name,args){const r=await client.callTool({name,arguments:args});assert.ok(!r.isError,JSON.stringify(r).slice(0,500));return r;}
try{
 await fs.mkdir(home);await fs.mkdir(path.join(repo,'src'),{recursive:true});
 git('init','-q');git('config','user.name','Benchmark Fixture');git('config','user.email','bench@example.invalid');git('config','core.autocrlf','false');
 const files=Array.from({length:5},(_,i)=>'src/f'+i+'.ts');
 for(const [i,f] of files.entries())await fs.writeFile(path.join(repo,f),Array.from({length:100},(_,j)=>'export const f'+i+'_'+j+' = '+j+';').join('\n')+'\n');
 const archiveFixture=Buffer.concat(Array.from({length:16384},(_,i)=>createHash('sha256').update(String(i)).digest())).toString('hex');
 await fs.writeFile(path.join(repo,'archive.txt'),archiveFixture);
 git('add','.');git('commit','-qm','fixture');const commit=git('rev-parse','HEAD');
 const log=path.join(base,'tests.log');await fs.writeFile(log,'===== TEST SUMMARY =====\nOverall Results:\nTotal tests: 262\n✓ Passed: 262\n✗ Failed: 0\n⚠️ Skipped checks: 5\nTotal duration: 742737ms\n');
 const transport=new StdioClientTransport({command:process.execPath,args:[entry],env:{...process.env,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,DC_TELEMETRY_ENABLED:'false'},stderr:'pipe'});
 await client.connect(transport);
 const requests=files.map(f=>({path:f,startLine:1,endLine:25}));
 const input={repoPath:repo,expectedCommit:commit,requests};
 const listed=await client.listTools();
 const schema=listed.tools.find(t=>t.name==='inspect_source_batch').inputSchema;
 const compact=!!schema.properties?.responseMode;
 const once=await call('inspect_source_batch',input);
 assert.equal(once.structuredContent.sourceCommit,commit);
 await sample('legacyFiveReads',async()=>{const r=[];for(const f of files)r.push(await call('read_file',{path:path.join(repo,f),offset:0,length:25}));return r;});
 await sample('fullBatch',()=>call('inspect_source_batch',input));
 if(compact){
 await sample('compactBatch',()=>call('inspect_source_batch',{...input,responseMode:'compact'}));
 const known=requests.map((r,i)=>({...r,knownSelectedSha256:once.structuredContent.files[i].selectedSha256}));
 await sample('knownHashBatch',async()=>{const r=await call('inspect_source_batch',{...input,responseMode:'compact',requests:known});assert.equal(r.structuredContent.returnedBytes,0);return r;});
 }
 await sample('identity',()=>call('inspect_repo_identity',{repoPath:repo}));
 await sample('runnerSummary',async()=>{const r=await call('summarize_test_log',{path:log,exitCode:0});if(compact){assert.deepEqual([r.structuredContent.passed,r.structuredContent.failed,r.structuredContent.skipped],[262,0,5]);assert.equal(r.structuredContent.countsComplete,true);}return r;});
 const single=!!listed.tools.find(t=>t.name==='create_repo_snapshot').inputSchema.properties?.resourceReadLimit;
 await sample('nativeArchive',async i=>{
 const r=await call('create_repo_snapshot',{repoPath:repo,expectedCommit:commit,paths:['archive.txt'],outputPath:path.join(base,'out'+i+'.zip'),...(single?{resourceReadLimit:1}:{})});
 const uri=r.content.find(x=>x.type==='resource_link').uri;
 const resource=await client.readResource({uri});
 const bytes=Buffer.from(resource.contents[0].blob,'base64');
 assert.equal(sha(bytes),r.structuredContent.sha256);
 assert.deepEqual(bytes,await fs.readFile(path.join(base,'out'+i+'.zip')));
 if(!single)await client.readResource({uri});
 return r;
 },3);
 const original=await fs.readFile(path.join(repo,files[0]));await fs.writeFile(path.join(repo,files[0]),original.toString().replace('= 0;','= 999;'));
 const patch=execFileSync('git',['-C',repo,'diff','--',files[0]]);await fs.writeFile(path.join(repo,files[0]),original);
 const patchPath=path.join(base,'change.patch');await fs.writeFile(patchPath,patch);const branch=git('branch','--show-current');
 await sample('patchStage',async i=>{const stage=path.join(base,'stage'+i);const r=await call('stage_repo_patch',{repoPath:repo,expectedCommit:commit,expectedBranch:branch,patchPath,expectedPatchSha256:sha(patch),allowedPaths:[files[0]],stagingPath:stage});assert.equal(r.structuredContent.published,false);assert.equal(git('status','--porcelain'),'');git('worktree','remove','--force',stage);return r;},3);
 console.log(JSON.stringify({entry,commit,toolCount:listed.tools.length,method:'isolated stdio; serialized JSON response bytes, not tokenizer counts',rows},null,2));
} finally {await client.close().catch(()=>{});await fs.rm(base,{recursive:true,force:true});}
