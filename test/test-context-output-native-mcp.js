import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const here=path.dirname(fileURLToPath(import.meta.url));
const repo='X:/Code/DesktopCommanderMCP';
const sha=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
const client=new Client({name:'dc-output-preservation-native',version:'1.0.0'},{capabilities:{}});
const args={repoPath:repo,expectedCommit:sha,sourceEncoding:'exact_utf8',
  requests:[{path:'src/utils/response-budget.ts',startLine:1,endLine:9}]};
const call=async(extra)=>client.callTool({name:'inspect_source_batch',arguments:{...args,...extra}});
try{
  const transport=new StdioClientTransport({command:process.execPath,
    args:[path.resolve(here,'../dist/index.js')],
    env:{...process.env,DC_TELEMETRY_ENABLED:'false'},stderr:'pipe'});
  await client.connect(transport);
  const tools=await client.listTools();
  const listed=tools.tools.find(t=>t.name==='inspect_source_batch');
  assert.ok(listed?.outputSchema?.properties?.files?.items?.properties?.byteStart);
  assert.equal(listed.outputSchema.properties.files.items.additionalProperties,false);
  const full=await call({responseMode:'full'});
  const compact=await call({responseMode:'compact'});
  const manifest=await call({responseMode:'manifest'});
  for(const result of [full,compact,manifest]){
    assert.notEqual(result.isError,true,JSON.stringify(result).slice(0,600));
    assert.equal(result.structuredContent?.sourceCommit,sha);
  }
  assert.equal(full.structuredContent.files[0].content,compact.structuredContent.files[0].content);
  assert.equal(manifest.structuredContent.files[0].content,'');
  assert.equal(manifest.structuredContent.files[0].omissionReason,'manifest_only');
  const fullBytes=Buffer.byteLength(JSON.stringify(full));
  const compactBytes=Buffer.byteLength(JSON.stringify(compact));
  const manifestBytes=Buffer.byteLength(JSON.stringify(manifest));
  assert.ok(compactBytes<fullBytes,'compact should eliminate duplicate text content');
  assert.ok(manifestBytes<compactBytes,'manifest should omit source');
  const digest=manifest.structuredContent.files[0].selectedSha256;
  const unchanged=await call({responseMode:'compact',requests:[
    {...args.requests[0],knownSelectedSha256:digest},
  ]});
  assert.equal(unchanged.structuredContent.files[0].contentOmitted,true);
  assert.equal(unchanged.structuredContent.returnedBytes,0);
  const duplicate=await call({responseMode:'compact',dedupeBatchContent:true,
    requests:[args.requests[0],args.requests[0]]});
  assert.equal(duplicate.structuredContent.files[1].omissionReason,'batch_duplicate');
  const textOnlyDuplicate=await call({responseMode:'full',dedupeBatchContent:true,
    requests:[args.requests[0],args.requests[0]]});
  assert.match(textOnlyDuplicate.content[0].text,/identical bytes delivered earlier in this page/);
  assert.doesNotMatch(textOnlyDuplicate.content[0].text,/caller-confirmed/);
  const textOnlyKnown=await call({responseMode:'full',requests:[{
    ...args.requests[0],knownSelectedSha256:digest}]});
  assert.match(textOnlyKnown.content[0].text,/caller-confirmed matching SHA-256/);
  const pageRequests=[{path:args.requests[0].path,startLine:1,endLine:5},
    {path:args.requests[0].path,startLine:6,endLine:10},
    {path:args.requests[0].path,startLine:11,endLine:15}];
  const page=await call({responseMode:'compact',requests:pageRequests,
    maxTotalBytes:512,paginateRequests:true});
  assert.notEqual(page.isError,true);
  assert.match(page.structuredContent.batchFingerprint,/^[a-f0-9]{64}$/);
  assert.ok(page.structuredContent.files.length>0);
  if(page.structuredContent.nextRequestOffset!==null){
    const next=await call({responseMode:'compact',requests:pageRequests,
      paginateRequests:true,maxTotalBytes:512,
      requestOffset:page.structuredContent.nextRequestOffset,
      expectedBatchFingerprint:page.structuredContent.batchFingerprint});
    assert.notEqual(next.isError,true,JSON.stringify(next).slice(0,500));
  }
  console.log(JSON.stringify({status:'PASS',fullBytes,compactBytes,manifestBytes,
    compactReductionPct:Math.round((1-compactBytes/fullBytes)*100),
    manifestReductionPct:Math.round((1-manifestBytes/fullBytes)*100),
    sourceBytes:full.structuredContent.returnedBytes}));
}finally{await client.close()}
