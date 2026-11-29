import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';

const root = await mkdtemp(join(tmpdir(), 'dc-excel-cancel-'));
const workerSource = [
    "import { parentPort, threadId } from 'node:worker_threads';",
    "import { writeFileSync, appendFileSync } from 'node:fs';",
    "const log = process.env.DC_EXCEL_CANCEL_LOG;",
    "const started = process.env.DC_EXCEL_CANCEL_STARTED;",
    "const delay = Number(process.env.DC_EXCEL_CANCEL_READY_DELAY_MS || 0);",
    "if (delay) setTimeout(() => parentPort.postMessage({ type: 'ready' }), delay);",
    "else parentPort.postMessage({ type: 'ready' });",
    "parentPort.on('message', ({ id, args }) => {",
    "    const name = args[0];",
    "    appendFileSync(log, threadId + '|' + name + '\\n');",
    "    if (name === 'block-read') {",
    "        writeFileSync(started, 'read-active');",
    "        for (;;) {}",
    "    }",
    "    if (name === 'slow-write') {",
    "        writeFileSync(started, 'write-active');",
    "        setTimeout(() => parentPort.postMessage({ type: 'result', id, value: { name, threadId } }), 400);",
    "        return;",
    "    }",
    "    parentPort.postMessage({ type: 'result', id, value: { name, threadId } });",
    "});",
].join('\n');

async function fixture(key) {
    const home = join(root, key);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(home);
    await writeFile(join(home, 'package.json'), '{"type":"module"}');
    await copyFile(new URL('../dist/utils/files/excel-worker-client.js', import.meta.url),
        join(home, 'excel-worker-client.js'));
    await writeFile(join(home, 'excel-worker.js'), workerSource);
    const log = join(home, 'requests.log');
    const marker = join(home, 'started.txt');
    process.env.DC_EXCEL_CANCEL_LOG = log;
    process.env.DC_EXCEL_CANCEL_STARTED = marker;
    const client = await import(pathToFileURL(join(home, 'excel-worker-client.js')).href);
    return { home, client: client.runExcelOperation, log, marker };
}
async function waitForFile(path) {
    const end = performance.now() + 3000;
    while (!existsSync(path)) {
        if (performance.now() >= end) throw new Error('Timed out waiting for worker operation: ' + path);
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}
async function names(path) {
    try { return (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(line => line.split('|')[1]); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
try {
    // Verify the real Excel handler forwards its AbortSignal to the worker boundary.
    const { ExcelFileHandler } = await import('../dist/utils/files/excel.js');
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await assert.rejects(new ExcelFileHandler().read(join(root, 'not-created.xlsx'), {
        signal: alreadyAborted.signal,
    }), error => error.name === 'AbortError');
    // Pre-aborted requests must not create a worker or consume queue capacity.
    {
        const { client, log } = await fixture('pre-abort');
        const signal = new AbortController();
        signal.abort();
        await assert.rejects(client('read', ['pre-abort'], { signal: signal.signal }),
            error => error.name === 'AbortError');
        assert.deepEqual(await names(log), []);
        const writeSignal = new AbortController();
        await assert.rejects(client('write', ['must-not-interrupt-write'], { signal: writeSignal.signal }),
            /only supported for Excel reads/);
        assert.deepEqual(await names(log), []);
        const result = await client('read', ['subsequent']);
        assert.equal(result.name, 'subsequent');
        assert.deepEqual(await names(log), ['subsequent']);
    }
    // Aborting while the worker initializes must avoid dispatch and permit replacement.
    {
        process.env.DC_EXCEL_CANCEL_READY_DELAY_MS = '350';
        const { client, log } = await fixture('startup');
        const signal = new AbortController();
        const pending = client('read', ['read-during-startup'], { signal: signal.signal });
        await new Promise(resolve => setTimeout(resolve, 60));
        signal.abort();
        await assert.rejects(pending, error => error.name === 'AbortError');
        delete process.env.DC_EXCEL_CANCEL_READY_DELAY_MS;
        const next = await client('write', ['write-after-startup-abort']);
        assert.equal(next.name, 'write-after-startup-abort');
        assert.deepEqual(await names(log), ['write-after-startup-abort']);
    }
    // A request timing out during startup may retire that worker without losing
    // a later undispatched write, which must use the replacement worker.
    {
        process.env.DC_EXCEL_CANCEL_READY_DELAY_MS = '2000';
        process.env.DESKTOP_COMMANDER_EXCEL_QUEUE_WAIT_TIMEOUT_MS = '1000';
        const { client, log } = await fixture('startup-queue-expiry');
        const expired = client('read', ['expired-before-ready']);
        await new Promise(resolve => setTimeout(resolve, 750));
        delete process.env.DC_EXCEL_CANCEL_READY_DELAY_MS;
        const survivingWrite = client('write', ['survives-worker-replacement']);
        await assert.rejects(expired, /queue wait exceeded.*no file operation was started/);
        assert.equal((await survivingWrite).name, 'survives-worker-replacement');
        assert.deepEqual(await names(log), ['survives-worker-replacement']);
        delete process.env.DESKTOP_COMMANDER_EXCEL_QUEUE_WAIT_TIMEOUT_MS;
    }
    // A queued read can be canceled without interrupting writes ahead of/behind it.
    {
        const { client, log, marker } = await fixture('queued');
        const first = client('write', ['slow-write']);
        await waitForFile(marker);
        const signal = new AbortController();
        const queued = client('read', ['cancelled-in-queue'], { signal: signal.signal });
        const second = client('write', ['write-after-queued-abort']);
        const cancelledAt = performance.now();
        signal.abort();
        await assert.rejects(queued, error => error.name === 'AbortError');
        assert.ok(performance.now() - cancelledAt < 250, 'queued abort must be prompt');
        assert.equal((await first).name, 'slow-write');
        assert.equal((await second).name, 'write-after-queued-abort');
        assert.deepEqual(await names(log), ['slow-write', 'write-after-queued-abort']);
    }
    // A running read can be stuck in V8; terminate only it, preserve unsent writes.
    {
        const { client, log, marker } = await fixture('running');
        const signal = new AbortController();
        const read = client('read', ['block-read'], { signal: signal.signal });
        await waitForFile(marker);
        const queuedWrite = client('write', ['write-after-active-abort']);
        const startedAt = performance.now();
        signal.abort();
        await assert.rejects(read, error => error.name === 'AbortError');
        assert.ok(performance.now() - startedAt < 400, 'active read cancellation must be prompt');
        assert.equal((await queuedWrite).name, 'write-after-active-abort');
        assert.deepEqual(await names(log), ['block-read', 'write-after-active-abort']);
    }
    // A queue wait has its own bounded deadline, independent of the operation watchdog.
    {
        process.env.DESKTOP_COMMANDER_EXCEL_QUEUE_WAIT_TIMEOUT_MS = '260';
        const { client, log, marker } = await fixture('queue-wait');
        delete process.env.DESKTOP_COMMANDER_EXCEL_QUEUE_WAIT_TIMEOUT_MS;
        const write = client('write', ['slow-write']);
        await waitForFile(marker);
        const queued = client('read', ['queued-too-long']);
        await assert.rejects(queued, /queue wait exceeded.*no file operation was started/);
        assert.equal((await write).name, 'slow-write');
        assert.equal((await client('write', ['write-after-queue-timeout'])).name,
            'write-after-queue-timeout');
        assert.deepEqual(await names(log), ['slow-write', 'write-after-queue-timeout']);
    }
    // Canceled queued reads release admission slots before the blocked write returns.
    {
        const { client, log, marker } = await fixture('capacity');
        const write = client('write', ['slow-write']);
        await waitForFile(marker);
        const signals = Array.from({length: 15}, () => new AbortController());
        const canceled = signals.map((controller, i) =>
            client('read', ['queued-' + i], { signal: controller.signal }));
        await assert.rejects(client('read', ['over-capacity']), /worker is busy/);
        for (const signal of signals) signal.abort();
        const results = await Promise.allSettled(canceled);
        assert.equal(results.filter(x => x.status === 'rejected' && x.reason.name === 'AbortError').length, 15);
        const recovered = client('write', ['write-after-capacity-recovered']);
        await write;
        await recovered;
        assert.deepEqual(await names(log), ['slow-write', 'write-after-capacity-recovered']);
    }
    // A canceled last queue entry must unref the idle worker, allowing Node to exit.
    {
        const { home, log } = await fixture('idle-exit');
        const script = join(home, 'idle-child.mjs');
        const lines = [
            "import assert from 'node:assert/strict';",
            "import { runExcelOperation } from './excel-worker-client.js';",
            "const first = runExcelOperation('write', ['first']);",
            "const signal = new AbortController();",
            "const queued = runExcelOperation('read', ['cancelled-last'], { signal: signal.signal });",
            "await first; signal.abort();",
            "await assert.rejects(queued, error => error.name === 'AbortError');",
            "console.log('IDLE_EXIT_OK');",
        ];
        await writeFile(script, lines.join('\n'));
        const result = await new Promise(resolve => {
            const child = spawn(process.execPath, [script], { cwd: home });
            let stdout = '', stderr = '';
            const timer = setTimeout(() => child.kill(), 2000);
            child.stdout.on('data', value => { stdout += value; });
            child.stderr.on('data', value => { stderr += value; });
            child.on('close', (code, signal) => {
                clearTimeout(timer);
                resolve({ code, signal, stdout, stderr });
            });
        });
        assert.equal(result.code, 0, 'idle worker prevented child exit: ' + JSON.stringify(result));
        assert.match(result.stdout, /IDLE_EXIT_OK/);
        assert.deepEqual(await names(log), ['first']);
    }
    console.log('PASS Excel cancellation: pre-abort, queued abort, active-loop abort, unaffected writes, queue deadlines, idle exit and capacity recovery');
} finally {
    delete process.env.DC_EXCEL_CANCEL_LOG;
    delete process.env.DC_EXCEL_CANCEL_STARTED;
    delete process.env.DC_EXCEL_CANCEL_READY_DELAY_MS;
    delete process.env.DESKTOP_COMMANDER_EXCEL_QUEUE_WAIT_TIMEOUT_MS;
    await rm(root, {recursive: true, force: true});
}
