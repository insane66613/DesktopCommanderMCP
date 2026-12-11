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
When a stable transport session is available, it always takes precedence and a
supplied bearer key cannot downgrade the session binding. Stateless receipts
remain inaccessible through stateful sessions, even with the key. The key is a
**transferable bearer proof, not authenticated agent identity**.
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
At most 16 receipts, 8 MiB in aggregate, 2 MiB per receipt, a fixed
five-minute monotonic *accessibility* deadline and 6,144 raw bytes per page. The
`expiresAt` field is an informational wall-clock estimate captured when the ticket
is created; a later system-clock jump can make it differ from elapsed expiry.
Oldest items are evicted when quotas require. Expired receipts become inaccessible
on the next read or write, which also zeroes retained bytes; without a subsequent
call, a buffer may remain in bounded process RAM past its nominal TTL. There is no
background scheduler. Oversized, failed, unbound (no session or valid key) or ineligible responses
keep the old bounded fallback without implying that raw bytes survived.
No result can be looked up by a filename, tool name or user-supplied label.
The server returns no repeat-execution instruction for successful writes.

## Validation
Use the existing branch and canonical Notion task. Validate strict JSON
output schema and byte-for-byte paging under authenticated session and
foreign-session rejection. Native HTTP acceptance must demonstrate matching
same-session retrieval and failed foreign-session access before protected
promotion. Actual model tokens are not measured by response byte counts.
