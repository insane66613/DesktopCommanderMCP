import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { shouldStartRemoteDevice } from '../dist/remote-device/entrypoint.js';

const direct = path.resolve('test', 'fixtures', 'device.js');
const renamed = path.resolve('test', 'fixtures', 'renamed-device.js');
const bundle = path.resolve('dist', 'desktop-commander.cjs');
assert.equal(shouldStartRemoteDevice(pathToFileURL(direct).href, direct, false), true);
assert.equal(shouldStartRemoteDevice(pathToFileURL(renamed).href, renamed, false), true,
  'renamed direct entrypoint remains valid');
assert.equal(shouldStartRemoteDevice(pathToFileURL(direct).href, direct, true), false,
  'single-file bundle disables accidental remote auto-start');
assert.equal(shouldStartRemoteDevice(pathToFileURL(bundle).href, bundle, true), false);
assert.equal(shouldStartRemoteDevice(pathToFileURL(direct).href, undefined, false), false);
assert.equal(shouldStartRemoteDevice(pathToFileURL(direct).href, bundle, false), false);
assert.equal(shouldStartRemoteDevice(pathToFileURL(direct).href,
  path.resolve('test', 'desktop-commander-device.js'), false), true,
  'the existing npm-bin suffix remains supported');
console.log('PASS: direct, renamed, npm-bin and bundled remote-device entrypoint rules');
