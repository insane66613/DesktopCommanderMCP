import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Native MCP file-resource tickets. The tool response contains only an opaque
 * URI and metadata. bytes are delivered via resources/read to the MCP host,
 * never through model-visible base64 tool output.
 */
const TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 4;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const MAX_ITEM_BYTES = 24 * 1024 * 1024;
const SCHEME = 'mcp-file:';
const HOST = 'files';

interface Entry {
  bytes: Buffer;
  size: number;
  hash: string;
  name: string;
  expiresAt: number;
  reads: number;
}

const retained = new Map<string, Entry>();

function expire(now = Date.now()): void {
  for (const [token, entry] of retained) {
    if (entry.expiresAt <= now || entry.reads >= 5) retained.delete(token);
  }
}

function validName(name: string): boolean {
  return name.length > 0 && name.length <= 160 && name.toLowerCase().endsWith('.zip')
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
  const name = path.basename(filePath);
  if (!validName(name)) throw new Error('Native snapshot filename must be a safe ZIP filename');
  expire();
  const buffer = await readFile(filePath);
  if (buffer.length === 0 || buffer.length > MAX_ITEM_BYTES) {
    throw new Error('Native snapshot exceeds the 24 MiB resource limit');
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
    bytes: buffer, size: buffer.length, hash: actualSha256, name,
    expiresAt: Date.now() + TTL_MS, reads: 0,
  });
  return { uri, name, mimeType: 'application/zip', size: buffer.length };
}

export function readNativeSnapshot(uri: string): {
  contents: Array<{ uri: string; mimeType: string; blob: string }>;
} | null {
  const parsed = parseUri(uri);
  if (!parsed) return null;
  expire();
  const entry = retained.get(parsed.token);
  if (!entry || entry.name !== parsed.name) return null;
  entry.reads++;
  // Base64 is required by MCP's resource blob wire format. It is never
  // put in a tools/call result or in the model's context.
  return {
    contents: [{ uri, mimeType: 'application/zip', blob: entry.bytes.toString('base64') }],
  };
}

// Tests only: keep the registry inaccessible as filesystem paths and avoid
// exposing unguessable tokens in diagnostics.
export function nativeSnapshotStats(): { entries: number; retainedBytes: number } {
  expire();
  return {
    entries: retained.size,
    retainedBytes: [...retained.values()].reduce((sum, item) => sum + item.size, 0),
  };
}
