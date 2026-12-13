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
import { chmod, lstat, mkdir, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const execFile = promisify(execFileCallback);
const ROOT_NAME = 'deskcommand-private-binary-spool-v2';
const INSTANCE_RE = /^instance-[1-9][0-9]*-[a-f0-9]{24}$/;
const HEARTBEAT = '.instance-heartbeat';
const HEARTBEAT_INTERVAL_MS = 60_000;
const SWEEP_INTERVAL_MS = 10 * 60_000;
// Much longer than the 15-minute transfer TTL. Do not reap a live session
// merely because its last transfer has expired.
export const ORPHAN_GRACE_MS = 2 * 60 * 60_000;
const root = path.join(tmpdir(), ROOT_NAME);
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

function systemTool(name: 'whoami.exe' | 'icacls.exe'): string {
  // Never resolve a privileged executable through an untrusted current
  // directory or PATH. A writable repository CWD could shadow bare .exe names.
  const root = process.env.SystemRoot ?? process.env.WINDIR;
  if (!root || !path.win32.isAbsolute(root)) {
    throw new Error('Unverified Windows system executable location');
  }
  return path.win32.join(root, 'System32', name);
}

async function lockDownOnWindows(target: string): Promise<void> {
  const who = await run(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const sid = who.match(/S-1-5-(?:\d+-)+\d+/)?.[0];
  if (!sid) throw new Error('Unable to identify Windows spool owner SID');
  // Remove inherited ACEs *before* granting explicit rights. Never reset
  // an existing private parent back to the permissive Temp DACL.
  await run(systemTool('icacls.exe'), [target, '/inheritance:r']);
  await run(systemTool('icacls.exe'), [target, '/grant:r', `*${sid}:(OI)(CI)(F)`,
    '*S-1-5-18:(OI)(CI)(F)', '*S-1-5-32-544:(OI)(CI)(F)']);
  // Explicitly check the effective ACL. A successful icacls exit status
  // without a post-write readback does not prove that it was hardened.
  const acl = await run(systemTool('icacls.exe'), [target]);
  if (/Authenticated Users|CodexSandboxUsers|\\Everyone|BUILTIN\\Users:/i.test(acl)) {
    throw new Error('Untrusted Windows principal retains binary spool access');
  }
  const entries = acl.split(/\r?\n/).filter(line => /:\([A-Z]+\)/.test(line));
  if (entries.length < 3 || entries.length > 3) {
    throw new Error('Unexpected Windows spool access-control entries');
  }
}

async function ensureProtectedDirectory(target: string): Promise<void> {
  await mkdir(target, { mode: 0o700, recursive: true });
  await requireRealDirectory(target);
  if (process.platform === 'win32') {
    await lockDownOnWindows(target);
  } else {
    await chmod(target, 0o700);
    const current = await stat(target);
    if ((current.mode & 0o077) !== 0) throw new Error('Private spool permissions not enforced');
  }
}

/** Remove only owned-format expired process directories under the locked root. */
export async function reapAbandonedBinarySpools(now = Date.now()): Promise<number> {
  await requireRealDirectory(root);
  let removed = 0;
  for (const child of await readdir(root, { withFileTypes: true })) {
    if (!INSTANCE_RE.test(child.name) || !child.isDirectory()) continue;
    const candidate = path.join(root, child.name);
    if (candidate === instance) continue;
    const heartbeat = path.join(candidate, HEARTBEAT);
    try {
      await requireRealDirectory(candidate);
      const stamp = await lstat(heartbeat);
      if (!stamp.isFile() || stamp.isSymbolicLink()) continue;
      if (stamp.mtimeMs > now - ORPHAN_GRACE_MS) continue;
      // A second lstat on the exact target prevents following a replaced
      // symlink. Every candidate lies under a root protected from other users.
      await requireRealDirectory(candidate);
      await rm(candidate, { recursive: true, force: true, maxRetries: 1 });
      removed++;
    } catch {
      // Failed cleanup never blocks staging and is retried on the next sweep.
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
