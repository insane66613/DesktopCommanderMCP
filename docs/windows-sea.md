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
- This does not build a separate `setup.exe` from the obsolete prototype.
- PDF rendering may still require an installed browser; validate that tool
  separately before claiming a self-contained PDF workflow.
- The generated binary is a **candidate**. The receipt deliberately records
  `testStatus: NOT_YET_ACCEPTED`; promotion requires separate release gates.
- The existing managed production MCP services remain independent. Building
  this executable must not stop, replace, or restart ports 3020/3022.
