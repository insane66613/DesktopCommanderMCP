import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { inspectRepoIdentity, isSafeRepoSourcePath } from './repo-coding-transaction.js';
import { maskNonCode } from './lexical-declaration-mask.js';

const MAX_FILE_BYTES = 512 * 1024;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_BYTES = 16 * 1024;
const recentReads = new Map<string, number>();
// Process-local immutable committed Git blobs. The cap is only blob Buffer bytes,
// not total V8 heap memory; decoded line arrays exist only within one request.
const GIT_BLOB_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const GIT_BLOB_CACHE_MAX_ENTRIES = 64;
export class ImmutableGitBlobCache {
  private readonly blobs = new Map<string, Buffer>();
  private blobBytes = 0;
  constructor(
    private readonly capacityBlobBytes = GIT_BLOB_CACHE_MAX_BYTES,
    private readonly entryLimit = GIT_BLOB_CACHE_MAX_ENTRIES,
  ) {
    if (!Number.isSafeInteger(capacityBlobBytes) || capacityBlobBytes < 1 ||
        !Number.isSafeInteger(entryLimit) || entryLimit < 1) {
      throw new RangeError('Invalid Git cache capacity');
    }
  }
  metrics() {
    return { entries: this.blobs.size, blobBytes: this.blobBytes,
             capacityBlobBytes: this.capacityBlobBytes, entryLimit: this.entryLimit };
  }
  get(key: string): Buffer | undefined {
    const hit = this.blobs.get(key);
    if (hit) { this.blobs.delete(key); this.blobs.set(key, hit); }
    return hit;
  }
  put(key: string, blob: Buffer): void {
    if (blob.length > this.capacityBlobBytes) return;
    const previous = this.blobs.get(key);
    if (previous) { this.blobBytes -= previous.length; this.blobs.delete(key); }
    this.blobs.set(key, blob);
    this.blobBytes += blob.length;
    while (this.blobs.size > this.entryLimit || this.blobBytes > this.capacityBlobBytes) {
      const oldest = this.blobs.keys().next().value;
      if (oldest === undefined) break;
      this.blobBytes -= this.blobs.get(oldest)!.length;
      this.blobs.delete(oldest);
    }
  }
}
const immutableBlobCache = new ImmutableGitBlobCache();
export function getImmutableBlobCacheMetrics() { return immutableBlobCache.metrics(); }
type SourceRange = { kind?: 'range'; startLine: number; endLine: number };
type SourceSymbol = { kind: 'symbol'; symbol: string; followingLines: number };
export type SourceSliceRequest = { path: string; knownSelectedSha256?: string } & (SourceRange | SourceSymbol);

export interface InspectSourceBatchInput {
  repoPath: string;
  expectedCommit: string;
  requests: SourceSliceRequest[];
  maxTotalBytes?: number;
  maxEstimatedTokens?: number;
  responseMode?: 'full' | 'compact' | 'manifest';
  sourceEncoding?: 'normalized' | 'exact_utf8';
  paginateRequests?: boolean;
  dedupeBatchContent?: boolean;
  requestOffset?: number;
  expectedBatchFingerprint?: string;
}

function git(repo: string, args: string[], maxBuffer = MAX_FILE_BYTES + 1024): Buffer {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'buffer', windowsHide: true, timeout: 30000, maxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as Buffer;
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export async function inspectSourceBatch(
  input: InspectSourceBatchInput,
  // Internal deterministic race-test hook. Not exposed by the MCP argument schema.
  beforeFinalHeadCheck?: () => void | Promise<void>,
) {
  if (!/^[a-fA-F0-9]{40,64}$/.test(input.expectedCommit)) {
    throw new Error('expectedCommit must be an exact Git object ID');
  }
  if (!Array.isArray(input.requests) || input.requests.length < 1 || input.requests.length > 20) {
    throw new Error('Provide 1-20 bounded source slices');
  }
  if (input.sourceEncoding !== undefined && input.sourceEncoding !== 'normalized' && input.sourceEncoding !== 'exact_utf8') {
    throw new Error('Invalid sourceEncoding');
  }
  const exactEncoding = input.sourceEncoding === 'exact_utf8';
  if (input.responseMode !== undefined && !['full', 'compact', 'manifest'].includes(input.responseMode))
    throw new Error('Invalid responseMode');
  const pagination = input.paginateRequests === true;
  const requestOffset = input.requestOffset ?? 0;
  if (!Number.isSafeInteger(requestOffset) || requestOffset < 0 || requestOffset >= input.requests.length)
    throw new Error('requestOffset must address an existing request');
  if (requestOffset > 0 && !pagination)
    throw new Error('requestOffset requires paginateRequests');
  if (input.expectedBatchFingerprint !== undefined && !/^[a-fA-F0-9]{64}$/.test(input.expectedBatchFingerprint))
    throw new Error('Invalid expectedBatchFingerprint');
  const maxTotalBytes = input.maxTotalBytes ?? MAX_BATCH_BYTES;
  if (!Number.isInteger(maxTotalBytes) || maxTotalBytes < 512 || maxTotalBytes > MAX_BATCH_BYTES) {
    throw new Error('maxTotalBytes must be 512-16384 bytes');
  }
  const maxEstimatedTokens = input.maxEstimatedTokens ?? 4000;
  if (!Number.isInteger(maxEstimatedTokens) || maxEstimatedTokens < 1 || maxEstimatedTokens > 4000) {
    throw new Error('maxEstimatedTokens must be an integer from 1 to 4000');
  }
  const identity = await inspectRepoIdentity(input.repoPath);
  if (identity.commit.toLowerCase() !== input.expectedCommit.toLowerCase()) {
    throw new Error('Source commit mismatch');
  }
  // One literal, NUL-delimited tree lookup and one length-framed blob read.
  const requests = input.requests;
  // Stateless, portable SAME-PARAMETER checksum, not an authenticated cursor.
  // requestOffset is deliberately excluded: callers may re-read or skip pages.
  // Every page independently checks authorization and the exact Git HEAD.
  const batchFingerprint = sha256(Buffer.from(JSON.stringify({
    commit: identity.commit, requests, sourceEncoding: input.sourceEncoding ?? 'normalized',
    responseMode: input.responseMode ?? 'full',
    dedupeBatchContent: input.dedupeBatchContent === true,
    paginateRequests: pagination, maxTotalBytes, maxEstimatedTokens,
  }), 'utf8'));
  if (requestOffset > 0 && input.expectedBatchFingerprint?.toLowerCase() !== batchFingerprint)
    throw new Error('Pagination fingerprint mismatch; repeat the original request list');
  for (const req of requests) {
    if (!req || !isSafeRepoSourcePath(req.path)) throw new Error('Unsafe source path');
    if (req.kind === 'symbol') {
      if (typeof req.symbol !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(req.symbol))
        throw new Error('Invalid declaration symbol');
      if (!Number.isSafeInteger(req.followingLines) || req.followingLines < 0 || req.followingLines > 499)
        throw new Error('followingLines must be 0-499');
    } else if ((req.kind !== undefined && req.kind !== 'range') ||
      !Number.isSafeInteger(req.startLine) || !Number.isSafeInteger(req.endLine)
      || req.startLine < 1 || req.endLine < req.startLine || req.endLine - req.startLine + 1 > 500)
      throw new Error('Each slice must request 1-500 lines with 1-based positive bounds');
    if (req.knownSelectedSha256 !== undefined && !/^[a-fA-F0-9]{64}$/.test(req.knownSelectedSha256))
      throw new Error('knownSelectedSha256 must be a SHA-256 digest');
  }
  const paths = [...new Set(requests.map(req => req.path))];
  const entries = new Map<string, string>();
  const tree = git(identity.repoPath, ['ls-tree', '-z', '--full-tree', identity.commit, '--',
    ...paths.map(p => ':(literal)' + p)], 1024 * 1024).toString('utf8');
  for (const record of tree.split('\0').filter(Boolean)) {
    const m = /^(100644|100755) blob ([a-f0-9]{40,64})\t(.+)$/.exec(record);
    if (m && paths.includes(m[3])) entries.set(m[3], m[2]);
  }
  for (const p of paths) if (!entries.has(p)) throw new Error('Not an exact committed regular file: ' + p);
  const ids = [...new Set(entries.values())];
  const blobCache = new Map<string, { blob: Buffer; lines: string[] }>();
  const missed: string[] = [];
  for (const id of ids) {
    const hit = immutableBlobCache.get(identity.gitCommonDirectory + '\0' + id);
    if (hit) {
      const lines = hit.toString('utf8').split(/\r?\n/);
      if (lines.at(-1) === '') lines.pop();
      blobCache.set(id, { blob: hit, lines });
    } else missed.push(id);
  }
  if (missed.length) {
    // One native Git process only for uncached immutable blobs, never one per file.
    const batch = execFileSync('git', ['-C', identity.repoPath, 'cat-file', '--batch'], {
      input: Buffer.from(missed.join('\n') + '\n', 'ascii'), encoding: 'buffer',
      windowsHide: true, timeout: 30000,
      maxBuffer: missed.length * (MAX_FILE_BYTES + 256),
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as Buffer;
    let position = 0;
    for (const id of missed) {
      const newline = batch.indexOf(10, position);
      if (newline < 0) throw new Error('Incomplete Git batch response');
      const header = batch.subarray(position, newline).toString('ascii');
      const m = /^([a-f0-9]{40,64}) blob (\d+)$/.exec(header);
      if (!m || m[1] !== id) throw new Error('Unexpected Git batch object identity');
      const length = Number(m[2]);
      if (!Number.isSafeInteger(length) || length < 0 || length > MAX_FILE_BYTES)
        throw new Error('Source file exceeds 512 KiB');
      const end = newline + 1 + length;
      if (end >= batch.length || batch[end] !== 10) throw new Error('Incomplete Git blob body');
      const blob = batch.subarray(newline + 1, end);
      const source = blob.toString('utf8');
      if (!Buffer.from(source, 'utf8').equals(blob) || source.includes('\0'))
        throw new Error('Non-UTF-8 or binary source file rejected');
      const lines = source.split(/\r?\n/);
      if (lines.at(-1) === '') lines.pop();
      const value = { blob, lines };
      blobCache.set(id, value);
      immutableBlobCache.put(identity.gitCommonDirectory + '\0' + id, blob);
      position = end + 1;
    }
    if (position !== batch.length) throw new Error('Unexpected trailing Git batch bytes');
  }  const files: Array<{
    path: string; startLine: number; endLine: number; totalLines: number;
    blobSha256: string; selectedSha256: string; content: string;
    returnedBytes: number; estimatedTokens: number; repeatedRead: boolean; contentOmitted: boolean;
    contentEncoding?: 'exact_utf8'; byteStart?: number; byteEndExclusive?: number; sourceSymbol?: string;
    omissionReason?: 'manifest_only' | 'known_hash' | 'batch_duplicate';
  }> = [];
  // Byte offsets and decoded source lines are request-local. Raw Git blobs may
  // remain in the process-local immutableBlobCache (max 8 MiB / 64 entries),
  // evicted by size/count or process exit. No new durable file store is written.
  const byteOffsets = new Map<string, number[]>();
  const lexicalLineCache = new Map<string, string[]>();
  let totalBytes = 0;
  let repeatedReads = 0;
  let omittedBytes = 0;
  let nextRequestOffset: number | null = null;
  const deliveredHashes = new Set<string>();
  for (let index = requestOffset; index < requests.length; index++) {
    const req = requests[index];
    const objectId = entries.get(req.path)!;
    const { blob, lines } = blobCache.get(objectId)!;
    let startLine: number, endLine: number;
    if (req.kind === 'symbol') {
      // Mask comments and quoted content before matching declaration lines.
      // This is a bounded lexical locator, not a complete TypeScript AST.
      let lexicalLines = lexicalLineCache.get(objectId);
      if (!lexicalLines) {
        lexicalLines = maskNonCode(blob.toString('utf8')).split(/\r?\n/);
        lexicalLineCache.set(objectId, lexicalLines);
      }
      const matches: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        const declaration = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(lexicalLines[i] ?? '');
        if (declaration?.[1] === req.symbol) matches.push(i + 1);
      }
      if (matches.length !== 1) throw new Error('Expected a unique declaration for symbol: ' + req.symbol);
      startLine = matches[0];
      endLine = startLine + req.followingLines;
    } else {
      startLine = req.startLine; endLine = req.endLine;
    }
    if (exactEncoding && blob.length === 0) {
      throw new Error('Empty committed file has no selectable source lines');
    }
    if (endLine > lines.length) {
      throw new Error('Requested range exceeds committed file line count');
    }
    let byteStart: number | undefined, byteEndExclusive: number | undefined;
    let bytes: Buffer;
    if (exactEncoding) {
      let offsets = byteOffsets.get(objectId);
      if (!offsets) {
        offsets = [0];
        for (let pos = blob.indexOf(10); pos >= 0; pos = blob.indexOf(10, pos + 1)) offsets.push(pos + 1);
        if (offsets.at(-1) !== blob.length) offsets.push(blob.length);
        byteOffsets.set(objectId, offsets);
      }
      byteStart = offsets[startLine - 1] ?? blob.length;
      byteEndExclusive = offsets[endLine] ?? blob.length;
      bytes = blob.subarray(byteStart, byteEndExclusive);
    } else {
      bytes = Buffer.from(lines.slice(startLine - 1, endLine).join('\n'), 'utf8');
    }
    const content = bytes.toString('utf8');
    const selectedSha256 = sha256(bytes);
    const knownHashMatch = req.knownSelectedSha256?.toLowerCase() === selectedSha256;
    const duplicateInBatch = input.dedupeBatchContent === true && deliveredHashes.has(selectedSha256);
    const contentOmitted = knownHashMatch || input.responseMode === 'manifest' || duplicateInBatch;
    const nextBytes = contentOmitted ? 0 : bytes.length;
    const bytesExceeded = totalBytes + nextBytes > maxTotalBytes;
    const tokensExceeded = Math.ceil((totalBytes + nextBytes) / 4) > maxEstimatedTokens;
    if (bytesExceeded || tokensExceeded) {
      if (!pagination || files.length === 0)
        throw new Error(bytesExceeded
          ? 'Requested source slices exceed explicit aggregate byte budget; reduce ranges'
          : 'Estimated source tokens exceed explicit budget; reduce ranges');
      nextRequestOffset = index;
      break;
    }
    if (contentOmitted) omittedBytes += bytes.length;
    else deliveredHashes.add(selectedSha256);
    totalBytes += nextBytes;
    const signature = sha256(Buffer.from(identity.gitCommonDirectory + '\n' +
      identity.commit + '\n' + objectId + '\n' + startLine + ':' + endLine + (exactEncoding ? ':exact_utf8' : '')));
    const repeatedRead = recentReads.has(signature);
    if (repeatedRead) repeatedReads++;
    recentReads.delete(signature);
    recentReads.set(signature, Date.now());
    while (recentReads.size > 512) {
      const first = recentReads.keys().next().value;
      if (first === undefined) break;
      recentReads.delete(first);
    }
    files.push({
      path: req.path, startLine, endLine,
      ...(exactEncoding ? { contentEncoding: 'exact_utf8' as const, byteStart, byteEndExclusive } : {}),
      ...(req.kind === 'symbol' ? { sourceSymbol: req.symbol } : {}),
      totalLines: lines.length, blobSha256: sha256(blob), selectedSha256,
      content: contentOmitted ? '' : content, returnedBytes: contentOmitted ? 0 : bytes.length,
      estimatedTokens: contentOmitted ? 0 : Math.ceil(bytes.length / 4),
      repeatedRead, contentOmitted,
      ...(contentOmitted ? { omissionReason: knownHashMatch ? 'known_hash' as const
        : input.responseMode === 'manifest' ? 'manifest_only' as const
        : 'batch_duplicate' as const } : {}),
    });
  }
  // The optional evidence/discovery mode rejects a changed HEAD instead of
  // silently returning a stale graph coordinate. Legacy path remains unchanged.
  await beforeFinalHeadCheck?.();
  if ((exactEncoding || requests.some(req => req.kind === 'symbol')) &&
      git(identity.repoPath, ['rev-parse', 'HEAD']).toString('utf8').trim().toLowerCase() !== identity.commit.toLowerCase())
    throw new Error('Source commit changed during inspection');
  return {
    success: true, sourceCommit: identity.commit, sourceKind: 'committed_git_objects',
    estimatedTokensMethod: 'UTF-8 bytes divided by four; NOT an actual model tokenizer',
    files, returnedBytes: totalBytes, estimatedTokens: Math.ceil(totalBytes / 4),
    repeatedReads, omittedBytes, actualContextRemaining: null,
    ...(pagination ? { requestOffset, requestCount: requests.length, batchFingerprint,
      nextRequestOffset, paginationComplete: nextRequestOffset === null } : {}),
  };
}

export interface TestLogSummaryInput {
  path: string;
  exitCode?: number;
  maxDiagnosticLines?: number;
}

export async function summarizeTestLog(input: TestLogSummaryInput) {
  if (!path.isAbsolute(input.path)) throw new Error('Log path must be absolute');
  const resolved = await realpath(input.path);
  const info = await stat(resolved);
  if (!info.isFile()) throw new Error('Log must be a regular file');
  const truncated = info.size > MAX_LOG_BYTES;
  const file = await open(resolved, 'r');
  let bytes: Buffer;
  try {
    const start = Math.max(0, info.size - MAX_LOG_BYTES);
    const len = info.size - start;
    bytes = Buffer.alloc(len);
    const read = await file.read(bytes, 0, len, start);
    bytes = bytes.subarray(0, read.bytesRead);
  } finally {
    await file.close();
  }
  const logText = bytes.toString('utf8').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const lines = logText.split(/\r?\n/);
  const tail = lines.slice(-80).join('\n');
  const parseLast = (regex: RegExp): number | null => {
    const all = [...tail.matchAll(regex)];
    return all.length ? Number(all[all.length - 1][1]) : null;
  };
  let passed = parseLast(/(?:^|\n)#\s*pass\s+(\d+)/gm);
  let failed = parseLast(/(?:^|\n)#\s*fail\s+(\d+)/gm);
  let skipped = parseLast(/(?:^|\n)#\s*skipped\s+(\d+)/gm);
  if (passed === null && failed === null) {
    passed = parseLast(/(\d+)\s+passed\b/g);
    failed = parseLast(/(\d+)\s+failed\b/g);
    skipped = parseLast(/(\d+)\s+skipped\b/g);
  }
  // The final runner block is authoritative for its own format, not for exit status.
  const summaryIndex = tail.lastIndexOf('===== TEST SUMMARY =====');
  if (summaryIndex >= 0) {
    const block = tail.slice(summaryIndex);
    const allRows = block.split('\n').map(line => line.trim());
    // The actual runner has a later "Skipped Checks:" heading for prose.
    // Limit authoritative numeric rows to Overall Results / Total duration.
    // A structured runner summary is authoritative only after exactly one
    // canonical Overview heading. Never treat a malformed/multiline heading
    // as a headerless legacy format; genuine TAP logs use # pass/# fail.
    const first = allRows.findIndex((row, index) => index > 0 && row.length > 0);
    const region = first >= 0 && /^Overall Results:$/i.test(allRows[first])
      ? allRows.slice(first + 1) : [];
    // One strict duration grammar both locates and validates the boundary.
    // The actual runner uses 754150ms (754.1s); a bare number or appended
    // diagnostic text is never a valid terminator.
    const durationRow = /^Total duration:\s*\d{1,15}ms(?: \(\d{1,15}(?:\.\d{1,3})?s\))?$/i;
    const durationIndex = region.findIndex(row => durationRow.test(row));
    const rows = durationIndex >= 0 ? region.slice(0, durationIndex + 1) : region;
    const afterDuration = durationIndex >= 0 ? region.slice(durationIndex + 1) : [];
    const nextSection = afterDuration.find(row => row.length > 0);
    const trailingBoundaryValid = nextSection === undefined
      || /^(?:Skipped Checks|Performance Summary):$/i.test(nextSection);
    // Require ONLY count rows and one valid duration terminator in the
    // authoritative block; unknown prose or missing duration is incomplete.
    const expectedRow = /^(?:(?:\u2713|\u2717|\u26A0\uFE0F?|\u0393\u00A3\u00F4|\u0393\u00A3\u00F9|\u0393\u00DC\u00E1\u2229\u2555\u00C5)\s+)?(?:Total tests|Passed|Failed|Skipped checks):\s*\d+$/;
    const unexpected = !trailingBoundaryValid || rows.some(row => row.length > 0
      && !expectedRow.test(row) && !durationRow.test(row));
    // Windows consoles can decode UTF-8 status bytes using OEM CP437.
    const prefix = '(?:\u2713|\u2717|\u26A0\uFE0F?|\u0393\u00A3\u00F4|\u0393\u00A3\u00F9|\u0393\u00DC\u00E1\u2229\u2555\u00C5)';
    const label = (name: string): number | null => {
      // Count any occurrence of this label before parsing its numeric value.
      // A valid line plus a malformed duplicate must never be called complete.
      const occurrence = new RegExp('(?:^|[^A-Za-z0-9])' + name + '(?=\\W|$)', 'i');
      const candidates = rows.filter(row => occurrence.test(row));
      if (candidates.length !== 1) return null;
      const numeric = new RegExp('^(?:' + prefix + '\\s+)?' + name + ':\\s*(\\d+)$');
      const match = numeric.exec(candidates[0]);
      if (!match) return null;
      const value = Number(match[1]);
      return Number.isSafeInteger(value) && value >= 0 ? value : null;
    };
    const total = label('Total tests');
    const p = label('Passed'), f = label('Failed'), k = label('Skipped checks');
    passed = null; failed = null; skipped = null;
    if (!unexpected && durationIndex >= 0 && region.length > 0
        && total !== null && p !== null && f !== null && k !== null
        && Number.isSafeInteger(p + f) && p + f === total) {
      passed = p; failed = f; skipped = k;
    }
  }
  const maxDiagnosticLines = input.maxDiagnosticLines ?? 20;
  if (!Number.isInteger(maxDiagnosticLines) || maxDiagnosticLines < 1 || maxDiagnosticLines > 50) {
    throw new Error('maxDiagnosticLines must be 1-50');
  }
  const allDiagnostics = lines.filter(line =>
    !/^\s*#\s*(?:pass|fail|skipped|tests)\s+\d+/i.test(line)
    && /(?:FAIL|ERROR|AssertionError|not ok|error TS\d+)/i.test(line));
  const diagnostics = allDiagnostics.slice(-maxDiagnosticLines).map(line => line.slice(0, 400));
  return {
    success: true, logPath: resolved, logBytes: info.size, scannedTailBytes: bytes.length,
    logTruncated: truncated, logSha256: truncated ? null : sha256(bytes),
    exitCode: input.exitCode ?? null, passed, failed, skipped,
    countsComplete: !truncated && passed !== null && failed !== null && skipped !== null,
    diagnostics, diagnosticsOmitted: Math.max(0, allDiagnostics.length - diagnostics.length),
    caveat: 'Counts are parsed from supplied log text; independently verify process exit and full log.',
  };
}
