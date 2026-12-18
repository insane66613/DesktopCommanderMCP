import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/sdk/validation/ajv';
import {inspectSourceBatch,getImmutableBlobCacheMetrics} from '../dist/utils/coding-inspection.js';
import {outputSchemaForTool} from '../dist/output-schemas.js';
const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'dc-output-contract-'));
const repo=path.join(tmp,'repo'), clone=path.join(tmp,'clone');
const git=(...a)=>execFileSync('git',['-C',repo,...a],{encoding:'utf8'}).trim();
const hash=b=>createHash('sha256').update(b).digest('hex');
const validator=new AjvJsonSchemaValidator();
const validate=validator.getValidator(outputSchemaForTool('inspect_source_batch'));
const good=(value,label)=>{const r=validate(value);assert.equal(r.valid,true,label+': '+r.errorMessage);};
const bad=(value,label)=>{const r=validate(value);assert.equal(r.valid,false,label+' must be rejected');};
try{
  await fs.mkdir(path.join(repo,'src'),{recursive:true});
  git('init','-q','-b','main');git('config','user.name','Output Test');
  git('config','user.email','fixture@example.invalid');git('config','core.autocrlf','false');
  const A='A'.repeat(512),B='B'.repeat(512),C='C'.repeat(513);
  for(const [n,content] of [['a.ts',A],['b.ts',B],['over.ts',C],
    ['fn.ts','/* notice */\r\nexport function real() {\r\n  return "é漢";\r\n}\r\n']])
    await fs.writeFile(path.join(repo,'src',n),content);
  git('add','.');git('commit','-qm','fixture');
  const sha=git('rev-parse','HEAD'),range=n=>({path:'src/'+n+'.ts',startLine:1,endLine:1});
  const base={repoPath:repo,expectedCommit:sha,sourceEncoding:'exact_utf8',
    paginateRequests:true,dedupeBatchContent:true,responseMode:'compact',
    maxTotalBytes:512,maxEstimatedTokens:4000,requests:[range('a'),range('b'),range('a')]};
  const first=await inspectSourceBatch(base);
  good(first,'first page');assert.equal(first.nextRequestOffset,1);
  assert.equal(first.files[0].content,A);
  const second=await inspectSourceBatch({...base,requestOffset:1,
    expectedBatchFingerprint:first.batchFingerprint.toUpperCase()});
  good(second,'second page');assert.equal(second.files[0].content,B);
  assert.equal(second.nextRequestOffset,2);
  const third=await inspectSourceBatch({...base,requestOffset:2,
    expectedBatchFingerprint:first.batchFingerprint});
  good(third,'final page');assert.equal(third.paginationComplete,true);
  assert.equal(third.nextRequestOffset,null);
  assert.equal(third.files[0].content,A,'dedupe cannot cross page boundary');
  assert.equal([first,second,third].map(p=>p.files[0].content).join(''),A+B+A);
  for(const mutate of [
    {responseMode:'manifest'}, {dedupeBatchContent:false},
    {maxTotalBytes:1024},{maxEstimatedTokens:2000},{sourceEncoding:'normalized'},
    {requests:[range('b'),range('a'),range('a')]},
    {requests:[{...range('a'),knownSelectedSha256:hash(A)},range('b'),range('a')]},
  ])await assert.rejects(inspectSourceBatch({...base,...mutate,requestOffset:1,
    expectedBatchFingerprint:first.batchFingerprint}),/fingerprint mismatch/);
  assert.equal((await inspectSourceBatch({...base,requestOffset:2,
    expectedBatchFingerprint:first.batchFingerprint})).files[0].content,A,
    'stateless cursor permits deliberate random-access reread');
  execFileSync('git',['clone','-q',repo,clone]);
  const cloneFirst=await inspectSourceBatch({...base,repoPath:clone});
  assert.equal(cloneFirst.batchFingerprint,first.batchFingerprint,
    'fingerprint must be portable between equivalent clones');
  const limit={repoPath:repo,expectedCommit:sha,sourceEncoding:'exact_utf8',
    requests:[range('a')],maxTotalBytes:512};
  const exactly=await inspectSourceBatch(limit);good(exactly,'512 exact bytes');
  assert.equal(exactly.returnedBytes,512);
  await assert.rejects(inspectSourceBatch({...limit,requests:[range('over')],
    paginateRequests:true}),/aggregate byte budget/);
  await assert.rejects(inspectSourceBatch({...limit,maxEstimatedTokens:1}),
    /Estimated source tokens/);
  const omittedFirst=await inspectSourceBatch({...limit,requests:[
    {...range('a'),knownSelectedSha256:hash(A)},range('a')],dedupeBatchContent:true});
  good(omittedFirst,'known hash not a dedupe source');
  assert.equal(omittedFirst.files[0].omissionReason,'known_hash');
  assert.equal(omittedFirst.files[1].content,A);
  const manifest=await inspectSourceBatch({...limit,responseMode:'manifest',
    requests:[range('a'),range('a')]});
  good(manifest,'manifest');assert.equal(manifest.returnedBytes,0);
  assert.equal(manifest.omittedBytes,1024);
  assert.equal(manifest.files[0].selectedSha256,hash(A));
  const normalized=await inspectSourceBatch({repoPath:repo,expectedCommit:sha,
    requests:[{path:'src/fn.ts',startLine:2,endLine:3}]});
  good(normalized,'normalized legacy');
  assert.equal(normalized.files[0].contentEncoding,undefined);
  const symbol=await inspectSourceBatch({repoPath:repo,expectedCommit:sha,
    sourceEncoding:'exact_utf8',requests:[{kind:'symbol',path:'src/fn.ts',
      symbol:'real',followingLines:1}]});
  good(symbol,'exact symbol');
  assert.equal(symbol.files[0].sourceSymbol,'real');
  const poisoned=structuredClone(symbol);
  poisoned.files[0].unrecognizedInternalField=true;
  bad(poisoned,'unknown nested field');
  const graphValidator=validator.getValidator(outputSchemaForTool('query_context_index'));
  const graph={success:true,mode:'graph',repository:'aigentai',commit:sha,
    graphSha256:hash(A),indexTime:null,discoveryOnly:true,exactSourceNotReturned:true,
    matches:[{id:'x',label:'x',sourceFile:null}]};
  assert.equal(graphValidator(graph).valid,true);
  graph.matches[0].internalLeak='x';
  assert.equal(graphValidator(graph).valid,false);
  const cache=getImmutableBlobCacheMetrics();
  assert.ok(cache.entries<=64&&cache.blobBytes<=8*1024*1024,
    'process memory cache must remain capped');
  console.log('PASS: exact page contract, clone portability, 512/513, hashes, source schemas, omissions and cache bounds');
}finally{await fs.rm(tmp,{recursive:true,force:true,maxRetries:3,retryDelay:200})}
