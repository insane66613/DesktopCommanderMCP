import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { runFuzzySearch, getSimilarityRatio } from '../dist/tools/fuzzySearchCore.js';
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
