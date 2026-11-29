import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const home = await mkdtemp(join(tmpdir(), 'dc-excel-operation-watchdog-'));
const marker = join(home, 'first-admission');
process.env.DESKTOP_COMMANDER_EXCEL_OPERATION_TIMEOUT_MS = '450';
// The watchdog test exercises an already-dispatched stall, not queue wait expiry.
process.env.DESKTOP_COMMANDER_EXCEL_QUEUE_WAIT_TIMEOUT_MS = '2000';
process.env.DC_EXCEL_WATCHDOG_MARKER = marker;
let beats = 0;
const heartbeat = setInterval(() => beats++, 50);
try {
    await writeFile(join(home, 'package.json'), '{"type":"module"}');
    await copyFile(new URL('../dist/utils/files/excel-worker-client.js', import.meta.url),
        join(home, 'excel-worker-client.js'));
    const fixture = [
        "import { parentPort, threadId } from 'node:worker_threads';",
        "import { existsSync, writeFileSync } from 'node:fs';",
        "const marker = process.env.DC_EXCEL_WATCHDOG_MARKER;",
        "let blocked = false;",
        "parentPort.postMessage({ type: 'ready' });",
        "parentPort.on('message', ({ id }) => {",
        "    if (blocked) return;",
        "    if (!existsSync(marker)) {",
        "        writeFileSync(marker, '1');",
        "        blocked = true;",
        "        return; // admitted work stalls indefinitely after the ready handshake",
        "    }",
        "    parentPort.postMessage({ type: 'result', id, value: { recovered: true, workerId: threadId } });",
        "});",
    ].join('\n');
    await writeFile(join(home, 'excel-worker.js'), fixture);
    const { runExcelOperation } = await import(pathToFileURL(join(home, 'excel-worker-client.js')).href);
    const started = performance.now();
    const replies = await Promise.allSettled([
        runExcelOperation('write', ['stalled-append', [['uncertain']]]),
        runExcelOperation('read', ['queued-read', {}]),
    ]);
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 300 && elapsed < 4500, 'watchdog must bound admitted requests: ' + elapsed);
    for (const response of replies) {
        assert.equal(response.status, 'rejected');
        assert.match(response.reason.message, /operation exceeded.*uncertain outcome.*No automatic retry/);
    }
    assert.ok(beats >= 4, 'main event loop must stay responsive');
    assert.equal(await readFile(marker, 'utf8'), '1');
    const retry = await runExcelOperation('read', ['after-worker-termination', {}]);
    assert.equal(retry.recovered, true, 'replacement worker must accept explicit recovery');
    await new Promise(resolve => setTimeout(resolve, 650));
    const stable = await runExcelOperation('read', ['after-idle-timeout', {}]);
    assert.equal(stable.workerId, retry.workerId, 'a completed request must cancel its watchdog');
    assert.equal(await readFile(marker, 'utf8'), '1', 'no duplicate stalled operation');
    console.log('PASS post-ready stall watchdog, uncertain outcomes, responsive parent, termination and recovery:', Math.round(elapsed), 'ms');
} finally {
    clearInterval(heartbeat);
    delete process.env.DESKTOP_COMMANDER_EXCEL_OPERATION_TIMEOUT_MS;
    delete process.env.DESKTOP_COMMANDER_EXCEL_QUEUE_WAIT_TIMEOUT_MS;
    delete process.env.DC_EXCEL_WATCHDOG_MARKER;
    await rm(home, { recursive: true, force: true });
}
