# Windows DeskCommand release and binary-spool ACL hardening

**Scope:** the existing DeskCommand post-PR96 issue and SC-CODE-SANDBOX-001 v1.2. This does not relocate the deployment root, install a Portal component, bypass managed trust, or restart Portal. These are high-risk access-control changes: exact candidate and native acceptance remain required.

## Binary-transfer spool

The transfer handler now uses `deskcommand-private-binary-spool-v2` under the existing service account's temporary directory. Before writing artifact bytes it creates and verifies a process-private child, using the absolute trusted Windows System32 `icacls.exe` and `whoami.exe` executables (never PATH/CWD resolution), with explicit **current service SID, SYSTEM and Administrators FullControl** on Windows and POSIX `0700` elsewhere. There must be **no Authenticated Users, CodexSandboxUsers, or BUILTIN\\Users ACE** on that parent. Fail to stage if the permissions cannot be established or read back. A process-scoped heartbeat allows another instance of the same service user to reap only owned-format process directories stale for at least **two hours**; no legacy spool directories are automatically deleted. A bounded unref'd timer checks 15-minute in-process expiry. Closing/expiring a transfer now revokes its unread native resource tickets.

This is *not* independent provider/account authorization. Multiple providers sharing one OS account can still share that account's filesystem authority. Native `resources/read` needs a separately proven per-provider principal before claiming true provider isolation. Do not place secrets in an archive merely because its filename passes the sensitivity filter.

## Release-file integrity

Use `scripts/Protect-DesktopCommanderReleaseAcl.ps1` only through the existing authorized release owner/operator. It is **Audit by default**. Before changing production it checks a clean exact Git HEAD through the protected installed Git executable (not PATH/CWD), exact immutable release manifest hash, pinned SHA-256 values for the deployed Portal verifier/catalog reader, the active trust revision/digest, and independent compiled-file attestation. `Apply` additionally requires `-AcknowledgeOwnerApproval` and a fresh evidence path under `X:\CodeArchives`. The script captures original SDDL before changes, protects the evidence directory for the owner/SYSTEM/Administrators, and applies protected DACLs to the known installation root, specified immutable DeskCommand release root, catalog history, the sensitive per-user tool-history directory (owner/SYSTEM/Administrators only), and selected active verifier/trust files. After applying parent rules it scans every descendant under every target, rejects reparse points and unresolved identities, and fails closed if any non-owner principal retains write-capable access. The protected tool-history subtree also rejects any non-owner read access. A reproduced adversarial fixture proved that explicit child-file Modify ACEs can survive a successful parent-only ACL change; this deep scan now detects that case and triggers rollback rather than claiming protected deployment. It does not silently rewrite independently explicit child permissions.

The production release ACL retains `Authenticated Users` **ReadAndExecute only** to preserve existing read-only consumers, while the tool-history subtree is **strictly private** without this read grant, and grants full access only to the actual operator SID, SYSTEM and Administrators. It checks those ACEs and representative existing descendant files (compiled JS, dependency, release manifest, history record), independently reruns the exact deployed file verifier, and attempts restoration from in-memory SDDL if any in-scope mutation/attestation fails. This is an ACL integrity barrier, **not** a claim that a compromised owner/admin account can be resisted.

Example **read-only** command, replacing placeholders with independently verified live evidence:

```powershell
./scripts/Protect-DesktopCommanderReleaseAcl.ps1 -Mode Audit `
  -ExpectedCommit '<verified live git SHA>' -ExpectedManifestSha256 '<verified release manifest SHA256>'
```

The live `Apply` action must use the **exact immutable release directory, expected source commit, expected compiled-file count, verified manifest digest and a nonexisting evidence directory**. It is not a required prerequisite of every routine MCP change and must not be blindly executed across unrelated Portal or provider services. Keep the original SDDL receipt and its independently recorded digest; recover with a controlled owner-run rollback if the post-apply native checks fail. Windows may add the metadata-only `D:AI` auto-inherited marker during SDDL restoration; verify effective ACEs and protected/inherited flags, not only raw SDDL byte equality. A synthetic `-InjectFixtureFailureAfterFirstTarget` test demonstrates the rollback path without touching production.

## Release acceptance

1. Demonstrate a failing-before/passing-after negative ACL regression on a synthetic Windows directory and optional synthetic tool-history subtree (`-FixtureRoot ... -IncludeFixtureHistory`), preserving ordinary owner writes and read-only consumers.
2. Verify the exact deployed source/manifest and all compiled files before and after the live ACL change; log actual account identity, DACLs, trust pin and rollback receipts.
3. Run native MCP initialize, tools/list and tools/call/resources/read on **both** DeskCommand ports; confirm provider processes and original sessions remain.
4. Test private staged files and stale owned-format cleanup under a sandbox copy of the exact release. Confirm stage fails closed if ACL hardening is unavailable.
5. Audit patched dependency versions and still-open advisories. Never claim `npm audit` is empty without the actual result.
6. For any remaining provider-identity or service-token policy change, require separate owner scope, two-principal negative tests and independent risk-triggered technical review. No Portal restart.
