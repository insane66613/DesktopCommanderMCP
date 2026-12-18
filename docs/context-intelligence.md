# Context Intelligence | opt-in coding discovery

DeskCommand retains execution, editing, source verification and release authority. Context Mode
and Graphify supply **locators** only; returned excerpts are not proof that code was executed,
that a tool response is complete, or that a code change was deployed.

## Native MCP use

1. Query `query_context_index` with `repository` set to `deskcommand`, `aigentai`,
   `notion2api` or `portal`, `mode` set to `graph` or `context`, a bounded `query`,
   and `maxResults` from 1 through 10.
2. The tool reads only a locally prepared canonical-main Git graph with SHA-256 verification.
   Missing, stale, ambiguous or altered graph provenance fails closed.
3. For a discovered file, call `inspect_source_batch` with the *exact* repository and
   `expectedCommit`. For original Git bytes request `sourceEncoding: 'exact_utf8'`.
   Use this result's source hash, line range and byte offsets for consequential decisions.
4. Preserve raw Git source, terminal exit codes and complete error/test evidence outside
   snippets. Never infer test success from a compact context excerpt.

## Local index preparation

Existing separate offline indexes live under
`%LOCALAPPDATA%\SanityCloud\ContextIntelligence\graph-<alias>-<main-sha12>`.
The Graphify snapshot must contain `snapshot/graphify-out/graph.json` and the
`manifest.json` must bind repository, `refs/heads/main`, full commit and graph SHA-256.
Context Mode 1.0.162 search reads pre-indexed, commit-specific project stores named
`stores/scctx-<alias>-<commit12>`. Each store has a manifest binding full canonical
repository/commit, Graphify SHA-256, Context Mode version and SHA-256 of each FTS5 DB.
The tool verifies these receipts before and after a search and refuses an outdated store.
No network model or LLM is invoked.

The enabled mode is **opt-in**, not automatic interception of every file read or tool
response. Search stores contain shared codebase context, **not authenticated agent
separation**. Do not index provider credentials, browser profiles, protected records,
unreviewed artifacts or dirty worktrees. Stale indexes are rejected rather than replayed.
Quota, automated retention and tenant-separated stores are not certified by this feature.

## AiGentAI agent behavior

A coding manager or specialist may use this DeskCommand MCP tool when available in its
current, connected tool catalog: use graph/context search for an *unknown* symbol, then
exact source verification. If the tool is unavailable, use the existing bounded source
inspection tools. Do not launch a new manager, scheduler or separate indexing authority.
No code-context result grants commit, merge, release or provider Send privileges.
