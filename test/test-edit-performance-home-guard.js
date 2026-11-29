import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url));
const testScript = path.join(dir, 'integration', 'edit-block-performance.js');
const syntheticHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-untrusted-home-'));
try {
  const env = { ...process.env, HOME: syntheticHome, USERPROFILE: syntheticHome,
    DESKTOP_COMMANDER_DISABLE_TELEMETRY: '1', DC_FLAG_URL: 'http://127.0.0.1:9/' };
  const p = spawnSync(process.execPath, [testScript], {
    env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(p.status, 1, 'direct execution outside test home must fail');
  const combined = (p.stdout || '') + (p.stderr || '');
  assert.match(combined, /Run this integration test through test\/integration\/run-all-integration-tests\.js/);
  assert.equal(fs.existsSync(path.join(syntheticHome, '.claude-server-commander')), false,
    'guard must reject before touching config');
  assert.equal(fs.existsSync(path.join(syntheticHome, 'edit-block-performance')), false,
    'guard must reject before creating performance fixture');
  // Even a forged runner token and accepted-name Windows junction cannot alias another home.
  const victim = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-wave40-victim-'));
  const alias = path.join(os.tmpdir(), 'dc-test-home-alias-' + randomBytes(8).toString('hex'));
  const sentinel = path.join(victim, 'keep.txt');
  fs.writeFileSync(sentinel, 'DO_NOT_CHANGE');
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(victim, '.dc-integration-runner-marker'), token);
  try {
    fs.symlinkSync(victim, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const forged = spawnSync(process.execPath, [testScript], { encoding: 'utf8', windowsHide: true,
      timeout: 15000, env: { ...env, HOME: alias, USERPROFILE: alias,
        DC_INTEGRATION_RUNNER_HOME: alias, DC_INTEGRATION_RUNNER_TOKEN: token }});
    assert.equal(forged.status, 1, 'junction-backed home must be rejected');
    assert.match((forged.stdout || '') + (forged.stderr || ''), /Run this integration test through/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'DO_NOT_CHANGE');
    assert.equal(fs.existsSync(path.join(victim, 'edit-block-performance')), false);
    assert.equal(fs.existsSync(path.join(victim, '.claude-server-commander')), false);
  } finally {
    fs.rmSync(alias, { recursive: true, force: true });
    fs.rmSync(victim, { recursive: true, force: true });
  }
  console.log('PASS: non-runner home and forged Windows junction reject before config writes');
} finally {
  fs.rmSync(syntheticHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
