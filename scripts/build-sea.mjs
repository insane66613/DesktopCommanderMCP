#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
if (Number(process.versions.node.split('.')[0]) !== 24) {
  throw new Error('Windows SEA build requires Node.js 24');
}
const valueOptions = new Set(['--ripgrep', '--postject', '--out']);
const knownOptions = new Set([...valueOptions, '--allow-dirty-prototype']);
const seenOptions = new Set();
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (!knownOptions.has(arg)) throw new Error('Unknown or unexpected SEA option: ' + arg);
  if (seenOptions.has(arg)) throw new Error('Duplicate SEA option: ' + arg);
  seenOptions.add(arg);
  if (valueOptions.has(arg)) {
    if (!process.argv[i + 1] || process.argv[i + 1].startsWith('--')) {
      throw new Error('Missing value for SEA option: ' + arg);
    }
    i++;
  }
}
const opt = name => {
  const index = process.argv.indexOf('--' + name);
  return index < 0 ? null : process.argv[index + 1];
};
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const initialSource = git('rev-parse', 'HEAD');
const initialTree = git('rev-parse', 'HEAD^{tree}');
const sourceDirty = git('status', '--porcelain', '--untracked-files=normal').length > 0;
if (sourceDirty && !process.argv.includes('--allow-dirty-prototype')) {
  throw new Error('SEA source tree is dirty; commit and rebuild or use --allow-dirty-prototype');
}
const out = path.resolve(opt('out') || path.join(root, 'dist', 'sea'));
if (process.platform !== 'win32') {
  throw new Error('This selective SEA integration is Windows-only');
}
const ripgrepFromPackage = path.join(root, 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg.exe');
const where = () => execFileSync('where.exe', ['rg.exe'], { encoding: 'utf8' })
  .trim().split(/\r?\n/)[0];
const ripgrep = fs.realpathSync(opt('ripgrep') ||
  (fs.existsSync(ripgrepFromPackage) ? ripgrepFromPackage : where()));
if (!fs.statSync(ripgrep).isFile()) throw new Error('ripgrep is not a regular file');
const cli = path.resolve(opt('postject') ||
  path.join(root, 'node_modules', 'postject', 'dist', 'cli.js'));
if (!fs.existsSync(cli)) throw new Error('postject CLI missing: npm ci or --postject');
fs.mkdirSync(out, { recursive: true });
const bundle = path.join(out, 'desktop-commander.cjs');
const blob = path.join(out, 'desktop-commander.blob');
const executable = path.join(out, 'desktop-commander.exe');
const cfg = path.join(out, 'sea-config.json');
const banner = fs.readFileSync(path.join(root, 'scripts', 'sea-runtime-banner.cjs'), 'utf8');
await build({
  entryPoints: [path.join(root, 'src', 'index.ts')],
  bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  packages: 'bundle', outfile: bundle, logLevel: 'warning',
  define: { 'import.meta.url': '__seaBundledUrl' },
  banner: { js: banner },
  external: ['fsevents', 'node-pty', '*.node'],
});
const excelWorker = path.join(out, 'excel-worker.cjs');
await build({
  entryPoints: [path.join(root, 'src', 'utils', 'files', 'excel-worker.ts')],
  bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  packages: 'bundle', outfile: excelWorker, logLevel: 'warning',
  define: { 'import.meta.url': '__excelWorkerUrl' },
  banner: { js: "const __excelWorkerUrl = require('node:url').pathToFileURL(__filename).href;" },
});
fs.writeFileSync(cfg, JSON.stringify({
  main: bundle, output: blob, disableExperimentalSEAWarning: true,
  useSnapshot: false, useCodeCache: false,
  assets: {
    'ripgrep.exe': ripgrep,
    'excel-worker.cjs': excelWorker,
    'onboarding-prompts.json': path.join(root, 'src', 'data', 'onboarding-prompts.json'),
  },
}, null, 2) + '\n');
execFileSync(process.execPath, ['--experimental-sea-config', cfg], { stdio: 'inherit' });
fs.copyFileSync(process.execPath, executable);
const postject = spawnSync(process.execPath, [
  cli, executable, 'NODE_SEA_BLOB', blob, '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
], { stdio: 'inherit', windowsHide: true });
if (postject.status !== 0 || postject.error) {
  throw new Error('SEA injection failed: ' + (postject.error?.message || postject.status));
}
const source = git('rev-parse', 'HEAD');
const sourceTree = git('rev-parse', 'HEAD^{tree}');
const finalDirty = git('status', '--porcelain', '--untracked-files=normal').length > 0;
if (source !== initialSource || sourceTree !== initialTree || (!sourceDirty && finalDirty)) {
  fs.rmSync(executable, { force: true });
  throw new Error('SEA source changed during build; executable discarded');
}
const receipt = {
  schema: 1, source, sourceTree, sourceDirty: sourceDirty || finalDirty,
  nodeVersion: process.version, nodeExecutableSHA256: hash(process.execPath),
  bundleSHA256: hash(bundle), blobSHA256: hash(blob),
  excelWorkerSHA256: hash(excelWorker),
  ripgrepSHA256: hash(ripgrep), executableSHA256: hash(executable),
  executable, binaryBytes: fs.statSync(executable).size,
  sourceIncludesPackages: true,
  testStatus: sourceDirty ? 'DIRTY_PROTOTYPE_UNVERIFIED' : 'NOT_YET_ACCEPTED',
};
fs.writeFileSync(path.join(out, 'build-receipt.json'),
  JSON.stringify(receipt, null, 2) + '\n');
console.log('SEA_BUILD_RECEIPT=' + JSON.stringify(receipt));
