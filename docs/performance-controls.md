# DeskCommand performance controls (candidate)

Scope: DesktopCommanderMCP feature/dc-performance-20261210 based on deployed PR91 source 9f929f3f. No change to command authorization, shell semantics, Windows administrator identity, or provider sessions. PR92 remains excluded.

## Configuration

All fields are optional and backward compatible with existing installations. They are persisted through the existing validated set_config_value path and presented in the existing configuration editor.

| Field | Default | Valid range / meaning |
|---|---:|---|
| commandRegulatorMode | enforce | enforce, monitor, disabled |
| commandDeduplicationMs | 3000 | 0-60000 |
| commandLaunchWindowMs | 30000 | 1-300000 |
| commandLaunchWindowLimit | 12 | 1-10000 |
| requestStormGuardMode | enforce | enforce, monitor, disabled |
| requestStormBurstLimit | 4 | 1-10000 |
| requestStormWindowMs | 1250 | 1-60000 |
| requestStormQuietPeriodMs | 1500 | 0-60000 |
| performanceMetricsEnabled | true | boolean |

Enforce retains the original rate-limit and identical-command suppression behavior. Monitor keeps a counterfactual quota history, records would-be suppressions, and admits the request. Disabled bypasses that performance gate. These modes **do not** bypass command authorization or the existing UI-only origin filter. Changing thresholds resets that regulator's window state. A rejected admission returns retryAfterMs; it does not sleep for that duration. Exact caller retry latency remains unavailable without correlated caller-side events.

## Process performance

read_process_output now wakes on a process-output or lifecycle event, with a bounded timeout and post-registration state recheck, rather than exponential poll timers. In-flight output reads retain existing keyed coalescing and pagination/cursor semantics.

start_process records bounded admission and execution durations, plus time to first output when available. read_process_output records output-wait duration. These are local process measurements. It is **not correct** to label execution duration as pure spawn time or infer network transport timing from it.

Existing managed interactive terminal sessions support multiple follow-up interact_with_process calls. Reuse these explicit sessions where the caller needs persistent shell/REPL state; do not silently route unrelated commands into a shared shell.

## Native Git and context

inspect_repo_identity obtains full HEAD, branch, clean state and worktree directories from two Git invocations instead of six, using rev-parse plus porcelain v2. inspect_source_batch preserves its 1-20 requested-slice interface and bounded Git cat-file --batch, while caching immutable committed Git blobs within the process (8 MiB blob-buffer-byte LRU cap and 64 entries, rooted by Git common directory and object ID; the cap is not a total V8 heap memory claim). All calls still validate the Git worktree, source commit and allowed paths. Known selected SHA-256 content can be omitted to avoid repeating unchanged text.

## Dashboard and measurement

get_usage_stats returns localPerformance in structuredContent. The get_config editor's performance section exposes command admission counts, UI replay suppression, execution/output-wait P95 and immutable cache size. The dashboard shows only process-local counters and never implies that serialization, transport, queueing or caller retry time was measured.

Benchmark paired A/B orderings to reduce warm-cache bias. The generic isolated coding-reliability benchmark exercises several unrelated operations, so differences alone do not establish causal savings. Run native targeted tests, full suite, formal exact-head Copilot review, and protected immutable service-only release before considering deployment complete.
