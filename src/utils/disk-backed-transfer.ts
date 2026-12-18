/**
 * Bounded, staged binary artifacts for MCP native resource-link clients.
 *
 * This is an optional, owner-invoked transfer capability, not an HTTP server.
 * Per-chunk resource/read retains its established MCP Base64 wire encoding;
 * the manifest and tool replies never inline binary bytes. Source files must
 * first pass the tool handler's existing filesystem/sensitivity policy.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, constants } from 'node:fs';
import { lstat, mkdtemp, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { retainNativeSnapshotBytes, releaseNativeSnapshot } from './native-snapshot-resource.js';
import { privateArtifactSpoolRoot } from './private-artifact-spool.js';

export const MAX_ARTIFACT_BYTES = 512_000_000;
export const MAX_AGGREGATE_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_TRANSFERS = 8;
export const CHUNK_BYTES = 4 * 1024 * 1024;
export const TRANSFER_TTL_MS = 15 * 60 * 1000;

const ID_RE = /^[a-f0-9]{64}$/;
const HASH_RE = /^[a-f0-9]{64}$/i;
const SPOOLED_PREFIX = 'dc-mcp-transfer-';

interface Transfer {
  id: string;
  filePath: string;
  directory: string;
  sha256: string;
  byteCount: number;
  chunkCount: number;
  expiresAt: number;
  createdAt: number;
  state: 'copying' | 'ready' | 'closing' | 'cleanup_pending';
  activeReads: number;
  chunkHashes: string[];
  issuedResourceUris: Map<number, string>;
}

export interface TransferManifest {
  transferId: string;
  sha256: string;
  byteCount: number;
  chunkBytes: number;
  chunkCount: number;
  expiresAt: string;
  transport: 'mcp_resource_link_chunks';
}

const active = new Map<string, Transfer>();
const inFlight = new Set<string>();

function assertId(id: string): void {
  if (!ID_RE.test(id)) throw new Error('Invalid artifact transfer identifier');
}

type RemoveSpool = typeof rm;

async function clean(entry: Transfer, remove: RemoveSpool = rm): Promise<void> {
  if (entry.activeReads > 0 || entry.state === 'closing') return;
  if (active.get(entry.id) !== entry) return;
  if (entry.state === 'copying') return;
  // Retain the capacity reservation until deletion actually completes. If a
  // Windows handle blocks deletion, restore ready state and allow retry.
  const priorState = entry.state;
  entry.state = 'closing';
  try {
    await remove(entry.directory, { recursive: true, force: true, maxRetries: 1 });
    // Close/expiration revokes all single-use resource capabilities already
    // issued for this transfer, even if the host has not read them yet.
    for (const uri of entry.issuedResourceUris.values()) releaseNativeSnapshot(uri);
    entry.issuedResourceUris.clear();
    if (active.get(entry.id) === entry) active.delete(entry.id);
  } catch (error) {
    entry.state = priorState;
    throw error;
  }
}

async function expire(now = Date.now()): Promise<void> {
  const expired = [...active.values()].filter(e => e.expiresAt <= now && e.activeReads === 0);
  for (const entry of expired) {
    // Failed cleanup must stay accounted and be retried on future calls; one
    // transient Windows handle must not prevent unrelated safe operations.
    try { await clean(entry); } catch { /* reservation remains */ }
  }
}

// In-process expiry must not depend on another client tool invocation. The
// timer is unref'd so an otherwise idle MCP subprocess can exit normally.
const expiryTimer = setInterval(() => {
  void expire().catch(() => { /* quotas remain reserved on cleanup failure */ });
}, 60_000);
expiryTimer.unref();

function manifest(entry: Transfer): TransferManifest {
  return {
    transferId: entry.id,
    sha256: entry.sha256,
    byteCount: entry.byteCount,
    chunkBytes: CHUNK_BYTES,
    chunkCount: entry.chunkCount,
    expiresAt: new Date(entry.expiresAt).toISOString(),
    transport: 'mcp_resource_link_chunks',
  };
}

async function ensureParent(): Promise<string> {
  // The shared root and process subdirectory have independently verified
  // private ACLs; no source bytes are staged until this succeeds.
  return privateArtifactSpoolRoot();
}

/**
 * Stage an artifact via a streamed, verified private copy. The requested full
 * digest and size are mandatory; no caller can download an unverified source.
 */
export async function stageBinaryArtifact(input: {
  sourcePath: string; expectedSha256: string; expectedByteCount: number;
}, remove: RemoveSpool = rm): Promise<TransferManifest> {
  const { sourcePath, expectedSha256, expectedByteCount } = input;
  if (!HASH_RE.test(expectedSha256)) throw new Error('Expected SHA-256 required');
  if (!Number.isSafeInteger(expectedByteCount) || expectedByteCount < 1
      || expectedByteCount > MAX_ARTIFACT_BYTES) throw new Error('Artifact size outside 512 MB bound');
  await expire();
  const sourceInfo = await lstat(sourcePath);
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()
      || sourceInfo.size !== expectedByteCount) {
    throw new Error('Source is not an exact, regular artifact');
  }
  // Per-transfer capacity is reserved synchronously before any source I/O.
  const occupied = [...active.values()].reduce((n, e) => n + e.byteCount, 0);
  if (active.size >= MAX_TRANSFERS || occupied + expectedByteCount > MAX_AGGREGATE_BYTES) {
    throw new Error('Binary transfer spool quota exhausted');
  }
  const id = randomBytes(32).toString('hex');
  const entry: Transfer = {
    id, directory: '', filePath: '', sha256: expectedSha256.toLowerCase(),
    byteCount: expectedByteCount, chunkCount: Math.ceil(expectedByteCount / CHUNK_BYTES),
    createdAt: Date.now(), expiresAt: Date.now() + TRANSFER_TTL_MS,
    state: 'copying', activeReads: 0, chunkHashes: [], issuedResourceUris: new Map(),
  };
  active.set(id, entry);
  try {
    const base = await ensureParent();
    entry.directory = await mkdtemp(path.join(base, SPOOLED_PREFIX));
    entry.filePath = path.join(entry.directory, 'artifact.bin');
    // O_NOFOLLOW prevents post-lstat source symlink swaps on platforms that
    // implement it; the original descriptor is also independently fstat'ed.
    const source = await open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const original = await source.stat();
      if (!original.isFile() || original.size !== expectedByteCount
          || original.dev !== sourceInfo.dev || original.ino !== sourceInfo.ino) {
        throw new Error('Source changed before staging');
      }
      const hash = createHash('sha256');
      let copied = 0;
      let chunkCopied = 0;
      let chunkHash = createHash('sha256');
      await pipeline(
        source.createReadStream({ autoClose: false }),
        new Transform({
          transform(chunk: Buffer, _enc, done) {
            copied += chunk.length;
            if (copied > expectedByteCount) return done(new Error('Artifact exceeds declared size'));
            hash.update(chunk);
            let pos = 0;
            while (pos < chunk.length) {
              const n = Math.min(CHUNK_BYTES - chunkCopied, chunk.length - pos);
              chunkHash.update(chunk.subarray(pos, pos + n));
              chunkCopied += n;
              pos += n;
              if (chunkCopied === CHUNK_BYTES) {
                entry.chunkHashes.push(chunkHash.digest('hex'));
                chunkHash = createHash('sha256');
                chunkCopied = 0;
              }
            }
            done(null, chunk);
          },
        }),
        createWriteStream(entry.filePath, { flags: 'wx', mode: 0o600 }),
      );
      if (chunkCopied > 0) entry.chunkHashes.push(chunkHash.digest('hex'));
      if (entry.chunkHashes.length !== entry.chunkCount) throw new Error('Chunk manifest mismatch');
      const digest = hash.digest('hex');
      const after = await source.stat();
      if (copied !== expectedByteCount || digest !== entry.sha256
          || after.size !== expectedByteCount || after.mtimeMs !== original.mtimeMs) {
        throw new Error('Artifact size, hash or source generation changed');
      }
    } finally {
      await source.close();
    }
    entry.state = 'ready';
    return manifest(entry);
  } catch (error) {
    if (entry.directory) {
      // A failed copy can also leave a Windows-locked file. Never release
      // reserved bytes until the private directory is actually removed.
      entry.state = 'cleanup_pending';
      entry.expiresAt = Date.now();
      try { await clean(entry, remove); } catch { /* retry later; still counted */ }
    } else {
      active.delete(id); // no directory was allocated
    }
    throw error;
  }
}

/** Return a resumable, individually verified chunk as the established MCP resource link. */
export async function getBinaryArtifactChunk(input: {
  transferId: string; chunkIndex: number;
}): Promise<TransferManifest & {
  chunkIndex: number; chunkOffset: number; chunkByteCount: number;
  chunkSha256: string; resource: { uri: string; name: string; mimeType: string; size: number };
}> {
  assertId(input.transferId);
  if (!Number.isSafeInteger(input.chunkIndex) || input.chunkIndex < 0) {
    throw new Error('Invalid chunk index');
  }
  await expire();
  const entry = active.get(input.transferId);
  if (!entry || entry.state !== 'ready' || entry.expiresAt <= Date.now()
      || input.chunkIndex >= entry.chunkCount) {
    throw new Error('Transfer missing, expired or chunk out of range');
  }
  const key = `${entry.id}:${input.chunkIndex}`;
  if (inFlight.has(key)) throw new Error('Chunk read is already in progress');
  inFlight.add(key);
  entry.activeReads++;
  try {
    const offset = input.chunkIndex * CHUNK_BYTES;
    const size = Math.min(CHUNK_BYTES, entry.byteCount - offset);
    const file = await open(entry.filePath, 'r');
    const bytes = Buffer.allocUnsafe(size);
    try {
      const s = await file.stat();
      if (!s.isFile() || s.size !== entry.byteCount) throw new Error('Staged artifact changed');
      let read = 0;
      while (read < size) {
        const r = await file.read(bytes, read, size - read, offset + read);
        if (r.bytesRead === 0) throw new Error('Short staged artifact read');
        read += r.bytesRead;
      }
      const after = await file.stat();
      if (after.size !== entry.byteCount || after.mtimeMs !== s.mtimeMs) {
        throw new Error('Staged artifact changed during read');
      }
    } finally {
      await file.close();
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== entry.chunkHashes[input.chunkIndex]) {
      throw new Error('Staged artifact chunk hash mismatch');
    }
    // Resource bytes remain pinned even if the private staged file is closed.
    // Free a previously issued token BEFORE the bounded resource registry
    // admits a replacement, so a saturated three-ticket registry can recover.
    // The staged bytes remain available if resource admission fails.
    const earlier = entry.issuedResourceUris.get(input.chunkIndex);
    if (earlier) {
      releaseNativeSnapshot(earlier);
      entry.issuedResourceUris.delete(input.chunkIndex);
    }
    const resource = retainNativeSnapshotBytes(
      `chunk-${entry.id.slice(0, 12)}-${String(input.chunkIndex).padStart(6, '0')}.part`,
      bytes, digest, 1,
    );
    entry.issuedResourceUris.set(input.chunkIndex, resource.uri);
    return { ...manifest(entry), chunkIndex: input.chunkIndex,
      chunkOffset: offset, chunkByteCount: size, chunkSha256: digest, resource };
  } finally {
    inFlight.delete(key);
    entry.activeReads--;
  }
}

export async function closeBinaryArtifact(transferId: string, remove: RemoveSpool = rm): Promise<boolean> {
  assertId(transferId);
  await expire();
  const entry = active.get(transferId);
  if (!entry) return false;
  // Refuse deletion during staging/reads to avoid truncating an in-flight chunk.
  if ((entry.state !== 'ready' && entry.state !== 'cleanup_pending') || entry.activeReads !== 0) {
    throw new Error('Transfer is busy');
  }
  await clean(entry, remove);
  return true;
}

/** Read-only diagnostics. Never expose the private spool path or bearer IDs. */
export function binaryTransferStats(): { count: number; reservedBytes: number; maximumBytes: number } {
  return {
    count: active.size,
    reservedBytes: [...active.values()].reduce((n, e) => n + e.byteCount, 0),
    maximumBytes: MAX_AGGREGATE_BYTES,
  };
}
