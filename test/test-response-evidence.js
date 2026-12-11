import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ResponseEvidenceStore, RESPONSE_EVIDENCE_MAX_BYTES,
  RESPONSE_EVIDENCE_TOTAL_BYTES, RESPONSE_EVIDENCE_MAX_ENTRIES,
  RESPONSE_EVIDENCE_TTL_MS, RESPONSE_EVIDENCE_PAGE_BYTES } from '../dist/utils/response-evidence.js';
import { outputSchemaForTool } from '../dist/output-schemas.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
const sha = data => createHash('sha256').update(data).digest('hex');
let now = 100000;
const store = new ResponseEvidenceStore(() => now, () => now);
const contents = '\"\\😀é漢\n'.repeat(16000);
const result = { content: [{type:'text',text:contents}],
  structuredContent:{ success:true, content:contents, status:'DONE', items:[{raw:contents}]} };
const expected = Buffer.from(JSON.stringify(result),'utf8');
assert(expected.length > 32768);
assert(expected.length <= RESPONSE_EVIDENCE_MAX_BYTES);
assert.equal(store.put(undefined,'read_file',result),null,'session required');
assert.equal(store.put('client-A','read_file',{...result,isError:true}),null,'error rejected');
const ticket = store.put('client-A','read_file',result);
assert.match(ticket.receiptId,/^[A-Za-z0-9_-]{43}$/);
assert.equal(ticket.storage,'process_memory');
assert.equal(ticket.sameSessionRequired,true);
assert.equal(ticket.totalBytes,expected.length);
assert.equal(ticket.sha256,sha(expected));
assert.equal(store.metrics().entries,1);
assert.throws(()=>store.page('client-B',{receiptId:ticket.receiptId}),/invalid|expired/i);
assert.throws(()=>store.page(undefined,{receiptId:ticket.receiptId}),/invalid|expired/i);
assert.throws(()=>store.page('client-A',{receiptId:'x'}),/invalid|expired/i);
assert.throws(()=>store.page('client-A',{receiptId:ticket.receiptId,
  expectedSha256:'f'.repeat(64)}),/digest mismatch/);
assert.throws(()=>store.page('client-A',{receiptId:ticket.receiptId,offset:-1}),/bounds/);
assert.throws(()=>store.page('client-A',{receiptId:ticket.receiptId,
  maxBytes:RESPONSE_EVIDENCE_PAGE_BYTES+1}),/bounds/);
const validate = new AjvJsonSchemaValidator()
  .getValidator(outputSchemaForTool('read_response_evidence_page'));
let offset=0,pages=0;
const chunks=[];
while(offset<expected.length){
  const page=store.page('client-A',{receiptId:ticket.receiptId,
    offset,maxBytes:4096,expectedSha256:ticket.sha256.toUpperCase()});
  const valid=validate(page);
  assert.equal(valid.valid,true,valid.errorMessage);
  assert.equal(page.offset,offset);
  assert.equal(page.sha256,ticket.sha256);
  const chunk=Buffer.from(page.data,'base64');
  assert.equal(chunk.length,page.returnedBytes);
  assert.equal(page.pageSha256,sha(chunk));
  chunks.push(chunk);
  offset=page.nextOffset===null?expected.length:page.nextOffset;
  assert(++pages<600,'bounded pagination must terminate');
}
assert(Buffer.concat(chunks).equals(expected),'byte-exact full JSON reconstruction');
assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()),result);
const clone=structuredClone(store.page('client-A',{receiptId:ticket.receiptId}));
clone.private='should reject';
assert.equal(validate(clone).valid,false,'unexpected fields rejected');
assert.equal(store.metrics().entries,1);
now+=RESPONSE_EVIDENCE_TTL_MS+1;
assert.throws(()=>store.page('client-A',{receiptId:ticket.receiptId}),/invalid|expired/i);
assert.deepEqual(store.metrics(),{entries:0,bytes:0});
const proofA='A'.repeat(43), proofB='B'.repeat(43);
const stateless=store.put(undefined,'read_multiple_files',result,proofA);
assert.equal(stateless.sameSessionRequired,false);
assert.equal(stateless.evidenceKeyRequired,true);
assert.equal(store.page(undefined,{receiptId:stateless.receiptId,
  evidenceKey:proofA}).sha256,stateless.sha256);
assert.throws(()=>store.page(undefined,{receiptId:stateless.receiptId}),
  /invalid|expired/i);
assert.throws(()=>store.page(undefined,{receiptId:stateless.receiptId,
  evidenceKey:proofB}),/invalid|expired/i);
assert.equal(store.put(undefined,'read_multiple_files',result,'short'),null);
assert.throws(()=>store.page('session-A',{receiptId:stateless.receiptId,
  evidenceKey:proofA}),/invalid|expired/i);
store.discard(stateless.receiptId);
assert.deepEqual(store.metrics(),{entries:0,bytes:0});
// A caller-supplied proof must never downgrade an available transport session.
const stateful=store.put('session-A','read_file',result,proofA);
assert.equal(stateful.sameSessionRequired,true);
assert.equal(stateful.evidenceKeyRequired,false);
assert.equal(store.page('session-A',{receiptId:stateful.receiptId}).sha256,stateful.sha256);
assert.equal(store.page('session-A',{receiptId:stateful.receiptId,
  evidenceKey:proofB}).sha256,stateful.sha256);
assert.throws(()=>store.page('session-B',{receiptId:stateful.receiptId,
  evidenceKey:proofA}),/invalid|expired/i);
assert.throws(()=>store.page(undefined,{receiptId:stateful.receiptId,
  evidenceKey:proofA}),/invalid|expired/i);
store.discard(stateful.receiptId);
assert.deepEqual(store.metrics(),{entries:0,bytes:0});
assert.equal(store.put('client-A','read_file',{content:[{type:'text',
  text:'a'.repeat(RESPONSE_EVIDENCE_MAX_BYTES+1)}]}),null,'reject oversized');
const quotaTickets=[];
for(let i=0;i<RESPONSE_EVIDENCE_MAX_ENTRIES+10;i++)
  quotaTickets.push(store.put('client-'+i,'list_directory',{content:[{type:'text',
    text:String(i).repeat(500000)}]}));
const metrics=store.metrics();
assert(metrics.entries<=RESPONSE_EVIDENCE_MAX_ENTRIES);
assert(metrics.bytes<=RESPONSE_EVIDENCE_TOTAL_BYTES);
assert.throws(()=>store.page('client-0',{receiptId:quotaTickets[0].receiptId}),
  /invalid|expired/i,'oldest receipt must be inaccessible after quota eviction');
const newest=quotaTickets.at(-1);
assert.equal(store.page('client-'+(RESPONSE_EVIDENCE_MAX_ENTRIES+9),
  {receiptId:newest.receiptId}).success,true,'newest receipt survives quota eviction');
store.clear();
assert.deepEqual(store.metrics(),{entries:0,bytes:0});
// Elapsed retention must resist system-clock corrections in either direction.
let wall = Date.UTC(2026, 11, 10, 22, 0, 0);
let elapsed = 1000;
const rollbackStore = new ResponseEvidenceStore(() => wall, () => elapsed);
const clockFixture = {content:[{type:'text',text:'confidential bounded evidence'}]};
const rollbackTicket = rollbackStore.put('rollback','read_file',clockFixture);
assert.equal(rollbackTicket.expiresAt,
  new Date(wall+RESPONSE_EVIDENCE_TTL_MS).toISOString(),
  'expiresAt is informational wall-clock timestamp');
wall -= 60*60*1000;
elapsed += RESPONSE_EVIDENCE_TTL_MS+1;
assert.throws(()=>rollbackStore.page('rollback',{receiptId:rollbackTicket.receiptId}),
  /invalid|expired/i,'backward system clock correction must not extend retention');
assert.deepEqual(rollbackStore.metrics(),{entries:0,bytes:0});

wall = Date.UTC(2026, 11, 10, 22, 0, 0);
elapsed = 10000;
const forwardStore = new ResponseEvidenceStore(() => wall, () => elapsed);
const forwardTicket = forwardStore.put('forward','read_file',clockFixture);
wall += 365*24*60*60*1000;
elapsed += RESPONSE_EVIDENCE_TTL_MS-1;
assert.equal(forwardStore.page('forward',{receiptId:forwardTicket.receiptId}).success,true,
  'forward system clock jump must not prematurely expire valid evidence');
assert.equal(forwardStore.metrics().entries,1);
elapsed += 2;
assert.throws(()=>forwardStore.page('forward',{receiptId:forwardTicket.receiptId}),
  /invalid|expired/i,'monotonic deadline must still expire at fixed elapsed age');
assert.deepEqual(forwardStore.metrics(),{entries:0,bytes:0});
console.log('PASS session-bound response evidence, strict MCP JSON schema, lossless binary paging, expiry, quotas and failures');
