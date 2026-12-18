import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectSourceBatch } from '../dist/utils/coding-inspection.js';
import { outputSchemaForTool } from '../dist/output-schemas.js';
const temp=await fs.mkdtemp(path.join(os.tmpdir(),'dc-preserve-'));
const repo=path.join(temp,'repo');
const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
try {
  await fs.mkdir(path.join(repo,'src'),{recursive:true});
  git('init','-q','-b','main');
  git('config','user.name','Preservation Test');
  git('config','user.email','context@example.invalid');
  const snippet='export function evidence() {\n  return "'+'A'.repeat(340)+'";\n}\n';
  for(let n=1;n<=3;n++)await fs.writeFile(path.join(repo,'src',n+'.ts'),snippet);
  git('add','.');git('commit','-qm','fixture');
  const commit=git('rev-parse','HEAD');
  const requests=[1,2,3].map(n=>({path:'src/'+n+'.ts',startLine:1,endLine:3}));
  const base={repoPath:repo,expectedCommit:commit,requests,sourceEncoding:'exact_utf8',maxTotalBytes:512};
  const input=await inspectSourceBatch({...base,paginateRequests:true,responseMode:'compact'});
  assert.equal(input.files.length,1);
  assert.equal(input.nextRequestOffset,1);
  assert.equal(input.requestOffset,0);
  assert.equal(input.paginationComplete,false);
  assert.match(input.batchFingerprint,/^[a-f0-9]{64}$/);
  assert.equal(input.files[0].content,snippet);
  const all=[...input.files]; let cursor=input.nextRequestOffset;
  while(cursor!==null){
    const page=await inspectSourceBatch({...base,paginateRequests:true,
      responseMode:'compact',requestOffset:cursor,
      expectedBatchFingerprint:input.batchFingerprint});
    assert.equal(page.batchFingerprint,input.batchFingerprint);
    assert.equal(page.requestOffset,cursor);
    all.push(...page.files);cursor=page.nextRequestOffset;
    if(page.paginationComplete)assert.equal(cursor,null);
  }
  assert.deepEqual(all.map(x=>x.path),requests.map(x=>x.path));
  assert.equal(all.map(x=>x.content).join(''),snippet.repeat(3));
  await assert.rejects(inspectSourceBatch({...base,paginateRequests:true,
    requestOffset:1,expectedBatchFingerprint:'f'.repeat(64)}),/fingerprint mismatch/);
  await assert.rejects(inspectSourceBatch({...base,requestOffset:1}),/requires paginateRequests/);
  await assert.rejects(inspectSourceBatch(base),/aggregate byte budget/);
  const manifest=await inspectSourceBatch({...base,responseMode:'manifest'});
  assert.equal(manifest.files.length,3);
  assert.equal(manifest.returnedBytes,0);
  assert.equal(manifest.omittedBytes,Buffer.byteLength(snippet)*3);
  assert.ok(manifest.files.every(f=>f.content===''&&f.contentOmitted&&
    f.omissionReason==='manifest_only'&&f.returnedBytes===0&&
    /^[a-f0-9]{64}$/.test(f.selectedSha256)));
  const duplicate=await inspectSourceBatch({...base,
    requests:[requests[0],requests[0]],dedupeBatchContent:true});
  assert.equal(duplicate.files.length,2);
  assert.equal(duplicate.files[0].content,snippet);
  assert.equal(duplicate.files[1].content,'');
  assert.equal(duplicate.files[1].contentOmitted,true);
  assert.equal(duplicate.files[1].omissionReason,'batch_duplicate');
  assert.equal(duplicate.returnedBytes,Buffer.byteLength(snippet));
  const legacyDuplicate=await inspectSourceBatch({...base,maxTotalBytes:2048,
    requests:[requests[0],requests[0]]});
  assert.equal(legacyDuplicate.returnedBytes,Buffer.byteLength(snippet)*2);
  const reuse=await inspectSourceBatch({...base,requests:[{
    ...requests[0],knownSelectedSha256:manifest.files[0].selectedSha256,
  }],responseMode:'compact'});
  assert.equal(reuse.files[0].omissionReason,'known_hash');
  assert.equal(reuse.returnedBytes,0);
  const typed=outputSchemaForTool('inspect_source_batch');
  assert.equal(typed.properties.files.items.additionalProperties,false);
  assert.equal(typed.properties.files.items.properties.byteStart.type,'integer');
  assert.equal(typed.properties.nextRequestOffset.type[1],'null');
  const graph=outputSchemaForTool('query_context_index');
  assert.equal(graph.properties.matches.items.additionalProperties,false);
  console.log('PASS: paginated exact Git evidence, deterministic cursor, manifest, hash reuse and typed outputs');
}finally{await fs.rm(temp,{recursive:true,force:true,maxRetries:3,retryDelay:200})}
