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
assert.equal(store.page('client-0',{receiptId:quotaTickets[0].receiptId}).success,
  true, 'unrelated binding retains its receipt at global capacity');
assert.equal(quotaTickets.at(-1),null,
  'new custody is refused when globally full rather than evicting foreigners');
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

// Session text is not a custody principal; server-owned transport instance is.
const { transportScopedSessionId } = await import('../dist/utils/response-evidence.js');
const t1 = {}, t2 = {};
const scopedA = transportScopedSessionId('collision', t1);
const scopedB = transportScopedSessionId('collision', t2);
assert.equal(scopedA, transportScopedSessionId('collision', t1));
assert.notEqual(scopedA, scopedB);
assert.equal(transportScopedSessionId('collision', undefined),undefined);
const scopedStore=new ResponseEvidenceStore();
const scopedTicket=scopedStore.put(scopedA,'read_file',result);
assert.equal(scopedStore.page(scopedA,{receiptId:scopedTicket.receiptId}).success,true);
assert.throws(()=>scopedStore.page(scopedB,{receiptId:scopedTicket.receiptId}),/invalid|expired/i);
scopedStore.clear();
// Flooding a single custody removes its own oldest entries; foreign custody survives.
const fair = new ResponseEvidenceStore();
const foreign = fair.put('other','read_file',result);
const floodTickets=[];
for(let i=0;i<14;i++) floodTickets.push(fair.put('flood','read_file',result));
assert.equal(fair.page('other',{receiptId:foreign.receiptId}).success,true);
assert.throws(()=>fair.page('flood',{receiptId:floodTickets[0].receiptId}),/invalid|expired/i);
assert.equal(fair.page('flood',{receiptId:floodTickets.at(-1).receiptId}).success,true);
assert(fair.metrics().entries<=5);
const otherKey='K'.repeat(43), floodKey='F'.repeat(43);
const oldKeyReceipt=fair.put(undefined,'read_multiple_files',result,otherKey);
for(let i=0;i<14;i++) fair.put(undefined,'read_file',result,floodKey);
assert.equal(fair.page(undefined,{receiptId:oldKeyReceipt.receiptId,evidenceKey:otherKey}).success,true);
assert(fair.metrics().bytes<=RESPONSE_EVIDENCE_TOTAL_BYTES);
// Producer lineage is stable across every page of a receipt and distinct per invocation.
const prod=fair.put('trace','read_file',result,undefined,undefined,
  {invocationId:'a'.repeat(32),requestId:'b'.repeat(32)});
const record=fair.page('trace',{receiptId:prod.receiptId});
assert.equal(record.invocationId,'a'.repeat(32));
assert.equal(record.sourceRequestId,'b'.repeat(32));
assert.equal(prod.invocationId,record.invocationId);
const prod2=fair.put('trace','read_file',result,undefined,undefined,
  {invocationId:'c'.repeat(32),requestId:'d'.repeat(32)});
assert.notEqual(prod2.invocationId,prod.invocationId);
// A global rejection may not evict existing evidence even from its own custody.
const congested = new ResponseEvidenceStore();
const keptReceipt = congested.put('existing','read_file',result);
for(let i=0;i<15;i++) congested.put('other-'+i,'read_file',{
  content:[{type:'text',text:'z'.repeat(490000)}]});
const beforeRefusal = congested.metrics();
assert.equal(congested.put('existing','read_file',{content:[{type:'text',text:'z'.repeat(2000000)}]}),null);
assert.equal(congested.page('existing',{receiptId:keptReceipt.receiptId}).success,true);
assert.deepEqual(congested.metrics(),beforeRefusal);
congested.clear();
fair.clear();
// Caller-prepared JSON is reused. This object must never be re-serialized.
const serialized=JSON.stringify(result);
const throwsIfSerialized={ toJSON(){throw Error('unnecessary second serialization')} };
const reused=fair.put('reused','read_file',throwsIfSerialized,undefined,serialized);
assert.equal(reused.sha256,sha(Buffer.from(serialized)));
// Rejected oversized writes never materialize a retained entry.
const count=fair.metrics();
assert.equal(fair.put('too-large','read_file',{content:[{type:'text',text:'x'.repeat(30*1024*1024)}]}),null);
assert.deepEqual(fair.metrics(),count);
fair.clear();
// Expired RAM must be zeroized by an unreferenced timer even with no access.
let idleNow = 1000, idleTask, unrefCount = 0;
const idleStore = new ResponseEvidenceStore(() => 0, () => idleNow,
  (run, delay) => {
    idleTask = {run, delay, unref(){unrefCount++}};
    return idleTask;
  },
  () => {});
const idleReceipt = idleStore.put('idle','read_file',clockFixture);
assert(idleReceipt && idleTask, 'expiry must schedule without a later read');
assert.equal(unrefCount,1,'timer must not keep process alive');
const idleBytes = idleStore.entries.get(idleReceipt.receiptId).bytes;
assert(idleBytes.some(value=>value!==0));
idleNow += RESPONSE_EVIDENCE_TTL_MS + 1;
idleTask.run(); // No page(), put(), or metrics() before zeroization.
assert(idleBytes.every(value=>value===0),'idle expiry must overwrite retained bytes');
assert.equal(idleStore.entries.size,0,'expired entry removed without access');
console.log('PASS idle expiry unref timer zeroizes bytes without a follow-up call');
console.log('PASS transport-scoped custody, fair per-binding quotas, source lineage, single serialization and oversize admission');

console.log('PASS session-bound response evidence, strict MCP JSON schema, lossless binary paging, expiry, quotas and failures');
