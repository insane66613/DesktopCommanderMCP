# Recoverable oversized read-only MCP tool output

## Scope and custody
The default 32-KiB MCP response budget and older text callers are unchanged.
For supported **read-only** tools, a native client may opt in on its
`tools/call` request by setting `params._meta.deskcommandPreserveResponse=true`.
Only if the output exceeds 32 KiB, succeeds, has a trusted transport
`sessionId` **or**, on stateless transports only, an explicit 256-bit
`deskcommandEvidenceKey` supplied in `params._meta`, and serializes to at most
2 MiB does the server keep the
**complete original JSON response bytes in RAM** for five minutes.

The bounded fallback response then contains `structuredContent.responseEvidence`
with a cryptographically random receipt ID, exact SHA-256, byte count,
informational expiry and max page size. The receipt's `expiresAt` is a wall-clock ISO timestamp for display; actual page accessibility is enforced by a separate monotonic elapsed-time deadline, so system-clock jumps cannot extend or prematurely end the five-minute lifetime. No credential or source contents are indexed or
written to a new file. This is **not** durable through service restart,
cross-agent context, an unrestricted remote resource, or permission to replay
a historical mutation. Where the MCP transport provides no stable session ID,
clients must generate a separate cryptographically random 32-byte base64url
`deskcommandEvidenceKey` and supply it with the original opt-in request.
Only its hash is retained, and the same proof must be passed to the page tool.
When a trusted transport-owned session is available, it always takes precedence and a
supplied bearer key cannot downgrade the session binding. Stateful scope is
constructed from the server's transport object and MCP-provided session ID,
not caller arguments or `_meta`. A session without a trusted transport object
is ineligible; it cannot silently fall back to bearer mode. This is not
authentication of a human, provider account, or remote identity. The existing
stdio server has one transport per process; the local HTTP bridge creates one
independent child server per HTTP session, isolating its RAM cache. Stateless receipts
remain inaccessible through stateful sessions, even with the key. The key is a
**transferable bearer proof, not authenticated agent identity**.
Original execution lineage is tracked separately from the receiving request.
Deduplicated followers have their own receipt and receiving request ID but
share the leader invocationId and sourceRequestId, with
`executionDeduplicated: true`. These IDs are **process-local causal markers**,
not proof of account/provider or human identity.
Do not send the receipt or proof to logs or other clients. Pages must use
the same service process/ingress.

## Lossless paging
Call `read_response_evidence_page` with:
```json
{"receiptId":"<value returned by responseEvidence>","offset":0,
 "maxBytes":6144,"expectedSha256":"<value returned by responseEvidence>",
 "evidenceKey":"<same original client key if used>"}
```
Response `structuredContent` has base64 `data`, exact byte `offset`,
`returnedBytes`, `totalBytes`, `pageSha256`, full `sha256`,
`nextOffset` (null when complete), `sourceTool` and `expiresAt`.
Decode each base64 page to bytes, concatenate in offset order, verify
the final SHA-256 and parse the original JSON only after complete retrieval.
A missing/expired/moved receipt, missing proof or wrong transport session
fails without revealing whether another caller has it. A single 6-KiB page fits the 32-KiB MCP envelope.

Read-only eligible sources: `read_file`, `read_multiple_files`,
`list_directory`, `list_processes`, `list_sessions`,
`get_usage_stats`, `get_file_info`, `get_coding_efficiency`.
Explicit opt-in is required; existing source-specific file/process/Git
paging remains preferable where available. Mutations, configuration,
credential/history and UI preview tools are excluded.

## Budgets and failure semantics
At most 16 receipts, 8 MiB in aggregate, 4 receipts/4 MiB per binding, 2 MiB per receipt, a fixed
five-minute monotonic *accessibility* deadline and 6,144 raw bytes per page. The
`expiresAt` field is an informational wall-clock estimate captured when the ticket
is created; a later system-clock jump can make it differ from elapsed expiry.
The allocating custody's oldest receipts are evicted first; global saturation refuses the new receipt rather than evicting another custody's bytes. No binding has an unconditional global reservation. Expired receipts become inaccessible
on read or write. A single unreferenced expiry timer also clears and zeroizes
expired buffers in an idle process, without keeping the process alive. Event-loop
stalls can delay physical zeroization beyond the nominal TTL; the monotonic deadline
still prevents a late page read. No durable scheduler or disk copy is introduced. Oversized, failed, unbound (no session or valid key) or ineligible responses
keep the old bounded fallback without implying that raw bytes survived.
The opted-in encoder tracks exact JSON-escaped UTF-8 and structural punctuation
bytes during native JSON serialization and aborts before materializing payloads
exceeding 2 MiB; admitted JSON bytes are unchanged.
Oversized payload notices and completion accounting identify a lower bound,
not a fabricated exact original byte count. No full JSON string is created for
an overflowed evidence request.
Non-serializable results (throwing getters or `toJSON`, circular references,
unsupported non-JSON objects, or `undefined` root serialization) fail closed
without being misclassified as 2 MiB overflows and without turning completed
executions into replayable failures.
No result can be looked up by a filename, tool name or user-supplied label.
The server returns no repeat-execution instruction for successful writes.

## Validation
Use the existing branch and canonical Notion task. Validate strict JSON
output schema and byte-for-byte paging under authenticated session and
foreign-session rejection. Native HTTP acceptance must demonstrate matching
same-session retrieval and failed foreign-session access before protected
promotion. Actual model tokens are not measured by response byte counts.

## Single-flight execution scope and receipt issuance
Single-flight coalescing is permitted only for requests with the same
server-derived stateful transport/session scope. Stateless calls without a
trusted execution scope do not coalesce, even if arguments happen to match.
A caller-provided evidence key is a page-access bearer proof, never proof
of an authenticated account or permission to share an execution.

Each issued receipt creates a bounded `response_evidence_receipt_issued`
history event joining its receiving request to the producing invocation.
Each issuance event has a fresh server-generated `receiptEventId`; the client's
`sanitycloud_request_id` is a nonunique correlation hint, not event identity.
This event indicates whether a request was deduplicated and records only
opaque process-local causal markers and a custody *class*. It excludes the
receipt ID, bearer evidence key, raw binding, page bytes and source contents.
The server composes the existing close hook and clears the RAM store even if
that earlier hook fails. The unreferenced expiry timer is process-local and
introduces no durable replay mechanism.

## Causality and journal privacy
Each retained receipt carries a server-generated invocation ID and the
request correlation ID. Pages expose these IDs to relate reconstruction to the
original tool-history record. This is process-local call causality, not an
independent durable audit or proof of a remote provider/account. Page calls
follow the normal request history, with receipt ID, bearer key and base64
content redacted from persistent history and argument logs. UI-origin hints
in tool arguments are caller claims, not authentication boundaries; opt-in and
the read-tool allowlist remain mandatory. In a stateless transport the evidence
key is transferable; keep it confidential. The 2 MiB admission cap limits the
retained byte Buffer, not the size of a result already constructed by a tool
handler. The server reuses one JSON serialization for eligible results.
