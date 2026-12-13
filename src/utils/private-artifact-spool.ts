/**
 * Private, process-scoped artifact directory with bounded crash recovery.
 *
 * Windows chmod is NOT an ACL control. The parent DACL is explicitly rebuilt
 * to the service owner, SYSTEM and Administrators before any bytes are staged.
 * All subprocess calls use argv arrays and fixed executables, never a shell.
 */
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFile = promisify(execFileCallback);
// Rotate away from v2 ACLs created by the non-atomic legacy initializer.
// Old v2 roots remain preserved for owner-only audit, never auto-deleted.
const ROOT_NAME = 'deskcommand-private-binary-spool-v3';
const INSTANCE_RE = /^instance-([1-9][0-9]*)-[a-f0-9]{24}$/;
const HEARTBEAT = '.instance-heartbeat';
const HEARTBEAT_INTERVAL_MS = 60_000;
const SWEEP_INTERVAL_MS = 10 * 60_000;
// Much longer than the 15-minute transfer TTL. Do not reap a live session
// merely because its last transfer has expired.
export const ORPHAN_GRACE_MS = 2 * 60 * 60_000;
// Windows TEMP grants unrelated sandbox principals Modify on this host.
// Refuse to stage there: the owner-protected LocalAppData/SanityCloud parent
// is verified by the native helper before any child is created or accepted.
const winOwnerParent = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'SanityCloud') : '';
const root = process.platform === 'win32'
  ? path.join(winOwnerParent || path.join(tmpdir(), 'invalid-untrusted-parent'), ROOT_NAME)
  : path.join(tmpdir(), ROOT_NAME);
const instance = path.join(root, `instance-${process.pid}-${randomBytes(12).toString('hex')}`);
let initialized: Promise<void> | undefined;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let sweepTimer: ReturnType<typeof setInterval> | undefined;

async function run(exe: string, args: string[]): Promise<string> {
  const { stdout } = await execFile(exe, args, {
    windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024,
  });
  return stdout;
}

async function requireRealDirectory(target: string): Promise<void> {
  const info = await lstat(target);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe binary spool directory');
}

async function ensureProtectedDirectory(target: string): Promise<void> {
  if (process.platform === 'win32') {
    // Win32 CreateDirectoryW receives the COMPLETE security descriptor in one
    // atomic operation. Any pre-existing root is verified, never re-ACL'ed.
    const helper = fileURLToPath(new URL('../PrivateArtifactSpoolSecurity.ps1', import.meta.url));
    const output = await run('C:\\Program Files\\PowerShell\\7\\pwsh.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-File', helper, '-Target', target,
    ]);
    if (output.trim() !== 'PRIVATE_SPOOL_ACL_PASS') {
      throw new Error('Private spool SID-bound DACL attestation failed');
    }
    await requireRealDirectory(target);
  } else {
    await mkdir(target, { mode: 0o700, recursive: true });
    await requireRealDirectory(target);
    await chmod(target, 0o700);
    const current = await stat(target);
    if ((current.mode & 0o077) !== 0) throw new Error('Private spool permissions not enforced');
  }
}

function possiblyLiveProcess(pid: number): boolean {
  // Unknown process state is NOT proof of death. ESRCH alone establishes
  // absence; EPERM, EACCES and native inspection errors all preserve bytes.
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function sameObject(a: {dev: number; ino: number}, b: {dev: number; ino: number}): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Reap stale owned-format directories only after a unique atomic claim. */
export async function reapAbandonedBinarySpools(now = Date.now()): Promise<number> {
  await requireRealDirectory(root);
  let removed = 0;
  for (const child of await readdir(root, { withFileTypes: true })) {
    const match = INSTANCE_RE.exec(child.name);
    if (!match || !child.isDirectory()) continue;
    const candidate = path.join(root, child.name);
    if (candidate === instance) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || possiblyLiveProcess(pid)) continue;
    const heartbeat = path.join(candidate, HEARTBEAT);
    const claimed = path.join(root, `.reaper-claim-${process.pid}-${randomBytes(16).toString('hex')}`);
    let moved = false;
    try {
      const before = await lstat(candidate);
      const stamp = await lstat(heartbeat);
      if (!before.isDirectory() || before.isSymbolicLink()
        || !stamp.isFile() || stamp.isSymbolicLink()
        || stamp.mtimeMs > now - ORPHAN_GRACE_MS) continue;
      // Same-directory rename is the single-winner claim for racing reapers.
      // Never recursively delete the publicly discoverable candidate pathname.
      await rename(candidate, claimed);
      moved = true;
      const after = await lstat(claimed);
      const newStamp = await lstat(path.join(claimed, HEARTBEAT));
      if (!after.isDirectory() || after.isSymbolicLink()
        || !sameObject(before, after) || !newStamp.isFile() || newStamp.isSymbolicLink()
        || !sameObject(stamp, newStamp) || newStamp.mtimeMs !== stamp.mtimeMs
        || newStamp.mtimeMs > Date.now() - ORPHAN_GRACE_MS
        || possiblyLiveProcess(pid)) continue;
      await rm(claimed, { recursive: true, force: true, maxRetries: 1 });
      moved = false;
      removed++;
    } catch {
      // Uncertain rename, heartbeat identity, file locks or permissions never
      // authorizes a second deletion. Restoration allows a later bounded sweep.
    } finally {
      if (moved) {
        try { await rename(claimed, candidate); } catch {
          // A failed restore leaves one private unpredictable quarantine,
          // not a deletion against an unproven name or competing process.
        }
      }
    }
  }
  return removed;
}

/** Initialization is shared by concurrent calls and fails closed if ACLs fail. */
export async function privateArtifactSpoolRoot(): Promise<string> {
  if (!initialized) {
    initialized = (async () => {
      await ensureProtectedDirectory(root);
      await ensureProtectedDirectory(instance);
      const hb = path.join(instance, HEARTBEAT);
      try {
        await writeFile(hb, '', { flag: 'wx', mode: 0o600 });
      } catch (error) {
        // A transient sweep failure may occur after the marker was created.
        // Allow a secure, regular existing marker on retry, not a symlink.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = await lstat(hb);
        if (!existing.isFile() || existing.isSymbolicLink()) {
          throw new Error('Unsafe existing binary spool heartbeat');
        }
      }
      const now = new Date();
      await utimes(hb, now, now);
      await reapAbandonedBinarySpools();
      heartbeatTimer = setInterval(() => {
        const now = new Date();
        void utimes(hb, now, now).catch(() => {});
      }, HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref();
      sweepTimer = setInterval(() => {
        void reapAbandonedBinarySpools().catch(() => {});
      }, SWEEP_INTERVAL_MS);
      sweepTimer.unref();
    })().catch((error: unknown) => { initialized = undefined; throw error; });
  }
  await initialized;
  return instance;
}

// Even if no client stages another artifact after a process restart, the
// service eventually establishes the locked root and scans stale owned-format
// directories. This unref'd timer never keeps a short-lived MCP child alive.
const bootstrapReaper = setTimeout(() => {
  void privateArtifactSpoolRoot().catch(() => { /* staging later retries */ });
}, HEARTBEAT_INTERVAL_MS);
bootstrapReaper.unref();
