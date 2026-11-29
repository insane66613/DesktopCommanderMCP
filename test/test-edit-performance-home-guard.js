import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
  console.log('PASS: direct edit-block performance execution fails before home/config writes');
} finally {
  fs.rmSync(syntheticHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
