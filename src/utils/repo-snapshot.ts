import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { open, realpath, stat, unlink, link } from 'node:fs/promises';
import path from 'node:path';
import PizZip from 'pizzip';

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
}

export interface RepoSnapshotResult {
  filePath: string;
  sha256: string;
  byteCount: number;
  sourceCommit: string;
  fileCount: number;
  manifestName: string;
}

function git(repo: string, args: string[], maxBuffer = 24 * 1024 * 1024): Buffer {
  return execFileSync('git', ['-C', repo, ...args], {
    windowsHide: true, encoding: 'buffer', maxBuffer, timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as Buffer;
}

function validGitPath(value: string): boolean {
  return value.length > 0
    && !value.includes('\\')
    && !value.includes('\0')
    && !/[<>:"|?*\x00-\x1f]/.test(value)
    && !value.startsWith('/')
    && !value.endsWith('/')
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..'
      && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))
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
  const root = await realpath(input.repoPath);
  if (!(await stat(root)).isDirectory()) throw new Error('Repository root is not a directory');
  const actualRoot = git(root, ['rev-parse', '--show-toplevel']).toString('utf8').trim();
  if (path.resolve(root).toLowerCase() !== path.resolve(actualRoot).toLowerCase()) {
    throw new Error('repoPath must refer to the exact Git worktree root');
  }
  const target = path.resolve(input.outputPath);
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
    await link(temp, target);
  } catch (error) {
    release?.();
    throw error;
  } finally {
    if (ownedTemp) await unlink(temp).catch(() => {});
  }
  return {
    filePath: target, sha256: digest, byteCount: archive.length,
    sourceCommit: commit, fileCount: files.length, manifestName: MANIFEST_NAME,
  };
}
