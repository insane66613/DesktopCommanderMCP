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
  git('add', 'src/hello.ts', '.env');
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
  console.log('PASS bounded Git source inspection, duplicate detection, SHA-256, budget enforcement, secret rejection, structured test logs');
} finally {
  await fs.rm(dir, { recursive: true, force: true });
}
