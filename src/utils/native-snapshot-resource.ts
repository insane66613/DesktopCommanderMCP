import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Native MCP file-resource tickets. The tool response contains only an opaque
 * URI and metadata. bytes are delivered via resources/read to the MCP host,
 * never through model-visible base64 tool output.
 */
const TTL_MS = 2 * 60 * 1000;
const MAX_ENTRIES = 3;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_ITEM_BYTES = 16 * 1024 * 1024;
// MCP resource blobs are Base64 on the wire. Cap total generated encoded
// bytes across all concurrent readers, not merely retained Buffer memory.
const BLOB_WINDOW_MS = 30 * 1000;
const MAX_BLOB_WINDOW_BYTES = 48 * 1024 * 1024;
const SCHEME = 'mcp-file:';
const HOST = 'files';

interface Entry {
  mimeType: string;
  bytes: Buffer;
  size: number;
  hash: string;
  name: string;
  expiresAt: number;
  reads: number;
  readLimit: 1 | 2;
}

const retained = new Map<string, Entry>();
const issuedBlobs: Array<{ at: number; bytes: number }> = [];

function expire(now = Date.now()): void {
  // A single Node event loop serializes check-and-reserve for every read,
  // even when proxy calls arrive concurrently.
  for (let i = issuedBlobs.length - 1; i >= 0; i--) {
    if (issuedBlobs[i].at <= now - BLOB_WINDOW_MS) issuedBlobs.splice(i, 1);
  }
  for (const [token, entry] of retained) {
    if (entry.expiresAt <= now || entry.reads >= entry.readLimit) retained.delete(token);
  }
}

function validName(name: string): boolean {
  return name.length > 0 && name.length <= 160
    && (name.toLowerCase().endsWith('.zip')
      || /^chunk-[a-f0-9]{12}-[0-9]{6}\.part$/.test(name))
    && !/[\\/\0\x00-\x1f<>:"|?*]/.test(name)
    && name !== '.' && name !== '..';
}

function parseUri(uri: string): { token: string; name: string } | null {
  try {
    const u = new URL(uri);
    if (u.protocol !== SCHEME || u.hostname !== HOST || u.username || u.password
      || u.port || u.search || u.hash) return null;
    const parts = u.pathname.split('/');
    if (parts.length !== 3 || parts[0] !== '') return null;
    const token = parts[1];
    const name = decodeURIComponent(parts[2]);
    if (!/^[a-f0-9]{64}$/.test(token) || !validName(name)) return null;
    return { token, name };
  } catch {
    return null;
  }
}

/**
 * Pins the exact verified bytes in memory, so later source-file edits,
 * replacement or removal cannot change a previously issued resource.
 */
export async function retainNativeSnapshot(
  filePath: string, expectedSha256: string,
): Promise<{ uri: string; name: string; mimeType: string; size: number }> {
  const buffer = await readFile(filePath);
  return retainNativeSnapshotBytes(path.basename(filePath), buffer, expectedSha256);
}

// Reserve synchronously before archive publication; no await inside admission.
export function retainNativeSnapshotBytes(
  name: string, buffer: Buffer, expectedSha256: string, readLimit: 1 | 2 = 2,
): { uri: string; name: string; mimeType: string; size: number } {
  if (!validName(name)) throw new Error('Native snapshot filename must be a safe ZIP filename');
  if (readLimit !== 1 && readLimit !== 2) throw new Error('Invalid native snapshot read limit');
  expire();
  if (buffer.length === 0 || buffer.length > MAX_ITEM_BYTES) {
    throw new Error('Native snapshot exceeds the 16 MiB resource limit');
  }
  const actualSha256 = createHash('sha256').update(buffer).digest('hex');
  if (actualSha256 !== expectedSha256.toLowerCase()) {
    throw new Error('Native snapshot byte identity mismatch');
  }
  const occupied = [...retained.values()].reduce((sum, item) => sum + item.size, 0);
  if (retained.size >= MAX_ENTRIES || occupied + buffer.length > MAX_TOTAL_BYTES) {
    throw new Error('Native snapshot resource budget exhausted; do not replay an existing file operation');
  }
  const token = randomBytes(32).toString('hex');
  const uri = `mcp-file://files/${token}/${encodeURIComponent(name)}`;
  retained.set(token, {
    mimeType: name.endsWith('.part') ? 'application/octet-stream' : 'application/zip',
    bytes: buffer, size: buffer.length, hash: actualSha256, name,
    expiresAt: Date.now() + TTL_MS, reads: 0, readLimit,
  });
  return { uri, name, mimeType: name.endsWith('.part') ? 'application/octet-stream' : 'application/zip', size: buffer.length };
}

export function releaseNativeSnapshot(uri: string): boolean {
  const parsed = parseUri(uri);
  if (!parsed) return false;
  const entry = retained.get(parsed.token);
  return !!entry && entry.name === parsed.name && retained.delete(parsed.token);
}

export function readNativeSnapshot(uri: string): {
  contents: Array<{ uri: string; mimeType: string; blob: string }>;
} | null {
  const parsed = parseUri(uri);
  if (!parsed) return null;
  expire();
  const entry = retained.get(parsed.token);
  if (!entry || entry.name !== parsed.name) return null;
  const encodedBytes = Math.ceil(entry.size / 3) * 4;
  const alreadyIssued = issuedBlobs.reduce((sum, item) => sum + item.bytes, 0);
  if (alreadyIssued + encodedBytes > MAX_BLOB_WINDOW_BYTES) return null;
  // Reserve before encoding; rejected reads do not consume the ticket.
  issuedBlobs.push({ at: Date.now(), bytes: encodedBytes });
  entry.reads++;
  // Base64 is required by MCP's resource blob wire format. It is never
  // put in a tools/call result or in the model's context.
  return {
    contents: [{ uri, mimeType: entry.mimeType, blob: entry.bytes.toString('base64') }],
  };
}

// Tests only: keep the registry inaccessible as filesystem paths and avoid
// exposing unguessable tokens in diagnostics.
export function nativeSnapshotStats(): {
  entries: number; retainedBytes: number; generatedBlobBytesInWindow: number;
} {
  expire();
  return {
    entries: retained.size,
    retainedBytes: [...retained.values()].reduce((sum, item) => sum + item.size, 0),
    generatedBlobBytesInWindow: issuedBlobs.reduce((sum, item) => sum + item.bytes, 0),
  };
}
