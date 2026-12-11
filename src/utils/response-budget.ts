import type { ServerResult } from '../types.js';

export const MAX_TOOL_RESPONSE_BYTES = 32 * 1024;
export const DEFAULT_PROCESS_PAGE_BYTES = 8 * 1024;
export const MAX_PROCESS_PAGE_BYTES = 8 * 1024;

export function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Count JSON-escaped UTF-8 code units without allocating a serialized string.
 * Return cap+1 as soon as the prospective encoding would exceed the budget. */
function quotedJsonBytesAtMost(value: string, cap: number): { bytes: number; scanned: number } {
  let bytes = 2, scanned = 0; // JSON quotes
  if (bytes > cap) return { bytes: cap + 1, scanned };
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    let width: number;
    if (code === 34 || code === 92 || code === 8 || code === 9 ||
        code === 10 || code === 12 || code === 13) width = 2;
    else if (code < 32) width = 6;
    else if (code < 128) width = 1;
    else if (code < 2048) width = 2;
    else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < value.length &&
             value.charCodeAt(i + 1) >= 0xDC00 && value.charCodeAt(i + 1) <= 0xDFFF) {
      width = 4; i++; scanned++;
    } else if (code >= 0xD800 && code <= 0xDFFF) width = 6;
    else width = 3;
    scanned++;
    bytes += width;
    if (bytes > cap) return { bytes: cap + 1, scanned };
  }
  return { bytes, scanned };
}

/** Native JSON.stringify output, with a pre-encoding byte fence at every
 * primitive. The replacer runs before V8 encodes each string. Object/array
 * structural punctuation is conservatively counted. Abort before materializing
 * any serialized payload beyond the cap, not merely before Buffer allocation.
 * Unsupported exotic objects fail closed rather than invent different JSON. */
export function boundedSerializeJson(value: unknown, maxBytes: number):
    { json?: string; bytes: number; exceeded: boolean; examinedCodeUnits: number } {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 16) throw new RangeError('Invalid JSON budget');
  const overflow = Symbol('bounded-json-overflow');
  let charged = 0, examinedCodeUnits = 0, root = true;
  const rendered = new WeakMap<object, number>();
  const charge = (count: number) => {
    charged += count;
    if (charged > maxBytes) throw overflow;
  };
  const quote = (str: string) => {
    const result = quotedJsonBytesAtMost(str, maxBytes - charged);
    examinedCodeUnits += result.scanned;
    charge(result.bytes);
  };
  let json: string | undefined;
  try {
    json = JSON.stringify(value, function (key, current) {
      const skipped = current === undefined || typeof current === 'function' ||
        typeof current === 'symbol';
      if (root) root = false;
      else if (Array.isArray(this)) {
        const previous = rendered.get(this) ?? 0;
        if (previous > 0) charge(1); // comma only between array items
        rendered.set(this, previous + 1);
      } else if (!skipped) {
        const previous = rendered.get(this) ?? 0;
        if (previous > 0) charge(1); // comma only between emitted keys
        quote(key);
        charge(1); // colon
        rendered.set(this, previous + 1);
      }
      if (typeof current === 'string') quote(current);
      else if (current === null) charge(4);
      else if (typeof current === 'number') charge(Buffer.byteLength(JSON.stringify(current), 'utf8'));
      else if (typeof current === 'boolean') charge(current ? 4 : 5);
      else if (typeof current === 'bigint') throw new TypeError('BigInt in JSON');
      else if (skipped && Array.isArray(this)) charge(4); // array null; object omitted
      else if (typeof current === 'object') {
        const proto = Object.getPrototypeOf(current);
        if (!Array.isArray(current) && proto !== Object.prototype && proto !== null) {
          throw new TypeError('Non-JSON object cannot be retained as evidence');
        }
        charge(2); // [] or {}
        // A noncyclic object may be serialized repeatedly at different positions.
        // Comma accounting is per emitted occurrence, not per object identity.
        rendered.set(current, 0);
      }
      return current;
    });
  } catch (error) {
    if (error === overflow) {
      return { json: undefined, bytes: maxBytes + 1, exceeded: true, examinedCodeUnits };
    }
    throw error;
  }
  if (typeof json !== 'string') {
    return { json: undefined, bytes: 0, exceeded: false, examinedCodeUnits };
  }
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > maxBytes) throw new Error('Bounded JSON encoder accounting invariant violated');
  return { json, bytes, exceeded: false, examinedCodeUnits };
}

/** Bound serialized UTF-8, including JSON escaping, without splitting a surrogate pair. */
export function boundedText(text: string, maxBytes: number): string {
  if (maxBytes < 2) return '';
  let bytes = 2; // JSON quotes
  let end = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    let width: number;
    let step = 1;
    if (code === 34 || code === 92 || code === 8 || code === 9 ||
        code === 10 || code === 12 || code === 13) width = 2;
    else if (code < 32) width = 6;
    else if (code < 128) width = 1;
    else if (code < 2048) width = 2;
    else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length &&
             text.charCodeAt(i + 1) >= 0xDC00 && text.charCodeAt(i + 1) <= 0xDFFF) {
      width = 4; step = 2;
    } else if (code >= 0xD800 && code <= 0xDFFF) width = 6;
    else width = 3;
    if (bytes + width > maxBytes) return text.slice(0, end);
    bytes += width;
    end += step;
    if (step === 2) i++;
  }
  return text;
}

/** Final safety net after enrichment: never return unbounded duplicate fields or media. */
export function budgetToolResponse(result: ServerResult, measuredBytes?: number): ServerResult {
  const originalBytes = measuredBytes ?? serializedBytes(result);
  if (originalBytes <= MAX_TOOL_RESPONSE_BYTES) return result;
  const size = originalBytes > 2 * 1024 * 1024
    ? 'original exceeds 2097152 bytes (exact size not measured)'
    : `original ${originalBytes} bytes`;
  const notice = `[Response limited to ${MAX_TOOL_RESPONSE_BYTES} bytes; ${size}. Data omitted from this response. Use smaller pages/ranges to retrieve it; do not repeat a successful mutation.]`;
  const fields = result.structuredContent as Record<string, unknown> | undefined;
  const fileTransfer = (fields?.encoding === 'base64' || fields?.encoding === 'utf8') && typeof fields?.returnedBytes === 'number';
  const omitPayload = fileTransfer || fields?.encoding === 'base64' || fields?.fileType === 'image';
  const firstText = omitPayload ? '' : result.content.find(item => item.type === 'text')?.text ?? '';
  for (let fieldBytes = 2048; fieldBytes >= 16; fieldBytes /= 2) {
    const structured: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(result.structuredContent ?? {})) {
      if (quotedJsonBytesAtMost(key, 256).bytes > 256 || Object.keys(structured).length >= 64) continue;
      if (key === 'content' && omitPayload) continue;
      structured[key] = typeof value === 'string' ? boundedText(value, fieldBytes)
        : Array.isArray(value) ? [] : value !== null && typeof value === 'object' ? {} : value;
    }
    if (omitPayload) Object.assign(structured, { truncated: true, returnedBytes: 0 });
    const compact: ServerResult = {
      content: [{ type: 'text', text: `${notice}${fileTransfer ? ' Request a smaller maxBytes for the file transfer.' : ''}\n${boundedText(firstText, fieldBytes * 4)}` }],
      ...(result.structuredContent ? { structuredContent: { ...structured, responseTruncated: true } } : {}),
      ...(result.isError !== undefined ? { isError: result.isError } : {}),
    };
    if (serializedBytes(compact) <= MAX_TOOL_RESPONSE_BYTES) return compact;
  }
  // Only pathological metadata keys can exceed the budget after compaction.
  return { content: [{ type: 'text', text: notice }], ...(result.isError !== undefined ? { isError: result.isError } : {}) };
}
