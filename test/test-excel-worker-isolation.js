import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import * as mod from 'node:module';
import { ExcelFileHandler } from '../dist/utils/files/excel.js';
import { runExcelOperation } from '../dist/utils/files/excel-worker-client.js';

async function child() {
    const dir = await mkdtemp(join(tmpdir(), 'dc-excel-worker-'));
    const failed = join(dir, 'never.xlsx');
    const good = join(dir, 'retry.xlsx');
    process.env.DC_EXCEL_STALL_MARKER = join(dir, 'stall-marker');
    let beats = 0;
    const heartbeat = setInterval(() => beats++, 50);
    try {
        const handler = new ExcelFileHandler();
        const start = performance.now();
        await assert.rejects(handler.write(failed, [['must not write']]), /worker did not initialize/);
        const elapsed = performance.now() - start;
        assert.ok(elapsed >= 3500 && elapsed < 5500, 'bounded startup: ' + elapsed);
        assert.ok(beats >= 20, 'parent event loop must remain responsive');
        await stat(process.env.DC_EXCEL_STALL_MARKER);
        await assert.rejects(stat(failed), { code: 'ENOENT' });
        await handler.write(good, [['worker', 'recovered']]);
        const [a, b, hits] = await Promise.all([
            handler.read(good), handler.getInfo(good),
            runExcelOperation('search', [[good], 'worker recovered', false, 10]),
        ]);
        assert.match(a.content, /worker.*recovered/);
        assert.equal(b.metadata.isExcelFile, true);
        assert.equal(hits.length, 1);
        const admitted = Array.from({ length: 16 }, () => handler.read(good));
        await assert.rejects(handler.write(failed, [['over capacity']]), /worker is busy/);
        await Promise.all(admitted);
        await handler.read(good); // permits are recovered after completion
        await delay(3000);
        await assert.rejects(stat(failed), { code: 'ENOENT' });
        console.log('PASS synchronous loader stall, responsive parent, no late mutation, explicit retry and concurrent reads/search:', Math.round(elapsed), 'ms');
    } finally {
        clearInterval(heartbeat);
        await rm(dir, { recursive: true, force: true });
    }
}

if (process.argv.includes('--child')) {
    await child();
} else if (typeof mod.registerHooks !== 'function') {
    console.log('SKIP synchronous loader hook fixture requires Node registerHooks');
} else {
    const fixture = new URL('./fixtures/excel-worker-stall.mjs', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--import', fixture, fileURLToPath(import.meta.url), '--child'], { encoding: 'utf8', timeout: 25000 });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    assert.equal(result.status, 0, result.error?.message ?? 'worker test failed');
}
