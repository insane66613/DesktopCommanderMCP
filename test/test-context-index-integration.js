import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {queryContextIndex,verifiedContextStore} from '../dist/utils/context-intelligence.js';
import {ContextIndexArgsSchema} from '../dist/tools/schemas.js';

const base=await fs.mkdtemp(path.join(os.tmpdir(),'dc-context-graph-'));
const repo=path.join(base,'repo');
const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
try {
  await fs.mkdir(path.join(repo,'src'),{recursive:true});
  git('init','-q','-b','main');git('config','user.name','Graph Test');
  git('config','user.email','graph@example.invalid');
  await fs.writeFile(path.join(repo,'src','a.py'),'def search_provider():\n  return 1\n');
  git('add','.');git('commit','-qm','fixture');
  const commit=git('rev-parse','HEAD');
  const dir=path.join(base,'graph-aigentai-'+commit.slice(0,12));
  const graphPath=path.join(dir,'snapshot','graphify-out','graph.json');
  await fs.mkdir(path.dirname(graphPath),{recursive:true});
  const nodes=[{id:'src_a_search_provider',label:'search_provider()',source_file:'src/a.py'}];
  const graph=Buffer.from(JSON.stringify({nodes,links:[]}));
  await fs.writeFile(graphPath,graph);
  const digest=createHash('sha256').update(graph).digest('hex');
  const manifestPath=path.join(dir,'manifest.json');
  const manifest={repository:repo,commit,ref:'refs/heads/main',
    graphPath,graphSha256:digest,indexTime:'2026-12-10T20:00:00Z'};
  await fs.writeFile(manifestPath,JSON.stringify(manifest));
  const input={repository:'aigentai',mode:'graph',query:'search_provider',maxResults:3};
  assert.equal(ContextIndexArgsSchema.parse(input).query,'search_provider');
  const result=queryContextIndex(input,base);
  assert.equal(result.matches.length,1);
  assert.equal(result.matches[0].sourceFile,'src/a.py');
  assert.equal(result.commit,commit);
  assert.equal(result.exactSourceNotReturned,true);
  await assert.rejects(async()=>queryContextIndex({...input,repository:'other'},base),/Unknown canonical/);
  await assert.rejects(async()=>queryContextIndex({...input,query:'x'},base),/Query outside/);
  await assert.rejects(async()=>queryContextIndex({...input,maxResults:20},base),/maxResults/);
  // A Graphify A index must not authorize a Context Mode store labeled B.
  const store=path.join(base,'stores','scctx-aigentai-'+commit.slice(0,12));
  const dbPath=path.join(store,'content','1234567890abcdef.db');
  await fs.mkdir(path.dirname(dbPath),{recursive:true});
  const db=Buffer.from('synthetic FTS5 bytes: never searched by CLI');
  await fs.writeFile(dbPath,db);
  const receipt={repository:repo,commit:'f'.repeat(40),graphSha256:digest,
    contextModeVersion:'1.0.162',files:[{path:'content/1234567890abcdef.db',
      sha256:createHash('sha256').update(db).digest('hex'),bytes:db.length}]};
  const receiptPath=path.join(store,'manifest.json');
  await fs.writeFile(receiptPath,JSON.stringify(receipt));
  assert.throws(()=>verifiedContextStore(base,'aigentai',repo,commit,digest),/provenance/);
  await assert.rejects(async()=>queryContextIndex({...input,mode:'context'},base),/provenance/);
  receipt.commit=commit;
  await fs.writeFile(receiptPath,JSON.stringify(receipt));
  const verified=verifiedContextStore(base,'aigentai',repo,commit,digest);
  assert.equal(verified.dir,store);
  assert.equal(verified.manifestSha256.length,64);
  await fs.writeFile(dbPath,Buffer.from('tampered'));
  assert.throws(()=>verifiedContextStore(base,'aigentai',repo,commit,digest),/digest mismatch/);
  await fs.writeFile(graphPath,Buffer.from('{"nodes":[]}'));
  await assert.rejects(async()=>queryContextIndex(input,base),/checksum mismatch/);
  await fs.writeFile(graphPath,graph);
  git('commit','--allow-empty','-qm','updated HEAD');
  await assert.rejects(async()=>queryContextIndex(input,base),/stale or ambiguous/);
  console.log('PASS context graph discovery: bounded identity, query, checksum, stale main, repo alias and Zod');
} finally {
  await fs.rm(base,{recursive:true,force:true,maxRetries:3,retryDelay:200});
}
