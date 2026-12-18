import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectSourceBatch, summarizeTestLog } from '../dist/utils/coding-inspection.js';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dc-inspect-'));
const repo = path.join(dir, 'repo');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
try {
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  git('init', '-q');
  git('config', 'user.name', 'Local Test');
  git('config', 'user.email', 'test@example.invalid');
  await fs.writeFile(path.join(repo, 'src', 'hello.ts'), 'first\nsecond\nthird\n');
  await fs.writeFile(path.join(repo, '.env'), 'SECRET=1\n');
  git('config', 'core.autocrlf', 'false');
  const evidenceText = '/* fixture */\r\nexport async function locateMe(value) {\r\n  return value;\r\n}\r\nfunction duplicate() {}\nfunction duplicate() {}\n';
  await fs.writeFile(path.join(repo, 'src', 'evidence.ts'), evidenceText);
  git('add', 'src/hello.ts', 'src/evidence.ts', '.env');
  git('commit', '-qm', 'fixture');
  const expectedCommit = git('rev-parse', 'HEAD');
  const input = { repoPath: repo, expectedCommit,
    requests: [{ path: 'src/hello.ts', startLine: 1, endLine: 2 }] };
  const one = await inspectSourceBatch(input);
  assert.equal(one.success, true);
  assert.equal(one.files[0].content, 'first\nsecond');
  assert.equal(one.files[0].repeatedRead, false);
  assert.equal(one.files[0].totalLines, 3);
  const two = await inspectSourceBatch(input);
  assert.equal(two.files[0].repeatedRead, true);
  assert.equal(two.repeatedReads, 1);
  const omitted = await inspectSourceBatch({ ...input, requests: [
    { ...input.requests[0], knownSelectedSha256: one.files[0].selectedSha256 }
  ] });
  assert.equal(omitted.files[0].contentOmitted, true);
  assert.equal(omitted.files[0].content, '');
  assert.equal(omitted.returnedBytes, 0);
  assert.equal(omitted.omittedBytes, Buffer.byteLength('first\nsecond'));
  const mismatch = await inspectSourceBatch({ ...input, requests: [
    { ...input.requests[0], knownSelectedSha256: '0'.repeat(64) }
  ] });
  assert.equal(mismatch.files[0].contentOmitted, false);
  assert.equal(mismatch.files[0].content, 'first\nsecond');
  await assert.rejects(() => inspectSourceBatch({ ...input,
    expectedCommit: 'f'.repeat(40) }), /commit mismatch/);
  await assert.rejects(() => inspectSourceBatch({ ...input,
    requests: [{ path: '.env', startLine: 1, endLine: 1 }] }), /Unsafe source path/);
  await assert.rejects(() => inspectSourceBatch({ ...input,
    requests: [{ path: '../outside', startLine: 1, endLine: 1 }] }), /Unsafe source path/);
  await assert.rejects(() => inspectSourceBatch({ ...input,
    requests: [{ path: 'src/hello.ts', startLine: 1, endLine: 5 }] }), /line count/);
  await assert.rejects(() => inspectSourceBatch({ ...input, maxTotalBytes: 512,
    requests: [{ path: 'src/hello.ts', startLine: 0, endLine: 1 }] }), /slice/);
  await assert.rejects(() => inspectSourceBatch({ ...input, maxEstimatedTokens: 1 }), /Estimated source tokens/);
  // Exact UTF-8 slices retain original CRLF and final line terminators.
  const evidenceRequest = { path: 'src/evidence.ts', startLine: 2, endLine: 3 };
  const exact = await inspectSourceBatch({ ...input, sourceEncoding: 'exact_utf8', requests: [evidenceRequest] });
  const expectedBytes = Buffer.from('export async function locateMe(value) {\r\n  return value;\r\n');
  assert.equal(exact.files[0].content, expectedBytes.toString());
  assert.equal(exact.files[0].returnedBytes, expectedBytes.length);
  assert.equal(exact.files[0].byteStart, Buffer.byteLength('/* fixture */\r\n'));
  assert.equal(exact.files[0].byteEndExclusive, exact.files[0].byteStart + expectedBytes.length);
  assert.equal(exact.files[0].contentEncoding, 'exact_utf8');
  const located = await inspectSourceBatch({ ...input, sourceEncoding: 'exact_utf8',
    requests: [{ kind: 'symbol', path: 'src/evidence.ts', symbol: 'locateMe', followingLines: 1 }] });
  assert.equal(located.files[0].content, exact.files[0].content);
  assert.equal(located.files[0].selectedSha256, exact.files[0].selectedSha256);
  assert.equal(located.files[0].startLine, 2);
  assert.equal(located.files[0].sourceSymbol, 'locateMe');
  const noContent = await inspectSourceBatch({ ...input, sourceEncoding: 'exact_utf8',
    requests: [{ ...evidenceRequest, knownSelectedSha256: exact.files[0].selectedSha256 }] });
  assert.equal(noContent.files[0].contentOmitted, true);
  assert.equal(noContent.files[0].returnedBytes, 0);
  const normalized = await inspectSourceBatch({ ...input, requests: [evidenceRequest] });
  assert.equal(normalized.files[0].content, 'export async function locateMe(value) {\n  return value;');
  assert.notEqual(normalized.files[0].selectedSha256, exact.files[0].selectedSha256);
  for (const symbol of ['missing', 'duplicate']) {
    await assert.rejects(() => inspectSourceBatch({ ...input, requests: [
      { kind: 'symbol', path: 'src/evidence.ts', symbol, followingLines: 0 }
    ] }), /unique declaration/);
  }
  await assert.rejects(() => inspectSourceBatch({ ...input, requests: [
    { kind: 'symbol', path: 'src/evidence.ts', symbol: 'locateMe', followingLines: 500 }
  ] }), /followingLines/);
  await assert.rejects(() => inspectSourceBatch({ ...input, sourceEncoding: 'exact_utf8',
    requests: [{ kind: 'symbol', path: 'src/evidence.ts', symbol: 'locateMe', followingLines: 20 }]
  }), /line count/);
  const logPath = path.join(dir, 'test.log');
  await fs.writeFile(logPath, 'TAP version 13\nnot ok 2 - failed case\n# pass 3\n# fail 1\n# skipped 2\n');
  const summary = await summarizeTestLog({ path: logPath, exitCode: 1 });
  assert.deepEqual([summary.passed, summary.failed, summary.skipped], [3, 1, 2]);
  assert.equal(summary.exitCode, 1);
  assert.equal(summary.countsComplete, true);
  assert.equal(summary.logTruncated, false);
  assert.equal(summary.diagnostics.length, 1);
  await assert.rejects(() => summarizeTestLog({ path: logPath,
    maxDiagnosticLines: 100 }), /maxDiagnosticLines/);
  const ansi = '\x1b[32m';
  await fs.writeFile(logPath, '===== TEST SUMMARY =====\nOverall Results:\nTotal tests: 262\n' +
    ansi + '✓ Passed: 262\x1b[0m\n✗ Failed: 0\n⚠️ Skipped checks: 5\nTotal duration: 742737ms\n');
  const native = await summarizeTestLog({path:logPath,exitCode:0});
  assert.deepEqual([native.passed,native.failed,native.skipped],[262,0,5]);
  assert.equal(native.countsComplete,true);
  await fs.writeFile(logPath, '# pass 400\n# fail 0\n===== TEST SUMMARY =====\nTotal tests: 10\n✓ Passed: 12\n✗ Failed: 0\n');
  const inconsistent = await summarizeTestLog({path:logPath,exitCode:0});
  assert.equal(inconsistent.passed,null);
  assert.equal(inconsistent.countsComplete,false);
  await fs.writeFile(logPath, '\x1b[36m===== TEST SUMMARY =====\x1b[0m\r\nOverall Results:\r\n  Total tests:     262\r\n  \x1b[32m\u0393\u00A3\u00F4 Passed:        262\x1b[0m\r\n  \x1b[32m\u0393\u00A3\u00F9 Failed:        0\x1b[0m\r\n  \x1b[33m\u0393\u00DC\u00E1\u2229\u2555\u00C5  Skipped checks: 5\x1b[0m\r\n  Total duration: 742737ms\r\n');
  const windows = await summarizeTestLog({path:logPath,exitCode:0});
  assert.deepEqual([windows.passed,windows.failed,windows.skipped,windows.countsComplete],[262,0,5,true]);
  await fs.writeFile(logPath, '===== TEST SUMMARY =====\nTotal tests: 262\nPassed: 262\nPassed: 262\nFailed: 0\n');
  const duplicated = await summarizeTestLog({path:logPath,exitCode:0});
  assert.equal(duplicated.countsComplete,false);
  for (const [kind, extra] of [
    ['missing', []],
    ['duplicate identical', ['Skipped checks: 5', 'Skipped checks: 5']],
    ['duplicate conflicting', ['Skipped checks: 5', 'Skipped checks: 7']],
    ['malformed', ['Skipped checks: unknown']],
  ]) {
    await fs.writeFile(logPath, ['===== TEST SUMMARY =====', 'Total tests: 262', 'Passed: 262', 'Failed: 0', ...extra].join('\n') + '\n');
    const candidate = await summarizeTestLog({path:logPath,exitCode:0});
    assert.equal(candidate.countsComplete,false,kind);
    assert.equal(candidate.skipped,null,kind);
  }
  const structured = [
    '===== TEST SUMMARY =====','Overall Results:','Total tests: 262',
    '✓ Passed: 262','✗ Failed: 0','⚠️ Skipped checks: 5',
    'Total duration: 742737ms','Skipped Checks:','⚠️ example skip detail'
  ].join('\n') + '\n';
  await fs.writeFile(logPath, structured);
  const structuredOK = await summarizeTestLog({path:logPath,exitCode:0});
  assert.deepEqual([structuredOK.passed,structuredOK.failed,structuredOK.skipped,structuredOK.countsComplete],[262,0,5,true]);
  const labels = [
    ['Total tests: 262','Total tests: unknown'],
    ['✓ Passed: 262','Passed: invalid'],
    ['✗ Failed: 0','Failed: invalid'],
    ['⚠️ Skipped checks: 5','Skipped checks: unknown'],
  ];
  for (const [good, bad] of labels) {
    for (const combination of [good + '\n' + bad, bad + '\n' + good, bad + '\n' + bad]) {
      await fs.writeFile(logPath, structured.replace(good, combination));
      const ambiguous = await summarizeTestLog({path:logPath,exitCode:0});
      assert.equal(ambiguous.countsComplete,false,good + ' + ' + bad);
    }
  }
  const huge = '9'.repeat(400);
  for (const [good, malformed] of [
    ['Total tests: 262', 'Total tests: ' + huge],
    ['✓ Passed: 262', 'Passed: ' + huge],
    ['✗ Failed: 0', 'Failed: ' + huge],
    ['⚠️ Skipped checks: 5', 'Skipped checks: ' + huge],
  ]) {
    await fs.writeFile(logPath, structured.replace(good, malformed));
    const overflow = await summarizeTestLog({path:logPath,exitCode:0});
    assert.equal(overflow.countsComplete,false,good + ' oversized');
  }
  await fs.writeFile(logPath, structured.replace('Total tests: 262','Total tests: ' + huge).replace('✓ Passed: 262','Passed: ' + huge));
  assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,false,'Infinity + 0 equals Infinity must not be accepted');
  await fs.writeFile(logPath, structured.replace('⚠️ Skipped checks: 5','Skipped checks: 5\nSkipped checks : unknown'));
  assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,false,'malformed delimiter duplicates');
  await fs.writeFile(logPath, structured.replace('Overall Results:','Overall Results:\nOverall Results:'));
  assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,false,'duplicate authoritative section');
  for (const duplicateHeading of [
    'overall results:', 'OVERALL RESULTS:', 'Overall results:',
    'Overall Results :', '✓ Overall Results:'
  ]) {
    await fs.writeFile(logPath, structured.replace('Overall Results:', 'Overall Results:\n' + duplicateHeading));
    const duplicate = await summarizeTestLog({path:logPath,exitCode:0});
    assert.equal(duplicate.countsComplete,false,'duplicate/malformed overall heading ' + duplicateHeading);
  }
  for (const singleHeading of ['overall results:', 'OVERALL RESULTS:']) {
    await fs.writeFile(logPath, structured.replace('Overall Results:', singleHeading));
    const unique = await summarizeTestLog({path:logPath,exitCode:0});
    assert.deepEqual([unique.passed,unique.failed,unique.skipped,unique.countsComplete],[262,0,5,true]);
  }
  await fs.writeFile(logPath, structured.replace('Overall Results:', 'Overall Results :'));
  assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,false,'malformed unique heading');
  await fs.writeFile(logPath, structured.replace('⚠️ Skipped checks: 5',
    '⚠️ Skipped checks: 5\n⚠️Skipped checks: unknown'));
  assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,false,'unspaced malformed prefix');
  const malformedOverallHeadings = [
    'Overall  Results:', 'Overall\tResults:', 'Overall\u00A0Results:',
    'Overall\u200BResults:', 'OverallResults:', 'Overall-Results:',
    'Overall \t Results:', 'Overall\u2060Results:',
    'Overall' + ' '.repeat(80) + 'Results:', 'Overall extra Results:'
  ];
  for (const badHeading of malformedOverallHeadings) {
    for (const testText of [
      structured.replace('Overall Results:', badHeading),
      structured.replace('Overall Results:', 'Overall Results:\n' + badHeading),
      structured.replace('Overall Results:', badHeading + '\nOverall Results:')
    ]) {
      await fs.writeFile(logPath, testText);
      const badResult = await summarizeTestLog({path:logPath,exitCode:0});
      assert.equal(badResult.countsComplete,false,'Malformed or duplicated heading: ' + JSON.stringify(badHeading));
    }
  }
  await fs.writeFile(logPath, structured);
  assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,true,
    'A single canonical heading is still accepted');
  // The structured runner format requires a canonical overview. TAP remains
  // a separate valid format, but malformed structured headings fail closed.
  const canonicalCounts = ['===== TEST SUMMARY =====', 'Overall Results:',
    'Total tests: 262', 'Passed: 262', 'Failed: 0',
    'Skipped checks: 5', 'Total duration: 742737ms'].join('\n') + '\n';
  const withoutHeading = canonicalCounts.replace('Overall Results:\n','');
  await fs.writeFile(logPath, withoutHeading);
  assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,false,
    'No Overview heading in a structured summary is incomplete');
  for (const fragment of [
    'Overall\nResults:', 'Overall\n\nResults:',
    'Overall\n' + '\n'.repeat(80) + 'Results:',
    'Overall\n  \t\nResults:', 'Overall\nUnexpected\nResults:'
  ]) {
    for (const summary of [
      canonicalCounts.replace('Overall Results:', fragment),
      canonicalCounts.replace('Overall Results:', 'Overall Results:\n' + fragment),
      canonicalCounts.replace('Overall Results:', fragment + '\nOverall Results:')
    ]) {
      await fs.writeFile(logPath, summary);
      assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,false,
        'Fragmented header cannot bypass structured authority');
    }
  }
  for (const malformed of ['garbage', 'Other Results:', 'Ove\u200Brall Results:',
    'Overall\\Results:', 'Results:', 'Failed: not-a-number']) {
    await fs.writeFile(logPath, canonicalCounts.replace('Passed: 262',
      malformed + '\nPassed: 262'));
    assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,false,
      'Unexpected row in authoritative region: ' + malformed);
  }
  // A structured summary ending after the last count may be truncated.
  // Exactly one valid duration terminator is mandatory, unlike TAP.
  for (const incomplete of [
    canonicalCounts.replace('Total duration: 742737ms\n', ''),
    canonicalCounts.replace('Total duration: 742737ms', 'Total duration: invalid'),
    canonicalCounts.replace('Total duration: 742737ms',
      'Total duration: 742737ms\nTotal duration: 742737ms'),
    canonicalCounts.replace('Total duration: 742737ms',
      'Total duration: invalid\nTotal duration: 742737ms'),
    canonicalCounts.replace('Total duration: 742737ms',
      'Total duration: 742737ms\nTotal duration: invalid'),
    canonicalCounts.replace('Skipped checks: 5\nTotal duration: 742737ms',
      'Total duration: 742737ms\nSkipped checks: 5'),
  ]) {
    await fs.writeFile(logPath, incomplete);
    assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,
      false, 'Missing, duplicated, malformed, or misplaced duration must fail closed');
  }
  await fs.writeFile(logPath, canonicalCounts);
  assert.equal((await summarizeTestLog({path:logPath,exitCode:0})).countsComplete,true);
  await fs.writeFile(logPath, 'TAP version 13\n# pass 3\n# fail 1\n# skipped 2\n');
  assert.equal((await summarizeTestLog({path:logPath,exitCode:1})).countsComplete,true,
    'Genuine headingless TAP remains supported');
  // A duration is the exact authoritative boundary, not a prefix that can
  // hide malformed count rows or arbitrary prose after numeric characters.
  for (const goodDuration of ['Total duration: 1ms',
    'Total duration: 742737ms (742.7s)']) {
    await fs.writeFile(logPath, structured.replace('Total duration: 742737ms', goodDuration));
    const good = await summarizeTestLog({path:logPath,exitCode:0});
    assert.deepEqual([good.passed,good.failed,good.skipped,good.countsComplete],
      [262,0,5,true],'exact duration '+goodDuration);
  }
  for (const badDuration of [
    'Total duration: 1garbage',
    'Total duration: 1 Failed: unknown',
    'Total duration: 1 Overall Results:',
    'Total duration: 742737ms MALFORMED',
    'Total duration: 742737ms (742.7s) Failed: unknown',
    'Total duration: ' + '9'.repeat(400) + 'ms',
    'Total duration: 1ms\nFailed: unknown',
    'Total duration: 1ms\nUnrecognized trailing text',
  ]) {
    await fs.writeFile(logPath, structured.replace('Total duration: 742737ms',badDuration));
    const bad = await summarizeTestLog({path:logPath,exitCode:0});
    assert.equal(bad.countsComplete,false,'malformed duration '+badDuration.slice(0,60));
  }
  console.log('PASS bounded Git source inspection, duplicate detection, SHA-256, budget enforcement, secret rejection, structured test logs');
} finally {
  await fs.rm(dir, { recursive: true, force: true });
}
