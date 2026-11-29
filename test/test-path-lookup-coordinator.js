import assert from 'node:assert/strict';
import { FolderLookupCoordinator } from '../dist/utils/files/path-lookup-coordinator.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    return { promise, resolve, reject };
};
const checkCode = async (promise, code) =>
    assert.rejects(promise, error => error.code === code);

async function test(name, action) {
    await action();
    console.log('PASS ' + name);
}

await test('normal lookup preserves result and errors', async () => {
    const scheduler = new FolderLookupCoordinator({ poolSize: 4, timeoutMs: 100 });
    assert.equal(await scheduler.run('X:/fast/a', async () => 'ok'), 'ok');
    await assert.rejects(scheduler.run('X:/fast/b', async () => {
        throw new Error('original error');
    }), /original error/);
});
await test('timed-out native operation keeps its slot until actual settlement', async () => {
    const scheduler = new FolderLookupCoordinator({ poolSize: 2, timeoutMs: 25, queueTimeoutMs: 70 });
    const first = deferred();
    let callCount = 0;
    await checkCode(scheduler.run('X:/hung/a', () => first.promise), 'ETIMEDOUT');
    await checkCode(scheduler.run('X:/hung/a', async () => { callCount++; }), 'ETIMEDOUT');
    const waiting = scheduler.run('X:/healthy/b', async () => { callCount++; return 'ready'; });
    await delay(10);
    assert.equal(callCount, 0, 'late underlying operation has not released its slot');
    first.resolve('late completion');
    assert.equal(await waiting, 'ready');
    assert.equal(await scheduler.run('X:/hung/a', async () => 'recovered'), 'recovered');
});

await test('healthy folder progresses beside saturated slow folder', async () => {
    const scheduler = new FolderLookupCoordinator({ poolSize: 6, timeoutMs: 300 });
    const gates = Array.from({ length: 4 }, deferred);
    const holding = gates.map((gate, i) => scheduler.run('X:/slow/' + i, () => gate.promise));
    const healthy = scheduler.run('X:/healthy/read', async () => 'healthy');
    assert.equal(await healthy, 'healthy');
    gates.forEach((gate, i) => gate.resolve(i));
    assert.deepEqual(await Promise.all(holding), [0, 1, 2, 3]);
});
await test('same-folder blocked request does not block another folder', async () => {
    const scheduler = new FolderLookupCoordinator({ poolSize: 6, timeoutMs: 300, queueTimeoutMs: 200 });
    const gates = Array.from({ length: 4 }, deferred);
    const holding = gates.map((gate, i) => scheduler.run('X:/slow/' + i, () => gate.promise));
    let entered = false;
    const queued = scheduler.run('X:/slow/fifth', async () => { entered = true; return 5; });
    assert.equal(await scheduler.run('X:/other/read', async () => 42), 42);
    assert.equal(entered, false);
    gates[0].resolve(0);
    assert.equal(await queued, 5);
    gates.slice(1).forEach((gate, i) => gate.resolve(i + 1));
    await Promise.all(holding);
});

await test('queue has a finite wait and hard item cap', async () => {
    const scheduler = new FolderLookupCoordinator({
        poolSize: 2, timeoutMs: 180, queueTimeoutMs: 30, maxQueued: 1
    });
    const gate = deferred();
    const running = scheduler.run('X:/slow/a', () => gate.promise);
    const waiting = scheduler.run('X:/other/b', async () => 'unexpected');
    await checkCode(scheduler.run('X:/other/c', async () => 'unexpected'), 'EBUSY');
    await checkCode(waiting, 'ETIMEDOUT');
    gate.resolve('finished');
    assert.equal(await running, 'finished');
});
await test('timed-out descendants fail fast and sibling may still run', async () => {
    const scheduler = new FolderLookupCoordinator({ poolSize: 4, timeoutMs: 25 });
    const gate = deferred();
    await checkCode(scheduler.run('X:/blocked/branch', () => gate.promise), 'ETIMEDOUT');
    await checkCode(scheduler.run('X:/blocked/branch/child', async () => 'unexpected'), 'ETIMEDOUT');
    assert.equal(await scheduler.run('X:/blocked/sibling', async () => 'fine'), 'fine');
    gate.resolve();
    await delay(0);
    assert.equal(await scheduler.run('X:/blocked/branch/child', async () => 'fine'), 'fine');
});

await test('late rejection does not release capacity early or block recovery', async () => {
    const scheduler = new FolderLookupCoordinator({ poolSize: 2, timeoutMs: 25, queueTimeoutMs: 100 });
    const gate = deferred();
    await checkCode(scheduler.run('X:/slow/fail', () => gate.promise), 'ETIMEDOUT');
    const waiting = scheduler.run('X:/next/ok', async () => 'ok');
    gate.reject(new Error('late native failure'));
    assert.equal(await waiting, 'ok');
    assert.equal(await scheduler.run('X:/slow/fail', async () => 'retry'), 'retry');
});

await test('a stalled drive root does not poison every descendant', async () => {
    const scheduler = new FolderLookupCoordinator({ poolSize: 4, timeoutMs: 25 });
    const gate = deferred();
    const root = process.platform === 'win32' ? 'X:\\' : '/';
    await checkCode(scheduler.run(root, () => gate.promise), 'ETIMEDOUT');
    assert.equal(await scheduler.run(root + 'healthy', async () => 'ok'), 'ok');
    gate.resolve();
});

await test('one slow folder cannot monopolize global waiting capacity', async () => {
    const scheduler = new FolderLookupCoordinator({
        poolSize: 6, timeoutMs: 500, queueTimeoutMs: 500,
        maxQueued: 6, maxQueuedPerFolder: 2
    });
    const gates = Array.from({ length: 4 }, deferred);
    const running = gates.map((gate, i) => scheduler.run('X:/saturated/' + i, () => gate.promise));
    const queued = [
        scheduler.run('X:/saturated/queued1', async () => 1),
        scheduler.run('X:/saturated/queued2', async () => 2)
    ];
    await checkCode(scheduler.run('X:/saturated/overflow', async () => 3), 'EBUSY');
    assert.equal(await scheduler.run('X:/another-folder/healthy', async () => 7), 7);
    gates.forEach((gate, i) => gate.resolve(i));
    assert.deepEqual(await Promise.all(queued), [1, 2]);
    await Promise.all(running);
});

await test('telemetry callback failure cannot break timeout cleanup', async () => {
    const scheduler = new FolderLookupCoordinator({
        poolSize: 2, timeoutMs: 25,
        onTimeout: () => { throw new Error('telemetry sink unavailable'); }
    });
    const gate = deferred();
    await checkCode(scheduler.run('X:/stalled/first', () => gate.promise), 'ETIMEDOUT');
    gate.resolve();
    await delay(0);
    assert.equal(await scheduler.run('X:/healthy/second', async () => 'alive'), 'alive');
});

await test('queued stalled descendant is rejected even behind a healthy waiter', async () => {
    const scheduler = new FolderLookupCoordinator({
        poolSize: 2, timeoutMs: 30, queueTimeoutMs: 500
    });
    const hung = deferred();
    const timedOut = scheduler.run('X:/stalled/branch', () => hung.promise);
    const healthy = scheduler.run('X:/healthy/waiter', async () => 'healthy');
    const descendant = scheduler.run('X:/stalled/branch/child', async () => 'unexpected');
    await checkCode(timedOut, 'ETIMEDOUT');
    const outcome = await Promise.race([
        descendant.then(() => 'resolved', error => error.code),
        delay(100).then(() => 'still waiting')
    ]);
    assert.equal(outcome, 'ETIMEDOUT', 'do not strand stalled descendants behind a healthy queued request');
    hung.resolve();
    assert.equal(await healthy, 'healthy');
});

console.log('PASS lookup scheduler regression suite');
