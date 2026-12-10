export interface CodingCallSample {
  toolName: string;
  duration?: number;
  success: boolean;
  storedResponseBytes?: number;
  responseBytes?: number;
}

const CODING_TOOLS = new Set([
  'start_process', 'read_process_output', 'interact_with_process',
  'read_file', 'read_multiple_files', 'export_project_file',
  'inspect_source_batch', 'inspect_repo_identity', 'stage_repo_patch',
  'summarize_test_log', 'edit_block', 'write_file', 'receive_file',
  'create_repo_snapshot',
]);

export function summarizeCodingEfficiency(calls: CodingCallSample[]) {
  const coding = calls.filter(c => CODING_TOOLS.has(c.toolName));
  const byTool: Record<string, { calls: number; succeeded: number; failed: number }> = {};
  const durations: number[] = [];
  let sampledStoredResponseBytes = 0;
  let measuredResponseBytes = 0, measuredResponseCalls = 0;
  for (const call of coding) {
    const item = byTool[call.toolName] ?? { calls: 0, succeeded: 0, failed: 0 };
    item.calls++;
    if (call.success) item.succeeded++;
    else item.failed++;
    byTool[call.toolName] = item;
    if (typeof call.storedResponseBytes === 'number' && Number.isSafeInteger(call.storedResponseBytes)
      && call.storedResponseBytes >= 0) sampledStoredResponseBytes += call.storedResponseBytes;
    if (typeof call.responseBytes === 'number' && Number.isSafeInteger(call.responseBytes) && call.responseBytes >= 0) {
      measuredResponseBytes += call.responseBytes; measuredResponseCalls++;
    }
    if (typeof call.duration === 'number' && Number.isFinite(call.duration)
      && call.duration >= 0) durations.push(call.duration);
  }
  durations.sort((a, b) => a - b);
  const percentile = (p: number): number | null => durations.length
    ? durations[Math.min(durations.length - 1, Math.ceil(p * durations.length) - 1)] : null;
  const counts = (names: string[]) => names.reduce((n, name) => n + (byTool[name]?.calls ?? 0), 0);
  const processStarts = counts(['start_process']);
  const processOutputReads = counts(['read_process_output']);
  const edits = counts(['edit_block', 'write_file']);
  const failures = coding.reduce((n, c) => n + Number(!c.success), 0);
  let consecutiveEditCalls = 0;
  let maxConsecutiveEditCalls = 0;
  for (const call of coding) {
    if (call.toolName === 'edit_block' || call.toolName === 'write_file') {
      maxConsecutiveEditCalls = Math.max(maxConsecutiveEditCalls, ++consecutiveEditCalls);
    } else {
      consecutiveEditCalls = 0;
    }
  }
  return {
    success: true,
    sampledCalls: calls.length,
    codingCalls: coding.length,
    failures,
    failureRate: coding.length ? failures / coding.length : null,
    processStarts,
    processOutputReads,
    outputReadsPerProcessStart: processStarts ? processOutputReads / processStarts : null,
    editCalls: edits,
    maxConsecutiveEditCalls,
    durationMedianMs: percentile(0.5),
    durationP95Ms: percentile(0.95),
    sampledStoredResponseBytes, measuredResponseBytes, measuredResponseCalls,
    estimatedMeasuredResponseTokens: Math.ceil(measuredResponseBytes / 4),
    estimatedStoredResponseTokens: Math.ceil(sampledStoredResponseBytes / 4),
    storedResponseEstimateMethod: 'UTF-8 serialized history bytes / 4; may omit truncated original tool outputs',
    byTool,
    verifiedTaskCount: null,
    callsPerVerifiedTask: null,
    actualContextRemaining: null,
    caveat: 'Rolling history-only proxy. Stored outputs can be truncated; token count is an estimate, not host telemetry. No verified task identity or deployment proof.',
  };
}
