import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const PATCH_LIMIT = 1024 * 1024;
const MAX_FILES = 64;
const GIT_TIMEOUT_MS = 30000;

export interface RepoIdentity {
  repoPath: string;
  gitDirectory: string;
  gitCommonDirectory: string;
  commit: string;
  branch: string;
  clean: boolean;
  linkedWorktree: boolean;
}

export interface StageRepoPatchInput {
  repoPath: string;
  patchPath: string;
  stagingPath: string;
  expectedCommit: string;
  expectedBranch: string;
  expectedPatchSha256: string;
  allowedPaths: string[];
  addedPaths?: string[];
}

export interface StageRepoPatchResult {
  success: true;
  source: RepoIdentity;
  stagedWorktree: string;
  stagedCommit: string;
  patchSha256: string;
  changedPaths: string[];
  addedPaths: string[];
  stagedDiffSha256: string;
  published: false;
}

function git(repo: string, args: string[], maxBuffer = 4 * 1024 * 1024): Buffer {
  return execFileSync('git', ['-C', repo, ...args], {
    windowsHide: true, encoding: 'buffer', timeout: GIT_TIMEOUT_MS,
    maxBuffer, stdio: ['ignore', 'pipe', 'pipe'],
  }) as Buffer;
}

function applyVerifiedPatch(repo: string, patch: Buffer, checkOnly: boolean): void {
  execFileSync('git', ['-C', repo, 'apply', ...(checkOnly ? ['--check'] : []), '--index', '-'], {
    input: patch, windowsHide: true, encoding: 'buffer', timeout: GIT_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function gitText(repo: string, args: string[]): string {
  return git(repo, args).toString('utf8').trim();
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function containedIn(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep)
    && !path.isAbsolute(relative));
}

function canonical(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

export function isSafeRepoSourcePath(value: string): boolean {
  if (!value || value.normalize('NFC') !== value || value.includes('\\') || value.startsWith('/') || value.endsWith('/')
    || /[<>:"|?*\x00-\x1f\x7f]/.test(value)) return false;
  return value.split('/').every(part => part !== '' && part !== '.' && part !== '..'
    && !/[. ]$/.test(part) && !/^\.git$/i.test(part)
    && !/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part)
    && !/^(?:\.env(?:\.|$)|id_rsa$|id_ed25519$|credentials\.json$|secrets\.json$)/i.test(part)
    && !/\.(?:pem|p12|pfx|key|kdbx)$/i.test(part));
}

export async function inspectRepoIdentity(repoPath: string): Promise<RepoIdentity> {
  if (!path.isAbsolute(repoPath)) throw new Error('repoPath must be absolute');
  const root = await realpath(repoPath);
  if (!(await stat(root)).isDirectory()) throw new Error('repoPath is not a directory');
  // Two native Git invocations instead of six: combine the read-only
  // worktree locators, then derive HEAD, branch and dirtiness from porcelain v2.
  const dirs = gitText(root, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir']).split(/\r?\n/);
  if (dirs.length !== 3) throw new Error('Unexpected Git worktree identity response');
  const [declaredRoot, rawGitDirectory, rawGitCommonDirectory] = dirs;
  if (canonical(path.resolve(declaredRoot)) !== canonical(root)) {
    throw new Error('repoPath must be the exact Git worktree root');
  }
  const gitDirectory = path.resolve(root, rawGitDirectory);
  const gitCommonDirectory = path.resolve(root, rawGitCommonDirectory);
  const statusLines = gitText(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=all'])
    .split(/\r?\n/).filter(Boolean);
  const oid = statusLines.find(line => line.startsWith('# branch.oid '));
  const head = statusLines.find(line => line.startsWith('# branch.head '));
  if (!oid || !head) throw new Error('Missing Git HEAD or branch identity');
  const commit = oid.slice('# branch.oid '.length);
  if (!/^[0-9a-fA-F]{40,64}$/.test(commit)) throw new Error('Invalid Git HEAD commit');
  const branchName = head.slice('# branch.head '.length);
  const branch = branchName === '(detached)' ? 'DETACHED' : branchName;
  if (!branch || branch.includes('\0')) throw new Error('Invalid Git branch identity');
  const clean = statusLines.every(line => line.startsWith('# '));
  return { repoPath: root, gitDirectory, gitCommonDirectory, commit, branch,
    clean, linkedWorktree: canonical(gitDirectory) !== canonical(gitCommonDirectory) };
}

function allowedPatchPaths(bytes: Buffer, allowedPaths: string[], addedPaths: string[]): string[] {
  if (allowedPaths.length === 0 || allowedPaths.length > MAX_FILES
    || new Set(allowedPaths.map(p => p.toLowerCase())).size !== allowedPaths.length
    || allowedPaths.some(p => !isSafeRepoSourcePath(p))) {
    throw new Error('Provide 1-64 unique, safe, explicitly allowed source paths');
  }
  if (new Set(addedPaths).size !== addedPaths.length || addedPaths.some(p => !allowedPaths.includes(p))) {
    throw new Error('addedPaths must be a unique subset of allowedPaths');
  }
  const patch = bytes.toString('utf8');
  if (Buffer.compare(Buffer.from(patch, 'utf8'), bytes) !== 0 || patch.includes('\0')) {
    throw new Error('Patch must be UTF-8 text');
  }
  if (/^(?:old mode|new mode|deleted file mode|rename (?:from|to)|copy (?:from|to)|GIT binary patch|Binary files )/m.test(patch)) {
    throw new Error('Only regular-file content modifications and explicitly allowed additions are supported; no mode changes, deletions, renames or binary data');
  }
  if (/^\+\+\+ \/dev\/null$/m.test(patch)) throw new Error('File deletions are not supported');
  const found = new Set<string>();
  const sections = patch.split(/(?=^diff --git )/m);
  if (sections.length === 0 || sections.length > MAX_FILES || !sections[0].startsWith('diff --git ')) {
    throw new Error('Patch must contain 1-64 file diff headers and no preamble');
  }
  for (const section of sections) {
    const lines = section.split(/\r?\n/);
    const m = /^diff --git a\/([^\t\r\n"]+) b\/([^\t\r\n"]+)$/.exec(lines[0]);
    if (!m || m[1] !== m[2] || !isSafeRepoSourcePath(m[1])) {
      throw new Error('Only safe, unchanged file paths are allowed in diff headers');
    }
    const name = m[1];
    if (found.has(name)) throw new Error('Duplicate patch path rejected');
    found.add(name);
    const hunk = lines.findIndex(line => line.startsWith('@@ '));
    if (hunk < 0) throw new Error('Patch must include text hunks');
    const metadata = lines.slice(1, hunk);
    const modes = metadata.filter(line => line.startsWith('new file mode'));
    const oldHeaders = metadata.filter(line => line.startsWith('--- '));
    const newHeaders = metadata.filter(line => line.startsWith('+++ '));
    const added = addedPaths.includes(name);
    if (oldHeaders.length !== 1 || newHeaders.length !== 1
        || oldHeaders[0] !== (added ? '--- /dev/null' : '--- a/' + name)
        || newHeaders[0] !== '+++ b/' + name
        || (added ? modes.length !== 1 || modes[0] !== 'new file mode 100644' : modes.length !== 0)) {
      throw new Error('Patch header or explicit addition/mode authorization mismatch: ' + name);
    }
    if (metadata.some(line => !/^(?:index [a-f0-9]+\.\.[a-f0-9]+(?: 100(?:644|755))?|new file mode 100644|--- |\+\+\+ )/.test(line))) {
      throw new Error('Unexpected patch metadata');
    }
  }
  const expected = [...allowedPaths].sort();
  const actual = [...found].sort();
  if (expected.length !== actual.length || expected.some((name, i) => name !== actual[i])) {
    throw new Error('Patch paths differ from the explicit allowedPaths list');
  }
  return actual;
}

export async function stageRepoPatch(input: StageRepoPatchInput): Promise<StageRepoPatchResult> {
  if (!/^[a-fA-F0-9]{40,64}$/.test(input.expectedCommit)
    || !/^[a-fA-F0-9]{64}$/.test(input.expectedPatchSha256)) {
    throw new Error('Exact base commit and patch SHA-256 are required');
  }
  const source = await inspectRepoIdentity(input.repoPath);
  if (!source.clean) throw new Error('Source worktree is dirty; staging refused');
  if (source.commit.toLowerCase() !== input.expectedCommit.toLowerCase()) {
    throw new Error('Source commit mismatch; staging refused');
  }
  if (source.branch !== input.expectedBranch) throw new Error('Source branch mismatch; staging refused');
  if (!path.isAbsolute(input.patchPath) || !path.isAbsolute(input.stagingPath)) {
    throw new Error('patchPath and stagingPath must be absolute');
  }
  const patchPath = await realpath(input.patchPath);
  const patchStat = await lstat(patchPath);
  if (!patchStat.isFile() || patchStat.size === 0 || patchStat.size > PATCH_LIMIT) {
    throw new Error('Patch must be a regular file of 1 byte to 1 MiB');
  }
  const patch = await readFile(patchPath);
  if (sha256(patch) !== input.expectedPatchSha256.toLowerCase()) {
    throw new Error('Patch SHA-256 mismatch');
  }
  const addedPaths = [...(input.addedPaths ?? [])].sort();
  const changedPaths = allowedPatchPaths(patch, input.allowedPaths, addedPaths);
  const sourceModes = new Map<string, string>();
  // Read tree entries including directories to reject case aliases and file/dir
  // conflicts before creating any worktree. Do not use wildcard pathspecs.
  const tree = new Map<string, { name: string; mode: string }>();
  for (const entry of git(source.repoPath, ['ls-tree', '-r', '-t', '-z', source.commit], 16 * 1024 * 1024).toString('utf8').split('\0').filter(Boolean)) {
    const record = /^(\d+) (?:blob|tree|commit) [a-f0-9]{40,64}\t([\s\S]+)$/.exec(entry);
    if (!record) throw new Error('Unexpected Git tree entry');
    const key = record[2].toLowerCase();
    if (tree.has(key)) throw new Error('Case-folded source tree collision');
    tree.set(key, { name: record[2], mode: record[1] });
  }
  const newParents = new Map<string, string>();
  for (const name of changedPaths) {
    const item = tree.get(name.toLowerCase());
    if (addedPaths.includes(name)) {
      if (item) throw new Error('Addition collides with committed path: ' + name);
      const parts = name.split('/');
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join('/');
        const prior = newParents.get(parent.toLowerCase());
        if (prior && prior !== parent) throw new Error('Case-folded addition parent conflict');
        newParents.set(parent.toLowerCase(), parent);
        const existing = tree.get(parent.toLowerCase());
        if (existing && (existing.name !== parent || existing.mode !== '040000')) {
          throw new Error('Addition conflicts with committed parent: ' + parent);
        }
      }
      if (changedPaths.some(other => other !== name && (other.toLowerCase().startsWith(name.toLowerCase() + '/') || name.toLowerCase().startsWith(other.toLowerCase() + '/')))) {
        throw new Error('Patch path prefix conflict');
      }
      sourceModes.set(name, '100644');
    } else {
      if (!item || item.name !== name || !['100644', '100755'].includes(item.mode)) {
        throw new Error('Requested patch path is not a committed regular file: ' + name);
      }
      sourceModes.set(name, item.mode);
    }
  }
  const stagePath = path.resolve(input.stagingPath);
  const parent = await realpath(path.dirname(stagePath));
  const actualStage = path.join(parent, path.basename(stagePath));
  if (canonical(actualStage) !== canonical(stagePath)) {
    throw new Error('Staging parent contains an unexpected redirect');
  }
  if (containedIn(canonical(source.repoPath), canonical(actualStage))
    || containedIn(canonical(source.gitCommonDirectory), canonical(actualStage))
    || containedIn(canonical(actualStage), canonical(source.repoPath))) {
    throw new Error('Staging target overlaps source repository or Git metadata');
  }
  try {
    await lstat(actualStage);
    throw new Error('Staging target already exists; refusing overwrite');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // Validate patch against the pristine source before touching Git worktree metadata.
  const numstat = execFileSync('git', ['-C', source.repoPath, 'apply', '--numstat', '-z', '-'], {
    input: patch, windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).toString('utf8').split('\0').filter(Boolean);
  const parsedPaths = numstat.map(record => {
    const match = /^\d+\t\d+\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error('Unexpected or binary Git patch record');
    return match[1];
  }).sort();
  if (parsedPaths.length !== changedPaths.length || parsedPaths.some((name, i) => name !== changedPaths[i])) {
    throw new Error('Git parsed patch path set differs from explicit allowedPaths');
  }
  applyVerifiedPatch(source.repoPath, patch, true);
  const justBefore = await inspectRepoIdentity(source.repoPath);
  if (justBefore.commit !== source.commit || justBefore.branch !== source.branch || !justBefore.clean
    || justBefore.gitCommonDirectory !== source.gitCommonDirectory) {
    throw new Error('Repository identity changed during preflight');
  }
  // Stage into a new detached worktree only; never modify or merge the source checkout.
  git(source.repoPath, ['worktree', 'add', '--detach', '--', actualStage, source.commit]);
  applyVerifiedPatch(actualStage, patch, true);
  applyVerifiedPatch(actualStage, patch, false);
  git(actualStage, ['diff', '--cached', '--check']);
  const stagedPaths = git(actualStage, ['diff', '--cached', '--name-only', '-z'])
    .toString('utf8').split('\0').filter(Boolean).sort();
  if (stagedPaths.length !== changedPaths.length
    || stagedPaths.some((name, i) => name !== changedPaths[i])) {
    throw new Error('Staged path set mismatch: isolated worktree retained for inspection');
  }
  const status = git(actualStage, ['diff', '--cached', '--no-renames', '--name-status', '-z']).toString('utf8').split('\0').filter(Boolean);
  if (status.length !== changedPaths.length * 2 || status.some((value, i) => i % 2 === 0 && value !== (addedPaths.includes(status[i + 1]) ? 'A' : 'M'))) {
    throw new Error('Staged change type mismatch: isolated worktree retained for inspection');
  }
  for (const name of changedPaths) {
    const indexed = gitText(actualStage, ['--literal-pathspecs', 'ls-files', '--stage', '--', name]);
    const entry = /^(100644|100755) [a-f0-9]{40,64} 0\t(.+)$/.exec(indexed);
    if (!entry || entry[2] !== name || entry[1] !== sourceModes.get(name)) {
      throw new Error('Staged Git file mode differs from pinned source; isolated worktree retained for inspection');
    }
  }
  return { success: true, source, stagedWorktree: actualStage, stagedCommit: source.commit,
    patchSha256: sha256(patch), changedPaths, addedPaths,
    stagedDiffSha256: sha256(git(actualStage, ['diff', '--cached', '--binary'])), published: false };
}
