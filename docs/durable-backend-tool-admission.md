# Durable backend tool admission | PR91 release follow-up

## Scope

This is an opt-in, SQLite-backed admission guard at the Desktop Commander
**backend** MCP `tools/call` handler. Both direct port 3020 and the resilient
bridge port 3022 forward protected tool calls to this common backend.

It does **not** fence HTTP `initialize`, `tools/list`, resource/prompt reads,
new TCP connections, existing MCP sessions, or unrelated Desktop Commander
instances. A frozen backend deliberately returns `isError: true` with
`maintenance_not_started` telemetry before dispatching any new tool call.

## Deployment requirements

The backend runs in enforced mode when its working directory matches a
Windows `X:\MCP\releases\desktopcommander-*` directory. Its admission
database must already exist at
`X:/MCP/state/desktop-commander-backend-admission.sqlite` and match the
v1 schema and instance scope. A missing, invalid, or replaced DB fails closed.

For isolated testing outside a managed release, explicitly configure
`DESKTOP_COMMANDER_ADMISSION_DB`. When launched through `mcp-proxy`, pass
this variable through the proxy's `-e KEY VALUE` argument. Merely setting an
environment variable on the outer proxy is not sufficient for its stdio child.

Only the independently owned release supervisor should create, freeze,
verify, or thaw the database. Enforce filesystem ACL and integrity controls
on the DB, parent directory, WAL and SHM; do not place them under a
client-writable shared directory. Never silently recreate a missing DB.

## Owner-only offline controller

Run from the exact tested repo/release, using the verified Node 24 runtime:

```powershell
node scripts/maintenance-backend-admission.mjs create <absolute-db>
node scripts/maintenance-backend-admission.mjs freeze <absolute-db>
node scripts/maintenance-backend-admission.mjs proof <absolute-db>
node scripts/maintenance-backend-admission.mjs verify <absolute-db> <proof.json>
node scripts/maintenance-backend-admission.mjs thaw <absolute-db> <proof.json>
```

The controller refuses to overwrite existing DBs. A freeze atomically closes
tool admission across backend processes sharing the same database. A proof
requires no admitted or uncertain operation leases. Thaw requires an exact
still-current proof. There is intentionally no blind uncertain-lease erase.

## Acceptance and limitations

Focused offline tests include cross-process freeze during an active operation,
blocked new admissions, fail-closed path/config changes, uncertain outcomes,
stale-proof rejection and subsequent thaw. Native integration tests must
exercise direct and bridged proxy ports independently, including open/frozen/
thawed calls, with exact source- and process-bound receipts.

**Bootstrap limitation:** the currently deployed pre-gate backend cannot be
retrofitted by a database freeze. The first promotion requires an independently
verified supervisor-owned admission/drain boundary before stopping old
processes. Three quiet monitoring snapshots are not that boundary.

Do not call this a production-safe release merely because it passes isolated
tests. Formal exact-head source and full release-script Copilot PASS, native
3020/3022 acceptance, protected rollback and trust-catalog approval remain
mandatory. No Portal restart is required for the tool-only source release.
