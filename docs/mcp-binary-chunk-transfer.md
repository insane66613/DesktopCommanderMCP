# Bounded MCP binary transfer: disk-backed, resumable chunks

**Adopted request:** SC-CODE-SANDBOX-001 v1.2, DeskCommand PR96. This path uses
*existing* MCP `resource_link` and `resources/read`; it **does not** install an
HTTP server, alter provider accounts, or promise that arbitrary HTTPS URLs will
materialize in a ChatGPT sandbox. Direct HTTPS remains an optional uninstalled
candidate. Legacy `create_repo_snapshot` behavior is unchanged.

## Source and safety contract

The authorized caller must provide the absolute path to a ZIP/TAR/WHEEL archive,
the full expected SHA-256 hash, and exact byte count. The path passes the same
DeskCommand path and sensitive-filename rules as existing file operations.
Archive **contents are not inspected**; the owner must avoid credentials and
private material. Staging refuses symlink sources, mismatched bytes, unexpected
modifications during copying, and quota overages. Source bytes are copied via
streaming I/O to a private process-owned directory with restrictive permissions
(on Windows, independently verify inherited filesystem ACLs before production).
Each staged chunk's SHA-256 is frozen during copying. Reads check it against
fresh disk bytes, so a changed staged file cannot silently substitute data.

The stage and chunk `transferId` is a strong 256-bit bearer capability.
**Do not disclose it** or reuse in another provider/account; the current MCP
runtime does not prove an independent per-connection principal inside resources/read.
This is a risk-triggered review and production acceptance requirement.

## Quotas, controls, and limitations

| Property | Contract |
|---|---|
| Artifact size | 512,000,000 bytes maximum (not a guaranteed ChatGPT upload ceiling) |
| Concurrent staged artifacts | 8 |
| Aggregate disk reservation | 2 GiB |
| Chunk size | 4 MiB (native MCP acceptance verified), last part may be smaller |
| Transfer expiration | 15 minutes, swept on subsequent transfer operations |
| Existing native resource memory | 24 MiB across at most 3 links |
| Existing MCP encoded-read rate | 48 MiB per 30 seconds |
| Native chunk resource link | single-use, 120-second expiry |

The transfer has a higher **aggregate** ceiling without increasing instantaneous
MCP resource memory or encoded-response budgets. This is deliberate. MCP
`resources/read` blobs remain Base64 *on the protocol wire*; only tool-call
responses and private staging avoid Base64. Clients must save each host-provided
binary resource, verify its SHA-256, concatenate by zero-based `chunkIndex`,
verify total byte count and complete SHA-256, then `close_binary_artifact`.

1. Call `stage_binary_artifact(path, expectedSha256, expectedByteCount)`.
2. Record returned `transferId`, `chunkCount`, `sha256`, `expiresAt`.
3. Call `get_binary_artifact_chunk(transferId, chunkIndex)` for one desired part;
   materialize the resource through **native** `resources/read` rather than
   displaying/copying Base64. Save the returned original bytes. Validate
   `chunkByteCount`, `chunkSha256`, and `chunkOffset`.
4. Resume after a transport failure by re-requesting the *specific* unverified
   `chunkIndex` while the stage remains valid. Previously verified parts do not
   require replay. Honor the MCP resource memory/read-rate limits.
5. After complete assembly and hash verification, close the stage. A timed-out
   or terminated client must not infer completion from a tool status code.

**Known gaps before production:** No provider/account-specific proof at the
MCP `resources/read` boundary; staged files are cleaned on explicit close or
subsequent operation after expiry, but process crashes can leave private
temporary files pending an owner-controlled cleanup. The Windows/Portal ACL
boundary and actual host end-to-end assembly must be independently tested.
Merge/deployment stays HOLD for high-risk shared transport changes without
review, exact native acceptance, rollback and affected-service classification.
No Portal restart for this tool change.

**Native transport regression:** A synthetic 8 MiB resource closed the tested Windows
MCP stdio session; 1 MiB and 4 MiB passed. Keep native resource chunks
no larger than 4 MiB unless an independently tested transport increases it.
