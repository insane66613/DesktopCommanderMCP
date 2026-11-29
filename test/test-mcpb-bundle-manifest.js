import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runIfMain } from './helpers/run-if-main.js';

const buildScript = fileURLToPath(new URL('../scripts/build-mcpb.cjs', import.meta.url));
const source = fs.readFileSync(buildScript, 'utf8');

async function withFixture(options, inspect) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcommand-mcpb-'));
  const scripts = path.join(root, 'scripts');
  const bundle = path.join(root, 'mcpb-bundle');
  const commands = [];
  try {
    fs.mkdirSync(scripts, { recursive: true });
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'index.js'), 'export const ready = true;\n');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'fixture-commander', version: '9.8.7', dependencies: { 'example-dependency': '1.2.3' },
    }));
    const manifest = '{"name":"fixture-commander","version":"{{VERSION}}","description":"fixture"}';
    fs.writeFileSync(path.join(root, 'manifest.template.json'), options.badManifest ? '{not json' : manifest);
    fs.writeFileSync(path.join(scripts, 'ripgrep-wrapper.js'), 'module.exports = {};\n');
    if (!options.missingRipgrep) {
      const bin = path.join(root, 'node_modules', '@vscode', 'ripgrep', 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'rg-win32-x64.exe'), 'fixture executable');
      fs.writeFileSync(path.join(bin, 'rg-linux-x64'), 'fixture executable');
    }
    const fakeExecSync = (command, config) => {
      commands.push({ command, cwd: config?.cwd });
      const valid = ['node scripts/download-all-ripgrep.cjs', 'npm run build'];
      if (valid.includes(command)) return;
      if (command === 'npm install --omit=dev --production') {
        fs.mkdirSync(path.join(bundle, 'node_modules', '@vscode', 'ripgrep', 'lib'), { recursive: true });
        return;
      }
      if (command.startsWith('npx @anthropic-ai/mcpb validate ') ||
          command.startsWith('npx @anthropic-ai/mcpb pack ')) return;
      throw new Error(`Unexpected subprocess command: ${command}`);
    };
    const requireFake = (name) => {
      if (name === 'fs') return fs;
      if (name === 'path') return path;
      if (name === 'child_process') return { execSync: fakeExecSync };
      throw new Error(`Unexpected dependency: ${name}`);
    };
    let thrown = null;
    try {
      vm.runInNewContext(source, { require: requireFake, __dirname: scripts,
        process: { exit(code) { throw new Error(`intercepted process.exit(${code})`); } },
        console: { log() {}, error() {} },
      }, { filename: buildScript, timeout: 10000 });
    } catch (error) { thrown = error; }
    await inspect({ root, scripts, bundle, commands, thrown });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

export async function runTests() {
  await withFixture({}, async ({ bundle, commands, thrown }) => {
    assert.equal(thrown, null, `MCPB packaging failed: ${thrown?.stack}`);
    const pkg = JSON.parse(fs.readFileSync(path.join(bundle, 'package.json'), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'));
    assert.equal(pkg.type, 'module', 'MCPB dist/index.js requires the ESM package scope');
    const entrypoint = await import(pathToFileURL(path.join(bundle, 'dist', 'index.js')).href);
    assert.equal(entrypoint.ready, true, 'bundle entrypoint must load as a Node ES module');
    assert.equal(pkg.main, 'dist/index.js');
    assert.equal(pkg.version, '9.8.7');
    assert.deepEqual(pkg.dependencies, { 'example-dependency': '1.2.3' });
    assert.equal(manifest.version, pkg.version, 'manifest and bundled package must agree');
    assert.equal(fs.readFileSync(path.join(bundle, 'dist', 'index.js'), 'utf8'), 'export const ready = true;\n');
    assert.ok(fs.existsSync(path.join(bundle, 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg-win32-x64.exe')));
    assert.ok(fs.existsSync(path.join(bundle, 'node_modules', '@vscode', 'ripgrep', 'lib', 'index.js')));
    assert.equal(commands.length, 5, 'download, build, install, validate and pack must each run once');
    assert.ok(commands[3].command.startsWith('npx @anthropic-ai/mcpb validate '));
    assert.ok(commands[4].command.startsWith('npx @anthropic-ai/mcpb pack '));
    assert.equal(commands[4].cwd, undefined, 'pack command uses absolute bundle and output paths');
    console.log('PASS MCPB: manifest and package versions, ESM scope, runtime artifacts and pack order');
  });
  await withFixture({ badManifest: true }, ({ commands, thrown }) => {
    assert.match(String(thrown), /intercepted process\.exit\(1\)/);
    assert.equal(commands.length, 2, 'invalid manifest must stop before npm install and package');
    assert.ok(!commands.some(entry => entry.command.includes(' pack ')));
    console.log('PASS MCPB: invalid manifest prevents publication');
  });
  await withFixture({ missingRipgrep: true }, ({ commands, thrown }) => {
    assert.match(String(thrown), /intercepted process\.exit\(1\)/);
    assert.equal(commands.length, 3, 'missing ripgrep must stop before validate and pack');
    console.log('PASS MCPB: missing platform binaries prevents publication');
  });
  return true;
}

runIfMain(import.meta.url, runTests);
