import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { awaitExcelModule, loadExcelJS } from '../dist/utils/files/excel.js';
import { runIfMain } from './helpers/run-if-main.js';

async function main() {
  let release;
  const delayedImport = new Promise((resolve) => { release = resolve; });
  let operationStarted = false;
  const start = performance.now();
  await assert.rejects(
    async () => {
      await awaitExcelModule(delayedImport, 40);
      operationStarted = true;
    },
    /Excel support is still loading after 40ms; no file operation was started/
  );
  const waitedMs = performance.now() - start;
  assert.ok(waitedMs >= 20 && waitedMs < 1000, 'stalled import should return a bounded error');
  release({ moduleLoaded: true });
  await delay(10);
  assert.equal(operationStarted, false, 'a timed-out file operation must not run after import later resolves');
  const laterResult = await awaitExcelModule(delayedImport, 40);
  assert.equal(laterResult.moduleLoaded, true, 'a later call can use the resolved module');

  await assert.rejects(
    awaitExcelModule(Promise.reject(new Error('Excel import failed')), 500),
    /Excel import failed/,
    'ordinary loader errors retain their original diagnostic'
  );
  assert.equal(await awaitExcelModule(Promise.resolve(42), 100), 42);
  const ExcelJS = await loadExcelJS();
  assert.equal(typeof ExcelJS.Workbook, 'function', 'real lazy import still yields ExcelJS');
  console.log('PASS bounded Excel import: controlled timeout, no delayed work, later resolution, native load and failure propagation');
  return true;
}
runIfMain(import.meta.url, main);
