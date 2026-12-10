import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { ImmutableGitBlobCache } from '../dist/utils/coding-inspection.js';
import { TerminalManager } from '../dist/terminal-manager.js';
import { createTestEnv } from './helpers/test-env.js';

// No live gateway, shared configuration, or production process is used.
const cache = new ImmutableGitBlobCache(10, 3);
cache.put('a', Buffer.alloc(4));
cache.put('b', Buffer.alloc(4));
cache.put('c', Buffer.alloc(2));
assert.deepEqual([cache.metrics().entries, cache.metrics().blobBytes], [3, 10]);
assert.equal(cache.get('a')?.length, 4, 'cache read refreshes recency');
cache.put('d', Buffer.alloc(5));
assert.equal(cache.get('a')?.length, 4, 'recent entry survives eviction');
assert.equal(cache.get('b'), undefined, 'oldest entry must be evicted');
assert.equal(cache.get('c'), undefined, 'eviction continues until within cap');
assert.equal(cache.get('d')?.length, 5);
assert.equal(cache.metrics().blobBytes, 9);
cache.put('a', Buffer.alloc(6));
assert.equal(cache.metrics().blobBytes, 6, 'replacement adjusts byte accounting and evicts LRU');
assert.equal(cache.get('d'), undefined);
cache.put('a', Buffer.alloc(6));
assert.deepEqual([cache.metrics().entries, cache.metrics().blobBytes], [1, 6], 'duplicate object ID not double counted');
cache.put('oversize', Buffer.alloc(100));
assert.equal(cache.get('oversize'), undefined);
assert.equal(cache.metrics().capacityBlobBytes, 10);
const capEntries = new ImmutableGitBlobCache(50, 2);
capEntries.put('a', Buffer.alloc(1));
capEntries.put('b', Buffer.alloc(1));
capEntries.put('c', Buffer.alloc(1));
assert.equal(capEntries.metrics().entries, 2);
assert.equal(capEntries.get('a'), undefined);

// Exercise event-wait timeout lifecycles without waiting 60 seconds.
const terminal = new TerminalManager();
const pid = 987643;
const fake = { pid, generation: 1, lifecycleVersion: 0, outputVersion: 0,
  lastReadIndex: 0, lastReadCharacter: 0, startTime: new Date(),
  outputLines: [], bufferedChars: 0, evictedLines: 0, evictedChars: 0 };
terminal.sessions.set(pid, fake);
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
let unrefCount = 0;
let cleared = 0;
try {
  globalThis.setTimeout = (_cb, delay) => {
    assert.equal(delay, 60000);
    return { unref() { unrefCount++; } };
  };
  globalThis.clearTimeout = () => { cleared++; };
  const current = terminal.getSessionStateVersion(pid);
  assert.ok(current);
  const pending = terminal.waitForProcessOutputChange(pid, current, 60000);
  assert.equal(unrefCount, 1, 'output wait may not keep process alive');
  fake.outputVersion++;
  terminal.processNotifications.emit('process:' + pid);
  await pending;
  assert.equal(cleared, 1);
  assert.equal(terminal.processNotifications.listenerCount('process:' + pid), 0);
} finally {
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
  terminal.sessions.delete(pid);
}

if (!process.env.DC_PERF_CONFIG_TEST_CHILD) {
  const env = createTestEnv();
  try {
    const child = spawnSync(process.execPath, [import.meta.filename], {
      env: { ...env.env, DC_PERF_CONFIG_TEST_CHILD: '1' },
      stdio: 'inherit', timeout: 30000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, 'metrics opt-out integration must pass in isolated configuration');
  } finally {
    env.cleanup();
  }
} else {
  const { configManager } = await import('../dist/config-manager.js');
  const { readProcessOutput, getCommandPerformanceMetrics } = await import('../dist/tools/improved-process-tools.js');
  const { terminalManager } = await import('../dist/terminal-manager.js');
  const { setConfigValue } = await import('../dist/tools/config.js');
  await configManager.getConfig();
  async function observedRead(suffix) {
    const p = await terminalManager.executeCommand('echo metrics-' + suffix, 5000, process.platform === 'win32' ? 'cmd.exe' : '/bin/sh');
    assert.ok(p.pid > 0);
    await readProcessOutput({ pid: p.pid, timeout_ms: 0 });
    return getCommandPerformanceMetrics().phases.outputWait?.count ?? 0;
  }
  const a = await observedRead('on1');
  assert.ok(a >= 1);
  const off = await setConfigValue({ key: 'performanceMetricsEnabled', value: false });
  assert.equal(off.isError, undefined, 'persisted performance setting must accept boolean false');
  assert.equal((await configManager.getConfig()).performanceMetricsEnabled, false);
  const b = await observedRead('off2');
  assert.equal(b, a, 'outputWait sample must not grow after metrics opt-out');
  const on = await setConfigValue({ key: 'performanceMetricsEnabled', value: true });
  assert.equal(on.isError, undefined);
  const c = await observedRead('on3');
  assert.equal(c, a + 1, 'outputWait samples resume after metrics opt-in');
}
console.log('PASS exact Copilot review repairs: cache capacity/recency, event timer unref/cleanup, persisted metrics opt-out and resume');
