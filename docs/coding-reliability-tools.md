# DeskCommand coding reliability tools

Status: candidate source only. This document does not attest a production deployment.

## Workflow

1. Call `inspect_repo_identity` on the exact authorized Git worktree root. Record its branch, full HEAD and clean state.
2. Use `create_repo_snapshot` for a committed-file ZIP. A successful tool response is not sufficient: independently verify the ZIP bytes, SHA-256 and manifest in the receiving ChatGPT sandbox.
3. Use `inspect_source_batch` to inspect only committed source at a pinned HEAD; request 1–20 explicit line slices and enforce both byte and approximate-token budgets.
4. Make a patch in an isolated development environment, inspect its paths and compute its SHA-256. Use native `receive_file` to deliver the patch back to the authorized Windows host.
5. Call `stage_repo_patch` with the source repo root, unoccupied staging directory, exact commit and branch, exact patch SHA-256 and complete allowlisted path set.
6. Review the detached worktree and its staged Git diff, run independent integration tests and obtain required approvals. **This tool does not commit, merge, push or publish.**
7. Use `summarize_test_log` for short diagnostics while retaining the original full test logs. The supplied exit code must come from an observed process, not inferred log content.
8. Use `get_coding_efficiency` to inspect rolling history counts, latency and approximate context-size proxies, never to claim verified task completion.

## Benchmark follow-up options

Use `responseMode: "compact"` when the client consumes structuredContent: it avoids repeating source text in the unstructured fallback. To omit a slice on subsequent reads, supply its previously verified `knownSelectedSha256` on that slice; a mismatch returns full content. A repeated-read flag alone never suppresses content.

For a client that needs exactly one resource read, set `resourceReadLimit: 1` on create_repo_snapshot. Default two-read behavior remains compatible with existing clients. Capacity is reserved before the ZIP is published; rejected admissions do not create a destination archive. No public abandoned-ticket cancellation tool is introduced: unread tickets expire after their existing TTL.

The coding efficiency tool separately reports measured pre-history-cap serialized response sizes for newly recorded calls and retained history sizes. Neither is actual model-token telemetry.

## Security and limits

- The stage tool rejects dirty or stale sources, mismatched branches, patch hashes, uncommitted paths, file creation/deletion/rename, mode changes (including 100644/100755), symlinks and nontextual/binary patches. It compares the staged index mode to the pinned Git source mode as defense in depth, changes only a newly created detached worktree and leaves the source checkout alone.
- A partially failed stage may leave that **new** worktree for review; no automatic destructive Git cleanup runs.
- Source-batch reads pull committed Git blobs, not uncommitted working-tree content; sensitive-file patterns and Desktop Commander's export policy are enforced. Original source files remain unchanged.
- Source-batch reads are limited to 20 slices, at most 500 lines per slice, 16 KiB selected UTF-8 text and 4,000 estimated tokens. Whole MCP response output is also checked against the 32 KiB budget.
- Token estimates use UTF-8 bytes / 4; these are **not** host tokenizer counts or the actual remaining ChatGPT context.
- Duplicate-read flags are process-local, keyed by Git identity, blob and requested line range. They do not imply identical user intent.
- A test-log summary may omit older lines when the input exceeds 2 MiB. Its count parser is heuristic, not the authority for test success.
- Source deployment requires a separate approved immutable release, independent Copilot review when governed, native initialization/list/call tests, runtime readback and rollback evidence. Portal GUI restart is not a routine tool-release step.

Run `node scripts/benchmark-coding-reliability.mjs [absolute baseline dist/index.js]` for an isolated stdio comparison of the specified build. The harness creates a disposable synthetic repository, isolates config/home, measures repeated operations, verifies archive hashes and never connects to production listeners. Compare the same transport and host; serialized bytes are a proxy, not model context telemetry.

## Acceptance

- Run `npm run build`, the focused adversarial tests (`test-repo-coding-transaction.js`, `test-coding-inspection.js`, `test-coding-efficiency.js`) and the native MCP test (`test-coding-reliability-native-mcp.js`).
- Run the existing regression suite before promotion, preserve full logs with file SHA-256 and record skipped preconditions.
- For native binary canaries, compare SHA-256 in the Windows source, ChatGPT sandbox and Windows return path. This only proves the tested paths, bytes and client.
- Do not claim production functionality based on source compilation, isolated MCP discovery, Git merge or HTTP liveness alone.
