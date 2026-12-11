import assert from 'node:assert/strict';
import { boundedSerializeJson, budgetToolResponse, MAX_TOOL_RESPONSE_BYTES,
  boundedText } from '../dist/utils/response-budget.js';
import { RESPONSE_EVIDENCE_MAX_BYTES } from '../dist/utils/response-evidence.js';
const exact = {content:[{type:'text',text:'☃ 😁 \\ \n \t "'}],
  structuredContent:{nested:{x:1,y:null},small: ['a','\\uD800','👍'],z:true}};
const ordinary = JSON.stringify(exact);
const accepted = boundedSerializeJson(exact,RESPONSE_EVIDENCE_MAX_BYTES);
assert.equal(accepted.json,ordinary,'bounded serializer must preserve native JSON bytes');
assert.equal(accepted.bytes,Buffer.byteLength(ordinary,'utf8'));
assert.equal(accepted.exceeded,false);
assert.equal(accepted.examinedCodeUnits>0,true);
const source='\n\\😈漢'.repeat(3*1024*1024);
const oversize = {content:[{type:'text',text:source}], structuredContent:{success:true}};
const refused=boundedSerializeJson(oversize,RESPONSE_EVIDENCE_MAX_BYTES);
assert.equal(refused.exceeded,true,'reject overflow before serializing whole source');
assert.equal(refused.json,undefined);
assert.equal(refused.bytes,RESPONSE_EVIDENCE_MAX_BYTES+1);
assert(refused.examinedCodeUnits<=RESPONSE_EVIDENCE_MAX_BYTES+40,
  'must stop scanning bounded prefix, not entire huge string');
const fallback=budgetToolResponse(oversize,refused.bytes);
assert(Buffer.byteLength(JSON.stringify(fallback),'utf8')<=MAX_TOOL_RESPONSE_BYTES,
  'existing response budget remains bounded after evidence rejection');
assert.match(fallback.content[0].text,/Response limited/);
assert(!fallback.structuredContent?.responseEvidence);
assert(boundedText('😈'.repeat(800000),64).length<64,
  'compaction must not materialize entire oversized input');
const near={content:[{type:'text',text:'x'.repeat(128*1024)}]};
const match=boundedSerializeJson(near,RESPONSE_EVIDENCE_MAX_BYTES);
assert.equal(match.json,JSON.stringify(near),'admitted large reads must be exact');
assert.match(match.json, /x{100}/);
assert.throws(()=>boundedSerializeJson({toJSON(){throw Error('toJSON fail')}},
  RESPONSE_EVIDENCE_MAX_BYTES),/toJSON fail/);
assert.throws(()=>boundedSerializeJson({cycle:null,...(()=>{const c={};c.self=c;return c})()},
  RESPONSE_EVIDENCE_MAX_BYTES),/circular/i);
for(const delta of [-40,-5,0,1,40]){
  const edge={content:[{type:'text',text:'X'.repeat(RESPONSE_EVIDENCE_MAX_BYTES+delta)}]};
  const native=JSON.stringify(edge);
  const guarded=boundedSerializeJson(edge,RESPONSE_EVIDENCE_MAX_BYTES);
  assert.equal(guarded.exceeded,Buffer.byteLength(native,'utf8')>RESPONSE_EVIDENCE_MAX_BYTES,
    'must not reject eligible exact JSON at the 2MiB boundary');
  if(!guarded.exceeded)assert.equal(guarded.json,native);
}
for(const copies of [8,16,32,64,128]){
  const template={content:[{items:Array(copies).fill({text:''})}]};
  const baseBytes=Buffer.byteLength(JSON.stringify(template),'utf8');
  const alias={text:'Q'.repeat(Math.floor((RESPONSE_EVIDENCE_MAX_BYTES-baseBytes)/copies))};
  const aliased={content:[{items:Array(copies).fill(alias)}]};
  const nativeAlias=JSON.stringify(aliased);
  const boundedAlias=boundedSerializeJson(aliased,RESPONSE_EVIDENCE_MAX_BYTES);
  assert.equal(boundedAlias.exceeded,
    Buffer.byteLength(nativeAlias,'utf8')>RESPONSE_EVIDENCE_MAX_BYTES,
    'shared noncyclic object aliases must not accumulate commas across occurrences');
  if(!boundedAlias.exceeded)assert.equal(boundedAlias.json,nativeAlias);
}

// Root non-serializable values must NOT be misclassified as 2 MiB overflows.
for (const unserializable of [undefined, () => {}, Symbol('s'), { toJSON() { return undefined; } }]) {
  const res = boundedSerializeJson(unserializable, 1024);
  assert.equal(res.exceeded, false, 'non-serializable root must not report exceeded=true');
  assert.equal(res.json, undefined);
  assert.equal(res.bytes, 0);
}

// Custom toJSON, Date, Buffer, throwing getters, BigInt, and unsupported non-JSON objects.
const dateSample = { at: new Date('2026-12-11T00:00:00.000Z'), buf: Buffer.from('hi'),
  custom: { toJSON() { return { ok: true, n: 42 }; } } };
const dateNative = JSON.stringify(dateSample);
const dateBounded = boundedSerializeJson(dateSample, RESPONSE_EVIDENCE_MAX_BYTES);
assert.equal(dateBounded.exceeded, false);
assert.equal(dateBounded.json, dateNative);
assert.equal(dateBounded.bytes, Buffer.byteLength(dateNative, 'utf8'));

const throwingGetter = {};
Object.defineProperty(throwingGetter, 'bad', { enumerable: true, get() { throw new Error('getter fail'); } });
assert.throws(() => boundedSerializeJson(throwingGetter, RESPONSE_EVIDENCE_MAX_BYTES), /getter fail/);
assert.throws(() => boundedSerializeJson({ n: 1n }, RESPONSE_EVIDENCE_MAX_BYTES), /BigInt/);
assert.throws(() => boundedSerializeJson({ m: new Map([['a', 1]]) }, RESPONSE_EVIDENCE_MAX_BYTES), /Non-JSON object/);

// Sparse arrays and large dense arrays.
// eslint-disable-next-line no-sparse-arrays
const sparseSmall = [1, , 3, undefined, () => {}, Symbol('x')];
assert.equal(boundedSerializeJson(sparseSmall, 1024).json, JSON.stringify(sparseSmall));
const sparseHuge = new Array(10_000_000);
const sparseRejected = boundedSerializeJson(sparseHuge, RESPONSE_EVIDENCE_MAX_BYTES);
assert.equal(sparseRejected.exceeded, true);
assert.equal(sparseRejected.json, undefined);
assert(sparseRejected.examinedCodeUnits <= RESPONSE_EVIDENCE_MAX_BYTES);

const denseHuge = Array(3_000_000).fill(1);
const denseRejected = boundedSerializeJson(denseHuge, RESPONSE_EVIDENCE_MAX_BYTES);
assert.equal(denseRejected.exceeded, true);
assert.equal(denseRejected.json, undefined);

// Deeply nested structures.
let deep = { leaf: 'end\n"漢😀' };
for (let d = 0; d < 120; d++) deep = { idx: d, child: [deep] };
const deepNative = JSON.stringify(deep);
const deepBounded = boundedSerializeJson(deep, RESPONSE_EVIDENCE_MAX_BYTES);
assert.equal(deepBounded.exceeded, false);
assert.equal(deepBounded.json, deepNative);
assert.equal(deepBounded.bytes, Buffer.byteLength(deepNative, 'utf8'));

// Surrogate-pair exactness in boundedText.
assert.equal(boundedText('😀😀😀', 10), '😀😀');
assert.equal(boundedText('a😀b', 7), 'a😀');
assert.equal(boundedText('abc', 1), '');

// Exact-byte boundary checks across ASCII, multibyte UTF-8, lone surrogates, controls, U+2028/2029, and skipped keys.
const boundarySamples = [
  { s: 'ascii-1234567890' },
  { s: 'é漢😈😀€' },
  { s: '\uD800\uDC00-\uD800-\uDC00' },
  { s: '\x00\x01\x08\t\n\x0b\f\r\x1f\u2028\u2029"\\' },
  { keep: 1, skipU: undefined, skipFn: () => {}, skipSym: Symbol('z'), arr: [1, undefined, , 'x'] },
];
for (const sample of boundarySamples) {
  const native = JSON.stringify(sample);
  const exactBytes = Buffer.byteLength(native, 'utf8');
  if (exactBytes > 16) {
    assert.equal(boundedSerializeJson(sample, exactBytes - 1).exceeded, true);
  }
  const atLimit = boundedSerializeJson(sample, exactBytes);
  assert.equal(atLimit.exceeded, false);
  assert.equal(atLimit.json, native);
  assert.equal(atLimit.bytes, exactBytes);
  const aboveLimit = boundedSerializeJson(sample, exactBytes + 1);
  assert.equal(aboveLimit.exceeded, false);
  assert.equal(aboveLimit.json, native);
}

// Deterministic seeded differential fuzzing (5,000 cases) with exact-byte boundary checks.
let seed = 0x51a7c3d1;
const rnd = (n) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
const fuzzChars = ['a', 'Z', '\\', '"', '\n', '\t', '\r', '\b', '\f', '\x00', '\x1f', 'é', '漢', '😄', '\u2028', '\u2029', '\uD800', '\uDC00'];
const fuzzStr = () => { let s = ''; for (let i = 0, n = rnd(14); i < n; i++) s += fuzzChars[rnd(fuzzChars.length)]; return s; };
const fuzzVal = (depth) => {
  if (depth > 3) return [null, true, false, 0, -0, 42, 1.5, 1e30, NaN, Infinity, undefined, fuzzStr()][rnd(12)];
  const kind = rnd(8);
  if (kind < 4) return [null, true, false, 0, -0, 1e21, NaN, undefined, () => {}, Symbol('s'), fuzzStr()][rnd(11)];
  if (kind === 4) {
    const len = rnd(7);
    const arr = new Array(len);
    for (let i = 0; i < len; i++) if (rnd(5) !== 0) arr[i] = fuzzVal(depth + 1);
    return arr;
  }
  if (kind === 5) {
    const tag = fuzzStr();
    return { toJSON() { return { tag, ok: true }; } };
  }
  const obj = {};
  for (let i = 0, n = rnd(6); i < n; i++) obj[fuzzStr()] = fuzzVal(depth + 1);
  return obj;
};
const sharedLeaf = { shared: 'é漢😀' };
for (let i = 0; i < 5000; i++) {
  const payload = { content: [{ type: 'text', text: fuzzStr() }],
    structuredContent: { sample: fuzzVal(0), aliases: [sharedLeaf, sharedLeaf] } };
  const native = JSON.stringify(payload);
  const exactBytes = Buffer.byteLength(native, 'utf8');
  const fit = boundedSerializeJson(payload, exactBytes);
  assert.equal(fit.exceeded, false, `fuzz fit case ${i}`);
  assert.equal(fit.json, native, `fuzz json mismatch case ${i}`);
  assert.equal(fit.bytes, exactBytes, `fuzz bytes mismatch case ${i}`);
  if (exactBytes > 16) {
    const tight = boundedSerializeJson(payload, exactBytes - 1);
    assert.equal(tight.exceeded, true, `fuzz tight-1 case ${i}`);
    assert.equal(tight.json, undefined);
  }
}

console.log('PASS exact bounded encoding, deterministic early abort, no evidence for overflow, compact fallback, and 5000-case differential fuzz');