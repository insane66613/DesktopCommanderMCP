import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const here=path.dirname(fileURLToPath(import.meta.url));
const client=new Client({name:'dc-native-overflow-proof',version:'1.0.0'},{capabilities:{}});
const secret=randomBytes(32).toString('base64url');
const sha=b=>createHash('sha256').update(b).digest('hex');
const transport=new StdioClientTransport({command:process.execPath,
  args:[path.resolve(here,'../dist/index.js')],
  env:{...process.env,DC_TELEMETRY_ENABLED:'false'},stderr:'pipe'});
try{
  await client.connect(transport);
  const listed=await client.listTools();
  assert.ok(listed.tools.find(x=>x.name==='read_response_evidence_page'));
  const fixturePaths=[
    path.resolve(here,'../src/server.ts'),
    path.resolve(here,'../src/output-schemas.ts'),
    path.resolve(here,'../src/utils/coding-inspection.ts'),
  ];
  for(const fixture of fixturePaths){
    assert.ok(existsSync(fixture),`Native test fixture missing: ${fixture}`);
  }
  const opts={name:'read_multiple_files',arguments:{paths:fixturePaths},
    _meta:{deskcommandPreserveResponse:true,deskcommandEvidenceKey:secret}};
  const response=await client.callTool(opts);
  assert.notEqual(response.isError,true,'Large read-only call rejected: '+
    JSON.stringify(response).slice(0,250));
  const ticket=response.structuredContent?.responseEvidence;
  assert.ok(ticket,'Opted-in oversized native output did not return an evidence receipt. '+
    JSON.stringify(response.structuredContent??{}).slice(0,220));
  assert.equal(ticket.evidenceKeyRequired,true);
  assert.equal(ticket.sameSessionRequired,false);
  assert.ok(ticket.totalBytes>32768&&ticket.totalBytes<=2*1024*1024);
  const fail=await client.callTool({name:'read_response_evidence_page',
    arguments:{receiptId:ticket.receiptId,evidenceKey:randomBytes(32).toString('base64url')}});
  assert.equal(fail.isError,true,'Foreign proof must be rejected');
  const chunks=[];let offset=0;let count=0;
  do {
    const part=await client.callTool({name:'read_response_evidence_page',
      arguments:{receiptId:ticket.receiptId,evidenceKey:secret,
        offset,maxBytes:6144,expectedSha256:ticket.sha256}});
    assert.notEqual(part.isError,true,JSON.stringify(part).slice(0,400));
    const body=part.structuredContent;
    assert.equal(body.offset,offset);
    const bytes=Buffer.from(body.data,'base64');
    assert.equal(bytes.length,body.returnedBytes);
    assert.equal(sha(bytes),body.pageSha256);
    chunks.push(bytes);
    offset=body.nextOffset;
    assert(++count<400,'Bounded page count exceeded');
  }while(offset!==null);
  const total=Buffer.concat(chunks);
  assert.equal(total.length,ticket.totalBytes);
  assert.equal(sha(total),ticket.sha256);
  const recovered=JSON.parse(total.toString('utf8'));
  assert.ok(recovered.content.length>0,'Original MCP result must be recovered');
  assert.ok(total.toString().includes('outputSchemaForTool'),
    'Recovered evidence must contain authentic source content');
  console.log(JSON.stringify({status:'PASS',responseBytes:ticket.totalBytes,
    pages:count,sha256:ticket.sha256,methods:'native stdio + stateless proof',tools:listed.tools.length}));
}finally{await client.close()}
