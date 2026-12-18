# DeskCommand output context preservation

## Objective and compatibility
This is an additive change to `inspect_source_batch`, not a global output
interceptor. Legacy clients continue receiving `responseMode: full` when no
mode is specified. Native clients that consume `structuredContent` should
prefer `compact` to eliminate duplicated source from `content[].text`.
`manifest` returns file coordinates, Git blob/selection hashes and omission
metadata, without source content. All three modes retain the same source
authorization and stale-HEAD validation.

## Exact evidence
Every source response is pinned to `sourceCommit` plus an explicit committed
path and 1-based inclusive line coordinates. `selectedSha256` hashes the
returned bytes, and `blobSha256` hashes the original Git blob. Use
`sourceEncoding: exact_utf8` to preserve original line endings and byte
offsets. These identifiers are stable **Git re-read coordinates**, not local
storage handles or claims about what an AI model retained. The existing
Git blob cache may retain source bytes in process memory (at most 8 MiB and
64 entries, with size/count eviction and process-exit clearing). This is
not a durable output store, a request-only cache, or agent-private storage.

To confirm unchanged content, the caller may send
`knownSelectedSha256` for a previously verified selection. Only a matching
selection causes content omission. Mismatches return real content.
`dedupeBatchContent: true` omits byte-identical later selections **only when
an earlier selection in the same page included those bytes**. The metadata
retains path/range/hash and marks omission as `batch_duplicate`.

## Paginated requests
For batches that would exceed the selected byte or token-estimate budget,
set `paginateRequests: true`. The first response returns complete selected
slices plus `nextRequestOffset`, `batchFingerprint` and
`paginationComplete`. If a cursor is returned, resend the **unchanged
ordered request array**, the same exact commit and encoding, with
`requestOffset=nextRequestOffset` and
`expectedBatchFingerprint=batchFingerprint`. Every page independently
checks source authorization and current HEAD.

The fingerprint is a **stateless parameter checksum**, not a secret or
anti-replay token. It binds commit, ordered requests, encoding, response mode,
dedupe setting, pagination choice and both byte/token budgets, and is portable
between equivalent Git clones. An offset is deliberately not bound: authorized
clients may intentionally reread or skip ahead to another request index. A
positive requestOffset requires the matching checksum; changed settings fail.
A single slice larger than the chosen budget still errors and must be
requested in smaller ranges; the server never silently truncates source.
Legacy calls without pagination still return the original budget errors.

## Context intelligence and other outputs
Use `query_context_index` for unknown source discovery, and follow it with
exact source verification. Graph and Context Mode excerpts are **not**
execution evidence. `read_process_output` already has stable process
session offsets (`nextOffset` and `nextCharacterOffset`), and `read_file`
supports line/page ranges. Preserve raw logs externally before compaction.
The generic 32 KiB response-budget fallback remains lossy for some other
tools; it does **not** promise a durable raw store or authenticated
cross-agent retrieval. Never retry an unknown successful mutation simply to
recover a compact response.

## Acceptance and limits
Measure response UTF-8 bytes and source accuracy on the wire; estimated
tokens are bytes divided by four, not measured provider tokenizer usage.
Model context remaining is unknown. Shared code indexes are not agent-private
storage. Changes use only the existing local MCP code and installed SDK;
Context7 is not applicable to this local-only response contract.
