import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat, lstat, unlink, link } from 'node:fs/promises';
import path from 'node:path';
import PizZip from 'pizzip';
import { isSafeRepoSourcePath } from './repo-coding-transaction.js';

const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 128;
const FIXED_ZIP_DATE = new Date('1980-01-01T00:00:00Z');
const MANIFEST_NAME = 'REPO_SNAPSHOT_MANIFEST.json';

export interface RepoSnapshotInput {
  repoPath: string;
  outputPath: string;
  paths: string[];
  expectedCommit?: string;
  idempotencyKey?: string;
}

export interface RepoSnapshotResult {
  filePath: string;
  sha256: string;
  byteCount: number;
  sourceCommit: string;
  fileCount: number;
  manifestName: string;
  publicationState?: 'published' | 'recovered';
  requestFingerprint?: string;
}

function git(repo: string, args: string[], maxBuffer = 24 * 1024 * 1024): Buffer {
  return execFileSync('git', ['-C', repo, ...args], {
    windowsHide: true, encoding: 'buffer', maxBuffer, timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as Buffer;
}

function validGitPath(value: string): boolean {
  // Producer, patch staging and the Python ZIP consumer must accept the same
  // portable filename language. This also rules out Windows device aliases,
  // decomposed Unicode and DEL, which the older producer allowed.
  return isSafeRepoSourcePath(value)
    && value.toLowerCase() !== MANIFEST_NAME.toLowerCase();
}

function sensitiveName(value: string): boolean {
  return value.split('/').some(segment => {
    const name = segment.toLowerCase();
    return name === '.env' || name.startsWith('.env.')
      || name === 'id_rsa' || name === 'id_ed25519'
      || name === 'credentials.json' || name === 'secrets.json'
      || /\.(pem|p12|pfx|key|kdbx)$/.test(name);
  });
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..' + path.sep)
    && relative !== '..' && !path.isAbsolute(relative));
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

// A collision does not prove that the existing destination contains our archive.
// Return the identity of the newly generated, authorized candidate only. The
// caller can use stage_binary_artifact with these values to reconcile the
// existing bytes, without overwriting the destination or replaying creation.
function occupiedDestination(commit: string, digest: string, byteCount: number): Error {
  return Object.assign(new Error(
    `EEXIST: snapshot destination occupied; no overwrite. ` +
    `Expected candidate sourceCommit=${commit}, sha256=${digest}, byteCount=${byteCount}. ` +
    'Existing bytes are UNVERIFIED. Reconcile with stage_binary_artifact using the exact ' +
    'output path, expectedSha256 and expectedByteCount; do not replay snapshot creation.'
  ), { code: 'EEXIST' });
}

// The immutable archive is the durable destination-scoped receipt. Never trust a
// mutable sidecar or expose bytes from an occupied file. Read at most the exact
// authorized candidate length, then compare against freshly generated Git bytes.
async function matchesPublishedArchive(target: string, archive: Buffer): Promise<boolean> {
  const sameFile = (a: Awaited<ReturnType<typeof lstat>>, b: Awaited<ReturnType<typeof lstat>>) =>
    a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
  try {
    const before = await lstat(target);
    if (!before.isFile() || before.isSymbolicLink() || before.size !== archive.length) return false;
    // lstat detects stable reparse links, realpath detects a retargeted path.
    // Compare both before and after the opened handle's exact bytes.
    const initialResolved = await realpath(target);
    if (process.platform === 'win32' ? initialResolved.toLowerCase() !== target.toLowerCase()
      : initialResolved !== target) return false;
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || !sameFile(before, opened)) return false;
      const bytes = Buffer.alloc(archive.length);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return false;
        offset += bytesRead;
      }
      if (!bytes.equals(archive) || !sameFile(opened, await handle.stat())) return false;
      const finalPath = await lstat(target);
      if (!finalPath.isFile() || finalPath.isSymbolicLink() || !sameFile(opened, finalPath)) return false;
      const finalResolved = await realpath(target);
      return process.platform === 'win32' ? finalResolved.toLowerCase() === target.toLowerCase()
        : finalResolved === target;
    } finally { await handle.close(); }
  } catch { return false; }
}

export async function createRepoSnapshot(input: RepoSnapshotInput,
  reserve?: (archive: Buffer, digest: string) => () => void): Promise<RepoSnapshotResult> {
  if (!path.isAbsolute(input.repoPath) || !path.isAbsolute(input.outputPath)) {
    throw new Error('Repository and output paths must both be absolute');
  }
  if (!Array.isArray(input.paths) || input.paths.length < 1 || input.paths.length > MAX_FILES) {
    throw new Error('Explicit list of 1-128 committed source paths is required');
  }
  if (input.paths.some(value => typeof value !== 'string' || !validGitPath(value) || sensitiveName(value))) {
    throw new Error('Unsafe or sensitive source path rejected');
  }
  if (input.idempotencyKey !== undefined &&
    (!/^[a-f0-9]{64}$/.test(input.idempotencyKey) || !input.expectedCommit)) {
    throw new Error('Idempotent snapshots require a 64-character lowercase hex key and an exact expectedCommit');
  }
  const root = await realpath(input.repoPath);
  if (!(await stat(root)).isDirectory()) throw new Error('Repository root is not a directory');
  const actualRoot = git(root, ['rev-parse', '--show-toplevel']).toString('utf8').trim();
  if (path.resolve(root).toLowerCase() !== path.resolve(actualRoot).toLowerCase()) {
    throw new Error('repoPath must refer to the exact Git worktree root');
  }
  const target = path.resolve(input.outputPath);
  // Never publish or recover through a directory junction or symlink. This
  // reduces path-retargeting uncertainty on Windows, where O_NOFOLLOW is absent.
  const realParent = await realpath(path.dirname(target));
  const canonicalOutput = path.join(realParent, path.basename(target));
  if (process.platform === 'win32' ? canonicalOutput.toLowerCase() !== target.toLowerCase()
    : canonicalOutput !== target) {
    throw new Error('Snapshot output parent redirect rejected');
  }
  if (isWithin(root.toLowerCase(), target.toLowerCase())) {
    throw new Error('Snapshot output cannot be written inside the source repository');
  }
  const commit = git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).toString('utf8').trim();
  if (input.expectedCommit && input.expectedCommit.toLowerCase() !== commit.toLowerCase()) {
    throw new Error('Source commit mismatch');
  }
  if (git(root, ['status', '--porcelain=v1', '--untracked-files=normal']).length) {
    throw new Error('Source worktree is not clean; snapshot refused');
  }
  const records = git(root, ['ls-tree', '-r', '-z', '--full-tree', commit])
    .toString('utf8').split('\0').filter(Boolean);
  const tracked = new Map<string, { mode: string; objectId: string }>();
  for (const entry of records) {
    const tab = entry.indexOf('\t');
    if (tab === -1) continue;
    const meta = entry.slice(0, tab).split(' ');
    tracked.set(entry.slice(tab + 1), { mode: meta[0], objectId: meta[2] });
  }

  const names = [...input.paths].sort((a, b) => a.localeCompare(b, 'en'));
  const caseInsensitive = new Set(names.map(n => n.toLowerCase()));
  if (caseInsensitive.size !== names.length) throw new Error('Case-folded duplicate paths rejected');
  if (names.some(name => names.some(other => name !== other
    && other.toLowerCase().startsWith(name.toLowerCase() + '/')))) {
    throw new Error('File/directory-prefix source path conflict rejected');
  }

  // Scope is explicitly the destination, not a global job ledger. Bind the key
  // to canonical paths, commit and ordered file set without publishing the key.
  const requestFingerprint = input.idempotencyKey === undefined ? undefined : sha256(Buffer.from(JSON.stringify([
    'deskcommand.snapshot-request.v1', input.idempotencyKey, root,
    path.join(await realpath(path.dirname(target)), path.basename(target)), commit, names,
  ])));
  const zip = new PizZip();
  const files: Array<{ path: string; sha256: string; byteCount: number }> = [];
  let total = 0;
  for (const name of names) {
    const item = tracked.get(name);
    if (!item) throw new Error('Requested source file is not committed: ' + name);
    if (item.mode !== '100644' && item.mode !== '100755') {
      throw new Error('Git symlinks/submodules/nonregular objects are not transferable: ' + name);
    }
    const content = git(root, ['cat-file', 'blob', item.objectId], MAX_SOURCE_BYTES + 1024);
    total += content.length;
    if (total > MAX_SOURCE_BYTES) throw new Error('Total uncompressed source exceeds 20 MiB');
    files.push({ path: name, sha256: sha256(content), byteCount: content.length });
    zip.file(name, content, { binary: true, createFolders: false, date: FIXED_ZIP_DATE });
  }

  const manifest = {
    format: 'deskcommand.git-object-zip.v1', sourceCommit: commit,
    sourceKind: 'committed-git-objects', files,
    ...(requestFingerprint ? { requestFingerprint } : {}),
  };
  zip.file(MANIFEST_NAME, JSON.stringify(manifest, null, 2) + '\n',
    { date: FIXED_ZIP_DATE, createFolders: false });
  const archive = zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  if (archive.length > MAX_ARCHIVE_BYTES) {
    throw new Error('Native ZIP archive exceeds the 16 MiB transfer limit');
  }
  // Validate the destination using Desktop Commander's existing boundary checks
  // in the tool handler, then atomically refuse any overwrite here.
  if (git(root, ['rev-parse', 'HEAD']).toString('utf8').trim() !== commit) {
    throw new Error('Source HEAD changed while snapshot was generated');
  }
  const digest = sha256(archive);
  const result = (recovered: boolean): RepoSnapshotResult => ({
    filePath: target, sha256: digest, byteCount: archive.length,
    sourceCommit: commit, fileCount: files.length, manifestName: MANIFEST_NAME,
    ...(requestFingerprint ? { requestFingerprint,
      publicationState: recovered ? 'recovered' as const : 'published' as const } : {}),
  });
  // Ordinary collisions remain no-read/no-overwrite errors. An explicit keyed
  // recovery compares bounded bytes before reserving a fresh ticket. The
  // atomic link remains the publication authority.
  try {
    await lstat(target);
    if (requestFingerprint && await matchesPublishedArchive(target, archive)) {
      // Reserve only freshly authorized, regenerated bytes; never return bytes
      // read from an existing path. The normal resource budgets still apply.
      if (git(root, ['rev-parse', 'HEAD']).toString('utf8').trim() !== commit) {
        throw new Error('Source HEAD changed while snapshot recovery was verified');
      }
      reserve?.(archive, digest);
      return result(true);
    }
    throw occupiedDestination(commit, digest, archive.length);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const release = reserve?.(archive, digest);
  // Publish only a complete exclusively created sibling, never overwrite.
  const temp = target + '.pending-' + randomBytes(16).toString('hex');
  let ownedTemp = false;
  try {
    const handle = await open(temp, 'wx', 0o600);
    ownedTemp = true;
    try { await handle.writeFile(archive); await handle.sync(); }
    finally { await handle.close(); }
    if (git(root, ['rev-parse', 'HEAD']).toString('utf8').trim() !== commit) {
      throw new Error('Source HEAD changed while snapshot was generated');
    }
    try {
      await link(temp, target);
    } catch (error) {
      // Concurrent publishers can pass the precheck. The atomic link remains
      // authoritative. Preserve the winner; keep this reservation only if
      // explicit recovery verifies the exact already-published bytes.
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        if (requestFingerprint && await matchesPublishedArchive(target, archive)) {
          if (git(root, ['rev-parse', 'HEAD']).toString('utf8').trim() !== commit) {
            throw new Error('Source HEAD changed while snapshot recovery was verified');
          }
          return result(true);
        }
        throw occupiedDestination(commit, digest, archive.length);
      }
      throw error;
    }
  } catch (error) {
    release?.();
    throw error;
  } finally {
    if (ownedTemp) await unlink(temp).catch(() => {});
  }
  return result(false);
}
