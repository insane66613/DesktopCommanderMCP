# Fork branch reconciliation: twelve protected refs

**Date:** 2026-11-29
**Starting canonical main:** `14df8dfb1a4506095d679436a06568736071bccd` (Wave 60)
**Scope:** Exactly the 12 refs classified `PROTECTED` in the fork audit, not all upstream refs. Docker is excluded.

## Branch dispositions

| Fork branch | Exact reviewed tip | Disposition |
| --- | --- | --- |
| `main` | `14df8dfb1a4506095d679436a06568736071bccd` | Starting integration base; not a separate branch to merge |
| `codex/dc-worker-20261124-onboarding-maintenance` | `d4bc8081f5a7507a0b87754ec43dbe5be64eafca` | Already an ancestor of starting `main` |
| `manager/d03-manifest-pin-preflight-20261125` | `791077eb6b86263394c1a330d8810b8b3c3b0d95` | Already an ancestor of starting `main` |
| `wave56/excel-worker-isolation` | `5e1bc75ed3d43da50020d0d87a03e2dda6f4b0b5` | Already an ancestor of starting `main` |
| `wave57/excel-cancellation` | `093b0138dcc1fd8d616977ab934e87c6f9ea2dab` | Already an ancestor of starting `main` |
| `wave58/widget-cache-test-reconcile` | `cf6b5895e8d0725d236eef77281702e78e3a3f8f` | Already an ancestor of starting `main` |
| `wave59/stalled-folder-lookup` | `795c3a60e75754bf3aa3e1cf2ad8b4dbf2093b5a` | Already an ancestor of starting `main` |
| `wave60/presence-ack-readiness-retry` | `7108714ff39410a8c1122f3b159eb53f39ea17b8` | Already an ancestor of starting `main` |
| `codex/exclude-claude-welcome-page` | `1f48a024bf98b7de4ea36246a821a38c5eb64b17` | Selective feature adaptation plus **documented `ours` history merge** in this reconciliation branch |
| `codex/lazy-chrome-only-on-pdf-20261026` | `b65741c7f885cc58891ee03d6f57893f43097ac9` | Reviewed feature parity; legacy branch history deliberately retained, **not Git-merged** |
| `codex/remote-channel-request-amplification` | `0036fe94b3c09184b8fbf662625461684e14850b` | Reviewed feature parity; legacy branch history deliberately retained, **not Git-merged** |
| `codex/widget-request-coalescing` | `281b6a1b7c444203818279dfeb37e58d8ff6df90` | Reviewed feature parity; legacy branch history deliberately retained, **not Git-merged** |

The branch audit's `PROTECTED` classification includes active worktrees and explicitly protected historical refs. A current tree differing from a historical tip does not establish that a missing feature exists. No active worktree, protected ref, or unrelated source file is deleted or forcibly rewritten in this reconciliation.

## Claude Code welcome-page successor and history merge

The historical Claude branch contains three unique nonmerge commits (`141a177f`, `379cf07a`, `8d398e7d`) and one historical merge resolution (`1f48a024`). The maintained code already migrated legacy welcome eligibility, supported an explicit welcome-page kill switch, and supported flag-selected excluded clients. The remaining behavior difference was real: a missing or malformed `welcome_page_excluded_clients` flag no longer excluded `claude-code` by default.

The new successor patch `bc2d8dfb34a7fb45bd897eac3ab1db2a5937547f` restores default Claude Code/Cowork exclusion while preserving the newer **explicit empty exclusion list** as an opt-in to the standard A/B flow. It adds missing-flag, malformed-flag and explicit-override tests. A red baseline test showed the missing-flag case fell into the A/B control path; the repaired test passed all six scenarios.

After checking the exact branch SHA, unique commits, merge resolution and focused tests, this reconciliation branch records the historical tip as a second Git parent using `git merge -s ours --no-ff --no-commit`. **This intentionally retains the newer maintained implementation**; it does not import outdated copies of `src/server.ts`, config or onboarding code. No claim is made that an `ours` merge is a normal three-way integration of all historical file contents.

## Preserved divergent feature lanes

- **Lazy Chrome**: the maintained MCP entry point does not eagerly acquire Chrome; PDF rendering resolves acquisition on demand. Existing regression modules cover startup isolation, acquisition retry and cache behavior.
- **Remote-channel amplification**: current remote-channel code has idempotent heartbeat startup and recovery gating, with reconnect and status-write tests. The old branch has extensive additional upstream merge ancestry that has not been validated commit by commit.
- **Widget request coalescing**: current UI bridge shares only an allowlisted set of read requests and invalidates coalescing after mutations. Widget and UI-event tests pass. The historical branch also contains extensive divergent upstream history not safe to import indiscriminately.

These three forks are **not** marked Git-merged or authorized for deletion. Their *selected feature behavior* has test coverage, but this does not prove all their historical upstream commits are adopted.

## Evidence and recovery

- Exact fork heads: live `ls-remote` matched all 12 reviewed SHAs, and GitHub search returned zero open fork PRs.
- All 12 refs were archived in `X:\CodeArchives\deskcommand-fork-12-branch-reconcile-20261129\fork-12-protected-branches.bundle`. Bundle SHA-256: `BDFD993E348E115E76E6F9B027BE67FD772604ACE59D42C4E772C79E0C525E55`.
- All 12 archive refs were independently restored into `independent-restore.git`, checked against exact SHA and passed `git fsck --full --strict`.
- Ten focused feature tests passed against the Wave 60 baseline, with zero failures and skips. After the Claude default fix, the same ten-module suite passed: `X:\CodeArchives\deskcommand-fork-12-branch-reconcile-20261129\wave61-focused-regression.log`, SHA-256 `0DA480012355E61691FD17923B895A8DD91A31287B5763182B3A63398C5081DB`.
- Source-only historical comparisons and this document do not replace a full release suite or production-native MCP acceptance.

**Production separation:** The existing Wave 60 installation is trusted at `14df8dfb`; the code and history changes documented here require their own source acceptance and, if deployment is requested, a separately pinned staged release. No protected branch is deleted by this integration.
