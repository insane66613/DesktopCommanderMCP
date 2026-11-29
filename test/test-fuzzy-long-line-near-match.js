import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { runFuzzySearch, recursiveFuzzyIndexOf, getSimilarityRatio } from '../dist/tools/fuzzySearchCore.js';
import { runFuzzySearchInWorker } from '../dist/tools/fuzzySearch.js';
const actual = 'unique_report_anchor_python_fuzzy_25 = "original: Desktop Commander MCP handles files, commands, and edit blocks"';
const query = actual.replace('Commander', 'Comander');
const lines = Array.from({length:500}, (_,i)=>
  '    "Reference document section ' + i + ': configuration, parameters, tools, commands, onboarding, and integration notes.",');
const fixture = [
  '# Generated Python fuzzy fixture using varied documentation text',
  actual,
  'README_NOTES = [',
  ...lines,
  ']',
  'def collect_notes():',
  '    return "documents"',
].join('\n');
const README_LINES = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('!['));
const salt = 'python-fuzzy-25';
function readmeLine(index) {
  const saltValue = Array.from(salt).reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return README_LINES[(index * 37 + saltValue * 13 + Math.floor(index / 11) * 17) % README_LINES.length];
}
function sanitize(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 180);
}
const realistic = [
  '# Generated Python fuzzy fixture using varied README-derived text', actual, '', 'README_NOTES = [',
  ...Array.from({length:500}, (_,i)=>'    "' + sanitize(readmeLine((i+1)*11)) + '",'),
  ']', '', 'def collect_notes():', '    return "\\n".join(README_NOTES)',
].join('\n');
function verify(label, text) {
  const started = performance.now();
  const match = runFuzzySearch(text, query).result;
  const similarity = getSimilarityRatio(query, match.value);
  console.log(label, 'ratio=' + similarity.toFixed(3),
    'elapsed_ms=' + (performance.now() - started).toFixed(1));
  assert.equal(match.value, actual, label + ': must find the near-identical single line');
  assert.ok(similarity >= .95, label + ': one-character typo should retain high similarity');
}
verify('match near beginning of long fixture', fixture);
verify('realistic README-derived Python fixture', realistic);
verify('match near end of long fixture',
  ['# Generated fixture', ...lines, actual, 'end'].join('\n'));
const unrelated = ['# unrelated', ...lines, 'end'].join('\n');
const unmatched = runFuzzySearch(unrelated, query).result;
assert.ok(getSimilarityRatio(query, unmatched.value) < .7,
  'unrelated documentation must not become a false fuzzy success');
console.log('PASS: long-file fuzzy selection finds actual near-matches, not unrelated lines');
// Regression for a target AFTER the old first-N Levenshtein budget.
const hugeQuery = 'Z'.repeat(1023) + 'x' + 'Q'.repeat(1024);
const hugeTarget = 'Z'.repeat(1023) + 'y' + 'Q'.repeat(1024);
const earlyWorse = 'Z'.repeat(1021) + 'ABx' + 'Q'.repeat(1024);
const sameLengthDistractors = Array.from({length:18}, (_,i) =>
  String.fromCharCode(65 + i).repeat(hugeQuery.length));
const overBudget = [earlyWorse, ...sameLengthDistractors, hugeTarget].join('\n');
const longResult = runFuzzySearch(overBudget, hugeQuery);
assert.equal(longResult.result.value, hugeTarget,
  'global ranking must find the better late match beyond first four eligible lines');
assert.equal(overBudget.slice(longResult.result.start, longResult.result.end), hugeTarget);
assert.equal(longResult.metrics.refinement?.comparison_budget, 4);
assert.ok(longResult.metrics.refinement?.budget_exhausted);
assert.ok(longResult.metrics.refinement?.compared_lines <= 4);
assert.ok(longResult.metrics.refinement?.chosen_from_refinement ||
  longResult.result.distance === 1);
assert.ok(longResult.metrics.recursive.result_distance >= longResult.result.distance);
console.log('PASS: late long-query candidate outranks earlier budget-limited candidates');
// Adversarial: a true near match edits every sampled exact anchor, while four
// unrelated lines preserve one intact anchor apiece.
let seed = 0x12345678;
const adversarialQuery = Array.from({ length: 2048 }, () => {
  seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
  return String.fromCharCode(65 + ((seed >>> 0) % 26));
}).join('');
const anchorLength = 24;
const offsets = Array.from({ length: 8 }, (_, i) =>
  Math.round(i * (adversarialQuery.length - anchorLength) / 7));
const trueChars = adversarialQuery.split('');
for (const off of offsets) trueChars[off + 7] = '_';
const adversarialTarget = trueChars.join('');
const impostors = offsets.slice(0, 4).map((off, i) => {
  const c = String.fromCharCode(48 + i);
  const chars = Array.from({ length: 2048 }, () => c);
  for (let j = 0; j < anchorLength; j++) chars[off + j] = adversarialQuery[off + j];
  return chars.join('');
});
const adversarialText = [impostors[0], adversarialTarget, ...impostors.slice(1)].join('\n');
const adversarialCoarse = recursiveFuzzyIndexOf(adversarialText, adversarialQuery);
assert.notEqual(adversarialCoarse.value, adversarialTarget,
  'fixture must force recovery beyond coarse recursive selection');
const adversarialResult = runFuzzySearch(adversarialText, adversarialQuery);
assert.equal(adversarialResult.result.value, adversarialTarget,
  'low edit-distance late target must beat exact-anchor-rich impostors');
assert.equal(adversarialResult.result.distance, 8);
assert.ok(adversarialResult.metrics.refinement?.budget_exhausted);
assert.ok(adversarialResult.metrics.refinement?.compared_lines <= 4);
console.log('PASS: true target survives anchor-poisoned top-K ranking');

// A one-character insertion or deletion changes the phase of the entire
// line despite tiny Levenshtein distance. Ranking must tolerate that shift.
const sparseOffsets = Array.from({ length: 64 }, (_, i) =>
  Math.round(i * (adversarialQuery.length - 1) / 63));
const sparseImpostors = Array.from({ length: 4 }, (_, i) => {
  const chars = Array(2048).fill(String.fromCharCode(48 + i));
  for (const offset of sparseOffsets) chars[offset] = adversarialQuery[offset];
  return chars.join('');
});
const shiftedTarget = '_' + adversarialQuery.slice(0, -1);
const shiftedText = [sparseImpostors[0], shiftedTarget, ...sparseImpostors.slice(1)].join('\n');
assert.notEqual(recursiveFuzzyIndexOf(shiftedText, adversarialQuery).value, shiftedTarget,
  'shifted fixture must bypass the coarse matcher');
const shifted = runFuzzySearch(shiftedText, adversarialQuery);
assert.equal(shifted.result.value, shiftedTarget,
  'cheap ranking must not discard a near-match shifted by insertion/deletion');
assert.equal(shifted.result.distance, 2);
assert.ok(shifted.metrics.refinement?.budget_exhausted);
assert.ok(shifted.metrics.refinement?.compared_lines <= 4);
console.log('PASS: front insertion/deletion near-match beats sparse-coordinate impostors');
for (const [label, target] of [
  ['front deletion and trailing insertion', adversarialQuery.slice(1) + '_'],
  ['middle insertion/deletion phase shift',
    adversarialQuery.slice(0, 1024) + '_' + adversarialQuery.slice(1024, -1)],
]) {
  const text = [sparseImpostors[0], target, ...sparseImpostors.slice(1)].join('\n');
  const result = runFuzzySearch(text, adversarialQuery);
  assert.equal(result.result.value, target, label + ': keep true near-match candidate');
  assert.equal(result.result.distance, 2);
  assert.ok(result.metrics.refinement?.compared_lines <= 4);
}
console.log('PASS: leading deletion and midpoint shift preserve fuzzy admission');

const unicodeTarget = 'note_' + 'a'.repeat(60) + '🙂 Commander and buffers';
const unicodeQuery = unicodeTarget.replace('Commander', 'Comander');
const windowsLines = 'header\r\n' + unicodeTarget + '\r\nfooter\r\n';
const unicode = runFuzzySearch(windowsLines, unicodeQuery).result;
assert.equal(unicode.value, unicodeTarget);
assert.equal(windowsLines.slice(unicode.start, unicode.end), unicodeTarget,
  'UTF-16 offsets must select exact Unicode text');
assert.equal(windowsLines.slice(unicode.end, unicode.end+2), '\r\n',
  'refinement must leave CRLF delimiters untouched');
const multiQuery = 'line A\nline b';
const multiText = 'first\nline A\nline B\nlast';
assert.deepEqual(runFuzzySearch(multiText, multiQuery).result,
  recursiveFuzzyIndexOf(multiText, multiQuery),
  'multiline queries must use the unchanged historical matcher');
const worker = await runFuzzySearchInWorker(realistic, query);
assert.equal(worker.value, actual, 'real worker path must serialize refined result');
console.log('PASS: UTF-16/CRLF, multiline compatibility, and worker result');
