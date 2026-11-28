# Windows single-executable Desktop Commander (Node SEA)

This packages the maintained MCP stdio server in a Windows `.exe`. It
selectively replaces the historical `feat/nodejs-sea` prototype rather than
running the old runtime `npm install` / `sea-prep` steps.

## Build

1. Use Windows, Node.js 24, and `npm ci` in an isolated source worktree.
2. Install ripgrep locally, or provide the binary with `--ripgrep`.
3. Run `npm run build:sea` (or `node scripts/build-sea.mjs --ripgrep C:\\path\\rg.exe`).
4. Read `dist/sea/build-receipt.json`. It pins the source, Node version,
   executable hash, embedded ripgrep hash, and blob/bundle hashes.
5. Run `node scripts/sea-full-native-test.mjs dist/sea/desktop-commander.exe`.

The executable embeds npm JavaScript dependencies, a Windows ripgrep binary,
and the onboarding prompt catalog. When running as SEA, ripgrep is extracted
into a fresh process-private, content-hash-named temporary directory and added
only to that process's PATH. It is cleaned up on exit when possible.
No separate Node installation or npm dependency tree is required for
the tested MCP initialize/discover, environment, file read/write, directory,
filename search/continuation, prompts, and command-process operations.

## Scope and limitations

- Windows x64 only for this initial selective feature port.
- The build requires `postject` as a pinned development dependency.
- `build:sea` builds only the MCP executable; use `build:sea-setup` separately for the maintained setup companion.
- PDF rendering may still require an installed browser; validate that tool
  separately before claiming a self-contained PDF workflow.
- The generated binary is a **candidate**. The receipt deliberately records
  `testStatus: NOT_YET_ACCEPTED`; promotion requires separate release gates.
- The existing managed production MCP services remain independent. Building
  this executable must not stop, replace, or restart ports 3020/3022.

## Optional standalone setup executable

The historical `feat/nodejs-sea` branch included a distinct installer concept.
The maintained implementation provides a separate `setup.exe` that configures
Claude Desktop to launch its companion `desktop-commander.exe` directly.
It does not install Node.js or npm and does not restart Claude Desktop.

On Windows with Node.js 24 and the pinned `postject` dev dependency:

```powershell
npm run build:sea
npm run build:sea-setup
npm run test:sea-setup
```

Copy `desktop-commander.exe` and `setup.exe` from `dist/sea` into the same
standalone directory. Inspect the change before applying it:

```powershell
.\setup.exe --install --dry-run --json
.\setup.exe --install
.\setup.exe --remove
```

The installer targets `%APPDATA%\Claude\claude_desktop_config.json`, preserving
unrelated settings and MCP servers. `--config PATH` and `--binary EXE` explicitly
select alternatives for testing or nonstandard installations.
`--install` refuses to replace a different existing same-name entry unless
`--replace-existing` is passed. `--remove` changes only the exact matching
companion entry, even after its executable is deleted; it refuses to delete an
entry pointing elsewhere. Invalid JSON and symlinked configuration files are
rejected without overwriting them; use `--config` with the real target path.
Every existing-file change stores a unique `.deskcommand-backup-*.json` copy
beside the original. The installer checks file identity and original bytes
immediately before replacement, refusing a detected concurrent edit.
A unique `*.deskcommand-setup.lock` file serializes DeskCommand setup writes;
a second installer refuses to proceed while that lock exists. A stale lock
following an abnormal termination requires verifying no setup process remains
before manually removing it. Noncooperating editors do not honor this lock.
This is not an OS-level compare-and-swap lock; close Claude Desktop and other
configuration editors before applying a change.
No write happens without an explicit `--install` or `--remove` action.
The tested installer updates configuration only. Claude Desktop must reload
the configuration according to its normal client behavior.

Acceptance uses isolated temporary config paths; it does not touch the user's
actual Claude Desktop configuration. The build receipt records source identity,
Node runtime and resulting executable SHA-256. A source prototype is not a
release acceptance substitute: run the same tests with
`DESKCOMMAND_SEA_SETUP_EXE` pointing to `dist/sea/setup.exe` and then from
an isolated directory containing no node_modules.
