import assert from 'node:assert/strict';
import { summarizeCodingEfficiency } from '../dist/utils/coding-efficiency.js';

const empty = summarizeCodingEfficiency([]);
assert.equal(empty.codingCalls, 0);
assert.equal(empty.failureRate, null);
assert.equal(empty.callsPerVerifiedTask, null);
assert.equal(empty.actualContextRemaining, null);

const result = summarizeCodingEfficiency([
  { toolName: 'read_file', success: true, duration: 10, storedResponseBytes: 100, responseBytes: 250 },
  { toolName: 'edit_block', success: true, duration: 20 },
  { toolName: 'write_file', success: false, duration: 30 },
  { toolName: 'start_process', success: true, duration: 40 },
  { toolName: 'read_process_output', success: true, duration: 50 },
  { toolName: 'read_process_output', success: false, duration: 60 },
  { toolName: 'noncoding_tool', success: true, duration: 70 },
]);
assert.equal(result.sampledCalls, 7);
assert.equal(result.codingCalls, 6);
assert.equal(result.failures, 2);
assert.equal(result.editCalls, 2);
assert.equal(result.maxConsecutiveEditCalls, 2);
assert.equal(result.outputReadsPerProcessStart, 2);
assert.equal(result.durationMedianMs, 30);
assert.equal(result.durationP95Ms, 60);
assert.equal(result.byTool['read_file'].succeeded, 1);
assert.equal(result.sampledStoredResponseBytes, 100);
assert.equal(result.estimatedStoredResponseTokens, 25);
assert.equal(result.measuredResponseBytes, 250);
assert.equal(result.measuredResponseCalls, 1);
assert.equal(result.estimatedMeasuredResponseTokens, 63);
assert.equal(result.callsPerVerifiedTask, null);
console.log('PASS coding efficiency bounded-history aggregate and uncertainty guards');
