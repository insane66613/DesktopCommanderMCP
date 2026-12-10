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
   Source selections must be individual exact committed regular-file paths.
   Directory requests, glob patterns, Git pathspecs and recursive expansion
   are unsupported and rejected. Each selected path, including nested components,
   is checked against secret-file restrictions; no hidden descendants are implicitly included.
3. The `create_repo_snapshot` response contains a native MCP
   `resource_link` (URI beginning `mcp-file://files/`) and SHA-256 metadata.
   The ZIP bytes are retained in memory, not inserted as Base64 in
   `tools/call`. The MCP host uses `resources/read` to obtain the binary
   resource, then (if the host supports it) imports the ZIP into the
   initiating chat's coding sandbox.
4. **Independently verify host materialization.** Inspect the actual file
   in the same conversation's sandbox. Compare exact SHA-256, manifest,
   each file's byte count and SHA-256, and extract only approved paths.
   A returned resource link alone is not a successful transfer.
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

## Native resource implementation and outstanding host acceptance

**The inbound Base64 model-context export is replaced at the repository ZIP
tool boundary.** `create_repo_snapshot` now issues an unpredictable opaque
MCP `resource_link`. Its bytes are sealed in a short-lived, memory-bounded
resource registry and served only through authenticated MCP `resources/read`.
The host receives a binary resource using MCP's wire-level `blob` encoding,
which is Base64 in the MCP protocol, **not Base64 in model-visible tool text**.
The link expires after 2 minutes or two reads; no unbounded public URL exists. Resource retention is limited to three tickets and 24 MiB total (16 MiB per ZIP), with a 48 MiB generated-blob budget per 30-second interval. The latter bounds Base64 wire emission rather than a process-wide peak heap measurement.

Both native stdio and isolated Streamable HTTP (JSON mode) MCP acceptance
tests verified initialize/list/call, the resource_link and a SHA-matched
resources/read response. Neither test imports a file into ChatGPT itself.

**Bearer capability boundary:** The 3020 MCP proxy shares one DeskCommand
backend among HTTP client sessions. A different client with a copied
`resource_link` URI can read the ZIP until the short resource lifetime or
read cap expires. The URI is random (256-bit), never listed by `resources/list`
and is redacted from persisted tool history, but it is **not bound to the
ChatGPT user, provider, or HTTP session**. Strict session binding requires an
independent reviewed change to the MCP proxy/transport so a trustworthy
caller identity reaches `resources/read`. This implementation does not
claim that property. Both the native sender and sandbox must still verify
SHA-256 and authorized archive membership.

ChatGPT-host-managed import into the initiating chat's Python sandbox is
environment-dependent. Until a live deployed canary obtains the exact ZIP
there and independently checks SHA-256, the outcome remains HOST MATERIALIZATION
UNVERIFIED. There is no fallback that silently copies bytes through the model,
no automatic source patch application, and no AiGentAI browser transfer.

## Safety and release scope

The connector respects its existing path and sensitive-project-file policies;
filename filters cannot detect credentials embedded in otherwise innocuous
source files. The native resource contains a read-only copy of the verified
ZIP in bounded process memory, not an arbitrary local file path; it is an
opaque bearer capability valid for a short period. ZIP output is created
using exclusive-create semantics and does
not include unstaged or uncommitted changes. This source change is independent
of AiGentAI gateway deployments or any Portal restart. A source build,
native tool-list discovery, functional transfer acceptance, and service-only
rollback are distinct gates.
