import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const here=path.dirname(fileURLToPath(import.meta.url));
const base=await fs.mkdtemp(path.join(os.tmpdir(),'dc-native-ctx-'));
const repo=path.join(base,'repo');
const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
let client;
try {
  await fs.mkdir(repo,{recursive:true});
  git('init','-q','-b','main');git('config','user.name','Native Context');
  git('config','user.email','native@example.invalid');
  await fs.writeFile(path.join(repo,'index.ts'),'export function locateProvider() {}\n');
  git('add','.');git('commit','-qm','fixture');
  const sha=git('rev-parse','HEAD');
  const folder=path.join(base,'graph-aigentai-'+sha.slice(0,12));
  const graphPath=path.join(folder,'snapshot','graphify-out','graph.json');
  await fs.mkdir(path.dirname(graphPath),{recursive:true});
  const graph=Buffer.from(JSON.stringify({nodes:[
    {id:'index_locate_provider',label:'locateProvider()',source_file:'index.ts'}
  ],links:[]}));
  await fs.writeFile(graphPath,graph);
  await fs.writeFile(path.join(folder,'manifest.json'),JSON.stringify({
    repository:repo,commit:sha,graphPath,
    graphSha256:createHash('sha256').update(graph).digest('hex'),
    indexTime:'2026-12-10T00:00:00Z'
  }));
  client=new Client({name:'dc-native-ctx',version:'1.0.0'},{capabilities:{}});
  const transport=new StdioClientTransport({command:process.execPath,
    args:[path.resolve(here,'../dist/index.js')],
    env:{...process.env,DESKCOMMAND_CONTEXT_INTELLIGENCE_ROOT:base,DC_TELEMETRY_ENABLED:'false'},
    stderr:'pipe'});
  await client.connect(transport);
  const tools=await client.listTools();
  const listed=tools.tools.find(t=>t.name==='query_context_index');
  assert.ok(listed,'Context query must be available through native MCP');
  assert.equal(listed.inputSchema?.type,'object');
  assert.equal(listed.outputSchema?.type,'object',
    'Native clients require a JSON-object context outputSchema');
  const found=await client.callTool({name:'query_context_index',arguments:{
    repository:'aigentai',mode:'graph',query:'locateProvider',maxResults:2}});
  assert.equal(found.isError,undefined,JSON.stringify(found).slice(0,1800));
  assert.equal(found.structuredContent?.commit,sha);
  assert.equal(found.structuredContent?.matches?.[0]?.sourceFile,'index.ts');
  const rejected=await client.callTool({name:'query_context_index',arguments:{
    repository:'aigentai',mode:'graph',query:'bad',maxResults:500}});
  assert.equal(rejected.isError,true,'Reject unbounded query');
  console.log('PASS native context tool discovery, exact graph provenance, bounded MCP result and schema rejection');
} finally {
  if(client) await client.close();
  await fs.rm(base,{recursive:true,force:true,maxRetries:3,retryDelay:200});
}
