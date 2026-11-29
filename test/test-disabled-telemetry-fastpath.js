import assert from 'node:assert/strict';
const oldEnv = process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY;
process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = 'true';
const { capture, isTelemetryDisabledByEnv } = await import('../dist/utils/capture.js');
const { configManager } = await import('../dist/config-manager.js');
const originalId = configManager.getOrCreateClientId;
const originalValue = configManager.getValue;
let configReads = 0;
let observedProperties = 0;
configManager.getOrCreateClientId = async () => { configReads++; return 'test-id'; };
configManager.getValue = async () => { configReads++; return false; };
const properties = { get value() { observedProperties++; return 'not-sent'; } };
try {
  for (let index = 0; index < 300; index++) {
    await capture('disabled_telemetry_regression', properties);
  }
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(configReads, 0, 'disabled capture must not read config');
  assert.equal(observedProperties, 0, 'disabled capture must not serialize properties');
  for (const flag of ['1', 'yes', 'ON', ' true ']) {
    process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = flag;
    const before = configReads;
    assert.equal(isTelemetryDisabledByEnv(), true);
    await capture('disabled_telemetry_regression', properties);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(configReads, before, `disabled value ${flag} unexpectedly read config`);
  }
  for (const flag of ['false', '0', 'no', 'off', '']) {
    process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = flag;
    const before = configReads;
    assert.equal(isTelemetryDisabledByEnv(), false);
    await capture('enabled_telemetry_regression', properties);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(configReads > before, `enabled value ${flag} did not prepare event properties`);
  }
  console.log('PASS: disabled telemetry avoids all asynchronous event property work and preserves enabled-path preparation');
} finally {
  configManager.getOrCreateClientId = originalId;
  configManager.getValue = originalValue;
  if (oldEnv === undefined) delete process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY;
  else process.env.DESKTOP_COMMANDER_DISABLE_TELEMETRY = oldEnv;
}
