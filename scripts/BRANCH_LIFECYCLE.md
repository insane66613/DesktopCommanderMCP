# DeskCommand branch/worktree reconciliation

This CLI is deliberately **read-only by default** and does not change the running
DeskCommand service. It inventories remote branch tips, local worktrees, tracking
mismatches, stale worktree metadata, and unique unmerged patches. It does not
equate a branch's age or number of commits with obsolete functionality.

## One bounded audit (PowerShell 7)

Run from the DeskCommand repository, or a clean isolated worktree:

~~~powershell
node scripts/reconcile-branches.mjs --remote fork
node scripts/reconcile-branches.mjs --remote fork --hotspots
node scripts/reconcile-branches.mjs --remote fork --hotspots --json --output 'X:\CodeArchives\deskcommand-branch-audit-20261123.json'
node test/test-branch-lifecycle-reconcile.js
~~~

The report records exact remote heads plus classifications:

| Classification | Meaning | Next action |
| --- | --- | --- |
| PROTECTED | Main, upstream PR lane, release lane or checked-out worktree | Preserve |
| UNFETCHED_OR_MOVED | Local object or tracking tip does not match live remote | Fetch/inspect, never delete |
| MERGED_IN_MAIN | Remote SHA is a real ancestor of current main | Candidate for verified retirement |
| PATCH_EQUIVALENT_CANDIDATE | No unique patch/merge content, or an exact aggregate squash match | Manual equivalence review |
| UNIQUE_REVIEW | Unique unmerged patch or merge history | Inspect files and tests, keep by default |

Exact squash adoption is detected separately from per-commit cherry-pick equivalence.
For each branch with unique non-merge commits and no unique merge commits, the audit
compares the branch's aggregate raw diff from its merge-base to its tip against
single-parent commits on current main that touch the same paths. The comparison
uses exact raw path, mode and object-ID records with rename detection disabled;
a match records `squashEquivalentCommit` and
`squashCheck: "exact-match"`.
A near-match, extra change, unique merge resolution, missing merge-base, or bounded
scan limit remains UNIQUE_REVIEW. Historical exact content adoption (including a subsequently reverted squash) is still not semantic
correctness proof, and retirement remains manually gated by exact current branch/main approval in addition to
`--allow-patch-equivalent`. The audit reports affected paths and current differing paths; missing or unbounded residual evidence blocks patch retirement.

The optional `--hotspots` samples paths changed by unmerged, non-equivalent
commits, groups files touched by multiple branches, and ranks the top 50
collision surfaces. It includes protected PR branches as comparison points but
never authorizes deletion. Common paths do not prove semantic equivalence;
review exact source, tests, consumers and competing merges before merging.
An audit without `--hotspots` avoids the extra Git history scan.

Git patch equivalence is *not* semantic correctness proof. A candidate still
requires ownership, use/consumer and current pull-request review. The CLI reports
stale metadata with git worktree prune --dry-run and
git remote prune --dry-run; **it never prunes worktrees automatically**.

## One exact retirement

Do not batch deletion. For an integrated branch with no open PR and no checkout:

~~~powershell
node scripts/reconcile-branches.mjs --remote fork --apply --retire 'specific/branch' --expect-sha 'FULL_BRANCH_SHA' --expect-main 'FULL_MAIN_SHA' --approve-current-semantics --archive-dir 'X:\CodeArchives\deskcommand-retired'
~~~

The command checks the current remote SHA, clean worktree, protected names,
current GitHub fork/upstream open PRs, and ancestry. Before deleting, it creates
a complete, verified Git bundle containing both main and the retiring ref,
restores both exact named refs into a fresh bare repository, runs strict full fsck, writes a prepared JSON receipt, and verifies the bundle SHA-256. Deletion uses
an exact-SHA --force-with-lease and readback. It does not force-remove local
branches or worktrees. An existing archive path stops the operation.

To retire a patch-equivalent (but not ancestor) branch, add
--allow-patch-equivalent **only after reviewing its full file-level differences**
and absence of unique merge resolutions. All retirements also require explicit current semantic and consumer clearance bound to the exact full branch and main SHAs. Changed affected paths require review of current behavior, not merely the historical match. The flag is an operator attestation, not an automated semantic test. Local and live remote main and branch are rechecked before archive and immediately before the branch CAS. Coordinate an exclusive target-main mutation window with the integration owner: Git push lease protects the retiring ref, not a concurrent unrelated main update after the final read.

A `UNIQUE_REVIEW` branch can be retired only with `--allow-semantic-supersession --review-receipt ABSOLUTE_JSON_PATH --review-sha256 EXACT_SHA256` and all the normal exact-SHA, clean-checkout, open-PR, consumer and recovery gates. The pinned receipt must map **every** historical nonmerge commit and merge, identify successor source and independent test evidence, and explicitly mark differences as adopted, replaced or intentionally retired. This is an owner-approved evidence claim, not automatic equivalence.

For a historical merge with exactly one parent already in current main, record `mainParentIndex: 0` or `1` and retain existing parent validation. For an **internal historical merge** with neither parent in main, record `lineageMode: "BOTH_REVIEWED"` and `mainParentIndex: null`. Both exact parent SHAs must themselves occur in the fully mapped branch history, and the review still pins the ordered parents, both parent/result path digests, Git version, remerge conflict-resolution digest and any successor blob dispositions. Missing lineage evidence, an unreviewed parent, or a changed resolution fails closed. No forced cleanup of dirty, untracked or active worktree content.

The CLI fails closed if gh cannot verify open pull requests, the local branch
tracking differs from the GitHub remote, a bundle fails verification, the SHA
changes, current semantic approval is missing or stale, or the current checkout is dirty.

## Recovery and next-chat handoff

Preserved bundle heads can be inspected with git bundle list-heads FILE and
restored to a new branch with
git fetch FILE refs/remotes/fork/BRANCH:refs/heads/recovered/BRANCH.
The JSON receipt includes the exact tip, bundle SHA-256, source commit and a
restore command. Record only the delta in the canonical Notion branch crosswalk;
keep large JSON inventories and hashes in dated archives. Before any source or
production claims, check Git and the installed supervised release separately.
