import assert from 'node:assert/strict';
import { LaunchRegulator, PreviewRegulator, PhaseMetrics, launchDefaults, previewDefaults } from '../dist/utils/performance-regulators.js';
import { UiPreviewReadCircuitBreaker, isUiPreviewReadCall } from '../dist/utils/ui-preview-read-guard.js';
import { CONFIG_FIELD_DEFINITIONS } from '../dist/config-field-definitions.js';

const launchAt = () => 1000;
const enforce = new LaunchRegulator(launchDefaults, launchAt);
let allowed = 0;
for (let i = 0; i < 100; i++) if (enforce.acquire('run-' + i).allowed) allowed++;
assert.equal(allowed, 12);
assert.equal(enforce.metrics().suppressed, 88);

const monitor = new LaunchRegulator({ ...launchDefaults, mode: 'monitor' }, launchAt);
let monitorBlocks = 0;
for (let i = 0; i < 100; i++) {
  const outcome = monitor.acquire('run-' + i);
  assert.equal(outcome.allowed, true);
  if (outcome.wouldSuppress) monitorBlocks++;
}
assert.equal(monitorBlocks, 88);
assert.equal(monitor.metrics().monitorWouldSuppress, 88);

const disabled = new LaunchRegulator({ ...launchDefaults, mode: 'disabled' }, launchAt);
for (let i = 0; i < 100; i++) assert.equal(disabled.acquire('run-' + i).allowed, true);
assert.equal(disabled.metrics().disabledBypass, 100);

let tick = 0;
const dedup = new LaunchRegulator({ ...launchDefaults, mode: 'enforce', dedupMs: 3000 }, () => tick);
assert.equal(dedup.acquire('x').allowed, true);
tick = 100;
assert.equal(dedup.acquire('x').allowed, false);
tick = 3100;
assert.equal(dedup.acquire('x').allowed, true);
dedup.configure({ ...launchDefaults, mode: 'disabled' });
assert.equal(dedup.acquire('x').allowed, true);
assert.throws(() => dedup.configure({ ...launchDefaults, limit: 0 }), RangeError);
assert.throws(() => dedup.configure({ ...launchDefaults, windowMs: NaN }), RangeError);

const preview = new PreviewRegulator(previewDefaults, launchAt);
for (let i = 0; i < 4; i++) assert.equal(preview.acquire().allowed, true);
assert.equal(preview.acquire().allowed, false);
const ui = new UiPreviewReadCircuitBreaker({ now: launchAt });
for (let i = 0; i < 4; i++) assert.equal(ui.tryAcquire().allowed, true);
assert.equal(ui.tryAcquire().allowed, false);
ui.configure({mode:'monitor', burstLimit:4, burstWindowMs:1250, quietPeriodMs:1500});
for (let i = 0; i < 4; i++) assert.equal(ui.tryAcquire().allowed, true);
assert.equal(ui.tryAcquire().allowed, true);
assert.equal(ui.metrics().monitorWouldSuppress, 1);
ui.configure({mode:'disabled'});
for (let i = 0; i < 20; i++) assert.equal(ui.tryAcquire().allowed, true);
assert.equal(ui.metrics().disabledBypass,20);
assert.equal(isUiPreviewReadCall('read_file', {origin:'llm'}), false);
assert.equal(isUiPreviewReadCall('read_file', {origin:'ui'}), true);

const phases = new PhaseMetrics(3);
phases.observe('admission',1);
phases.observe('admission',2);
phases.observe('admission',3);
phases.observe('admission',4);
assert.equal(phases.snapshot().admission.count,3);
assert.equal(phases.snapshot().admission.medianMs,3);
assert.throws(()=>phases.observe('admission',-1), RangeError);
assert.deepEqual(CONFIG_FIELD_DEFINITIONS.commandRegulatorMode.options,['enforce','monitor','disabled']);
assert.deepEqual(CONFIG_FIELD_DEFINITIONS.requestStormGuardMode.options,['enforce','monitor','disabled']);
for (const name of ['commandLaunchWindowMs','commandLaunchWindowLimit','commandDeduplicationMs','requestStormBurstLimit','requestStormWindowMs','requestStormQuietPeriodMs']) {
  assert.equal(CONFIG_FIELD_DEFINITIONS[name].valueType,'number');
}
assert.equal(CONFIG_FIELD_DEFINITIONS.performanceMetricsEnabled.valueType,'boolean');
console.log('PASS configurable performance regulators, monitor/disabled modes, bounded phase metrics, UI-only filter and settings metadata');
