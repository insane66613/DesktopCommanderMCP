# AI-017 | Direct-current-chat repository ZIP transfer using DeskCommand

**Scope:** This workflow invokes DeskCommand tools in the initiating ChatGPT
conversation. It does not submit a new ChatGPT prompt, open a provider-owned
browser composer, create another worker, or alter the source checkout.

## Implemented transfer

1. Call `create_repo_snapshot` with the exact local Git root, a distinct
   output ZIP path outside that repository, selected **committed** relative
   source paths, and preferably an exact `expectedCommit`.
2. DeskCommand reads Git objects, not worktree files. It refuses a dirty
   checkout, unsafe/sensitive names, nonregular Git entries, mismatched HEAD,
   and an existing output archive. The ZIP embeds
   `REPO_SNAPSHOT_MANIFEST.json`, with each file's byte size and SHA-256.
3. Use `export_project_file` on the resulting ZIP with
   `encoding: "base64"`. The response provides archive bytes and full
   SHA-256, with byte-offset pagination subject to the MCP response budget.
4. In the **same conversation's** Python sandbox, reconstruct the ZIP,
   compare its SHA-256, validate the manifest, check every file SHA-256,
   and extract only allowlisted safe paths into an isolated workspace.
5. Produce a changed-file ZIP or patch in the same sandbox, and send it
   to a **new isolated local path** using `receive_file(file=<native file
   reference>, expectedSha256=<digest>)`. Confirm the returned digest.
6. Apply reviewed changes to a task-owned Git worktree only after
   reconciling the correct base HEAD, dirty paths, ownership and tests.
   Never overwrite the original checkout directly from the received ZIP.

## Verified 2026-12-09 canary

NotionAwkoy committed Git source `9a7b35d675d9bb13e6a64f2759e2e77a4c84d46c`,
files `package.json` and `src/cli.ts`, produced a 3,442-byte ZIP:
`4d3dcbbcee54f051bd9473255714a4743606bd407987508bd36c222fd63f9639`.
The initiating ChatGPT Python sandbox independently verified the original
ZIP, manifest, per-file digests and CRC. `receive_file` returned those
exact bytes to a second protected local archive path with the same SHA-256.
No AiGentAI browser submission was made.

## Remaining host capability, not yet implemented

**Inbound Base64 still passes through the model context.** ChatGPT-host-managed
MCP `resource_link` import may permit native binary materialization without
model context, but it is environment-dependent and was not verified for the
installed DeskCommand connector. This workflow does not claim that large ZIPs
will transfer natively or that the ZIP is automatically mounted from the
connector result. A later independently tested native MCP resource capability
may supersede this interim path. No automatic source patch application or
deployment follows an export; writeback remains an explicit verified action.

## Safety and release scope

The connector respects its existing path and sensitive-project-file policies;
filename filters cannot detect credentials embedded in otherwise innocuous
source files. ZIP output is created using exclusive-create semantics and does
not include unstaged or uncommitted changes. This source change is independent
of AiGentAI gateway deployments or any Portal restart. A source build,
native tool-list discovery, functional transfer acceptance, and service-only
rollback are distinct gates.
