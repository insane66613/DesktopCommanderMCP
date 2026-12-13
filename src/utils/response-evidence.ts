import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { ServerResult } from '../types.js';
import { boundedSerializeJson } from './response-budget.js';

/** Session-local opt-in, RAM-only lossless overflow cache. No disk, indexing or mutation replay. */
export const RESPONSE_EVIDENCE_MAX_BYTES = 2 * 1024 * 1024;
export const RESPONSE_EVIDENCE_TOTAL_BYTES = 8 * 1024 * 1024;
export const RESPONSE_EVIDENCE_MAX_ENTRIES = 16;
// Admit at most two full-sized receipts per custody before allocating more.
// A saturated global pool fails admission rather than evicting another custody.
export const RESPONSE_EVIDENCE_PER_BINDING_ENTRIES = 4;
export const RESPONSE_EVIDENCE_PER_BINDING_BYTES = 4 * 1024 * 1024;
export const RESPONSE_EVIDENCE_TTL_MS = 5 * 60 * 1000;
export const RESPONSE_EVIDENCE_PAGE_BYTES = 6144;
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const TICKET = /^[a-zA-Z0-9_-]{43}$/;
// One authenticated MCP transport is installed per server child. Never accept
// scope identifiers from args/_meta: the key is the live server-owned object.
const TRANSPORT_IDS = new WeakMap<object, string>();
export function transportScopedSessionId(sessionId: string | undefined,
  transport: object | undefined): string | undefined {
  if (!sessionId) return undefined;
  if (!transport || typeof transport !== 'object' || sessionId.length > 160) return undefined;
  let scope = TRANSPORT_IDS.get(transport);
  if (!scope) { scope = randomBytes(16).toString('hex'); TRANSPORT_IDS.set(transport, scope); }
  return `${scope}:${sessionId}`;
}


export type EvidencePageRequest = {
  receiptId: string; offset?: number; maxBytes?: number;
  expectedSha256?: string; evidenceKey?: string;
};
type Entry = {
  bytes: Buffer; binding: string; sourceTool: string;
  sha256: string; expiresAt: number; elapsedDeadline: number;
  invocationId: string; sourceRequestId: string;
  receiptRequestId: string; executionDeduplicated: boolean;
};
export class ResponseEvidenceStore {
  private entries = new Map<string, Entry>();
  private occupied = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    private readonly wallClock: () => number = Date.now,
    private readonly elapsedClock: () => number = () => performance.now(),
    private readonly createTimer: typeof setTimeout = setTimeout,
    private readonly stopTimer: typeof clearTimeout = clearTimeout,
  ) {}
  // A single unref'd timer targets the earliest monotonic deadline. No
  // idle process can retain expired bytes indefinitely; shutdown is unblocked.
  private scheduleExpiry() {
    if (this.expiryTimer !== null) this.stopTimer(this.expiryTimer);
    this.expiryTimer = null;
    if (this.entries.size === 0) return;
    let next = Infinity;
    for (const entry of this.entries.values()) next = Math.min(next, entry.elapsedDeadline);
    const delay = Math.max(1, Math.ceil(next - this.elapsedClock()));
    this.expiryTimer = this.createTimer(() => {
      this.expiryTimer = null;
      this.sweep();
    }, delay);
    this.expiryTimer?.unref?.();
  }
  private sweep() {
    const now = this.elapsedClock();
    for (const [id, value] of this.entries) {
      if (value.elapsedDeadline <= now) this.remove(id);
    }
    this.scheduleExpiry();
  }
  private remove(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.occupied -= entry.bytes.length;
    entry.bytes.fill(0);
    this.entries.delete(id);
  }
  private evictToFit(size: number, binding: string): boolean {
    const mine = [...this.entries].filter(([, entry]) => entry.binding === binding);
    let remainingCount = this.entries.size, total = this.occupied;
    let myCount = mine.length;
    let myBytes = mine.reduce((sum, [, entry]) => sum + entry.bytes.length, 0);
    const evict: string[] = [];
    // Plan before zeroizing. A refused allocation must not destroy existing
    // receipts merely because foreign custodies have filled global capacity.
    for (const [id, entry] of mine) {
      if (myCount < RESPONSE_EVIDENCE_PER_BINDING_ENTRIES &&
        myBytes + size <= RESPONSE_EVIDENCE_PER_BINDING_BYTES &&
        remainingCount < RESPONSE_EVIDENCE_MAX_ENTRIES &&
        total + size <= RESPONSE_EVIDENCE_TOTAL_BYTES) break;
      evict.push(id);
      remainingCount--; total -= entry.bytes.length;
      myCount--; myBytes -= entry.bytes.length;
    }
    if (myCount >= RESPONSE_EVIDENCE_PER_BINDING_ENTRIES ||
      myBytes + size > RESPONSE_EVIDENCE_PER_BINDING_BYTES ||
      remainingCount >= RESPONSE_EVIDENCE_MAX_ENTRIES ||
      total + size > RESPONSE_EVIDENCE_TOTAL_BYTES) return false;
    for (const id of evict) this.remove(id);
    return true;
  }
  private binding(sessionId: string | undefined, evidenceKey?: string): string | null {
    // A trusted transport session takes precedence over caller-controlled metadata.
    // A proof key is supported only for genuinely stateless transports.
    if (sessionId && sessionId.length <= 256) return 'session:' + sessionId;
    if (sessionId) return null;
    if (evidenceKey === undefined || !TICKET.test(evidenceKey)) return null;
    return 'key:' + digest(Buffer.from(evidenceKey, 'ascii'));
  }
  put(sessionId: string | undefined, sourceTool: string, result: ServerResult,
    evidenceKey?: string, serializedJson?: string,
    origin?: { invocationId: string; requestId: string;
      receiptRequestId?: string; executionDeduplicated?: boolean }) {
    const binding = this.binding(sessionId, evidenceKey);
    if (!binding || !sourceTool || result.isError === true) return null;
    let serialized: string;
    let length: number;
    try {
      if (serializedJson !== undefined) {
        serialized = serializedJson;
        length = Buffer.byteLength(serialized, 'utf8');
      } else {
        const bounded = boundedSerializeJson(result, RESPONSE_EVIDENCE_MAX_BYTES);
        if (bounded.exceeded || bounded.json === undefined) return null;
        serialized = bounded.json;
        length = bounded.bytes;
      }
    } catch { return null; }
    // No rejected result is fully serialized by this store.
    if (length <= 0 || length > RESPONSE_EVIDENCE_MAX_BYTES) return null;
    this.sweep();
    if (!this.evictToFit(length, binding)) return null;
    const raw = Buffer.from(serialized, 'utf8');
    const receiptId = randomBytes(32).toString('base64url');
    const sha256 = digest(raw);
    const expiresAt = this.wallClock() + RESPONSE_EVIDENCE_TTL_MS;
    const elapsedDeadline = this.elapsedClock() + RESPONSE_EVIDENCE_TTL_MS;
    this.entries.set(receiptId, { bytes: raw, binding, sourceTool, sha256,
      expiresAt, elapsedDeadline,
      invocationId: origin?.invocationId ?? randomBytes(16).toString('hex'),
      sourceRequestId: origin?.requestId ?? randomBytes(16).toString('hex'),
      receiptRequestId: origin?.receiptRequestId ?? origin?.requestId ?? randomBytes(16).toString('hex'),
      executionDeduplicated: origin?.executionDeduplicated === true });
    this.occupied += raw.length;
    this.scheduleExpiry();
    return { receiptId, sourceTool, sha256, totalBytes: raw.length,
      invocationId: this.entries.get(receiptId)!.invocationId,
      sourceRequestId: this.entries.get(receiptId)!.sourceRequestId,
      receiptRequestId: this.entries.get(receiptId)!.receiptRequestId,
      executionDeduplicated: this.entries.get(receiptId)!.executionDeduplicated,
      expiresAt: new Date(expiresAt).toISOString(), maxPageBytes: RESPONSE_EVIDENCE_PAGE_BYTES,
      storage: 'process_memory' as const,
      sameSessionRequired: binding.startsWith('session:'),
      evidenceKeyRequired: binding.startsWith('key:') };
  }
  page(sessionId: string | undefined, input: EvidencePageRequest) {
    this.sweep();
    const binding = this.binding(sessionId, input?.evidenceKey);
    if (!binding || !input || typeof input.receiptId !== 'string' ||
      !TICKET.test(input.receiptId)) throw new Error('Invalid or expired response receipt');
    const item = this.entries.get(input.receiptId);
    if (!item || item.binding !== binding)
      throw new Error('Invalid or expired response receipt');
    if (input.expectedSha256 !== undefined &&
      (!/^[a-fA-F0-9]{64}$/.test(input.expectedSha256) ||
       input.expectedSha256.toLowerCase() !== item.sha256))
      throw new Error('Response digest mismatch');
    const offset = input.offset ?? 0, maxBytes = input.maxBytes ?? RESPONSE_EVIDENCE_PAGE_BYTES;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= item.bytes.length ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 256 || maxBytes > RESPONSE_EVIDENCE_PAGE_BYTES)
      throw new Error('Invalid response page bounds');
    const end = Math.min(item.bytes.length, offset + maxBytes);
    const slice = item.bytes.subarray(offset, end);
    return {
      success: true, receiptId: input.receiptId, sourceTool: item.sourceTool,
      invocationId: item.invocationId, sourceRequestId: item.sourceRequestId,
      receiptRequestId: item.receiptRequestId,
      executionDeduplicated: item.executionDeduplicated,
      encoding: 'base64' as const, data: slice.toString('base64'),
      offset, returnedBytes: slice.length, totalBytes: item.bytes.length,
      sha256: item.sha256, pageSha256: digest(slice),
      nextOffset: end === item.bytes.length ? null : end,
      expiresAt: new Date(item.expiresAt).toISOString(),
    };
  }
  metrics() {
    this.sweep();
    return { entries: this.entries.size, bytes: this.occupied };
  }
  discard(receiptId: string) { this.remove(receiptId); this.scheduleExpiry(); }
  clear() { for (const id of [...this.entries.keys()]) this.remove(id); this.scheduleExpiry(); }
}
/** Compose the existing SDK close callback instead of replacing it silently.
 * This process owns only one server transport. Transport disconnect or restart
 * invalidates RAM custody. Any previous lifecycle error cannot skip cleanup.
 */
export function composeEvidenceClose(server: { onclose?: (() => void) | null },
  store: ResponseEvidenceStore): void {
  const prior = server.onclose;
  server.onclose = () => {
    try { prior?.call(server); } finally { store.clear(); }
  };
}
export const responseEvidenceStore = new ResponseEvidenceStore();
