import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDurableToolAdmission, durableAdmissionPath, AdmissionFrozenError, DurableAdmissionError } from '../dist/utils/durable-tool-admission.js';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(repo, 'scripts', 'maintenance-backend-admission.mjs');
const work = mkdtempSync(path.join(os.tmpdir(), 'dc-backend-fence-test-'));
const db = path.join(work, 'gate.sqlite');
const originalPath = process.env.DESKTOP_COMMANDER_ADMISSION_DB;
const originalCwd = process.cwd();

function call(command, { expectExit = 0, proof } = {}) {
    const args = [cli, command, db, ...(proof ? [proof] : [])];
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 12000 });
    assert.equal(result.status, expectExit, `${command}: ${result.stderr}`);
    return expectExit === 0 ? JSON.parse(result.stdout) : result.stderr;
}

async function childRun() {
    process.env.DESKTOP_COMMANDER_ADMISSION_DB = process.argv[3];
    await withDurableToolAdmission(async () => {
        process.stdout.write('STARTED\n');
        await new Promise(resolve => setTimeout(resolve, 2000));
        return { content: [{ type: 'text', text: 'committed' }] };
    });
    process.stdout.write('COMPLETED\n');
}

async function test() {
    call('create');
    process.env.DESKTOP_COMMANDER_ADMISSION_DB = db;
    assert.equal(call('status').state, 'open');
    const initial = await withDurableToolAdmission(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    assert.equal(initial.content[0].text, 'ok');
    assert.equal(call('status').lease_count, 0);

    let entered = false;
    const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker', db],
        { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Worker admission timeout')), 12000);
            worker.stdout.once('data', data => {
                if (!String(data).includes('STARTED')) return reject(new Error('No admitted marker'));
                clearTimeout(timer);
                resolve();
            });
            worker.once('error', reject);
        });
        entered = true;
        const frozen = call('freeze');
        assert.equal(frozen.state, 'frozen');
        assert.equal(frozen.lease_count, 1);
        assert.match(call('proof', { expectExit: 2 }), /Unresolved tool requests/);
        let dispatched = false;
        await assert.rejects(withDurableToolAdmission(async () => {
            dispatched = true;
            return { content: [] };
        }), AdmissionFrozenError);
        assert.equal(dispatched, false, 'Frozen call must not execute');
        const exit = await new Promise((resolve, reject) => {
            worker.once('exit', code => resolve(code));
            worker.once('error', reject);
        });
        assert.equal(exit, 0);
        const proof = call('proof');
        assert.equal(proof.lease_count, 0);
        const proofFile = path.join(work, 'proof.json');
        writeFileSync(proofFile, JSON.stringify(proof), { flag: 'wx' });
        assert.equal(call('verify', { proof: proofFile }).verified, true);
        const reopened = call('thaw', { proof: proofFile });
        assert.equal(reopened.state, 'open');
        assert.notEqual(reopened.generation, proof.generation);
        assert.match(call('verify', { expectExit: 2, proof: proofFile }), /Stale or uncertain proof/);
    } finally {
        if (!entered || worker.exitCode === null) worker.kill();
    }

    await assert.rejects(withDurableToolAdmission(async () => { throw new Error('uncertain outcome'); }), /uncertain outcome/);
    const unsettled = call('status');
    assert.equal(unsettled.uncertain_count, 1);
    assert.equal(unsettled.lease_count, 1);
    assert.equal(call('freeze').state, 'frozen');
    assert.match(call('proof', { expectExit: 2 }), /Unresolved tool requests/);
    const malicious = path.join(work, 'malicious.sqlite');
    process.env.DESKTOP_COMMANDER_ADMISSION_DB = malicious;
    await assert.rejects(withDurableToolAdmission(async () => ({ content: [] })), DurableAdmissionError);
    process.env.DESKTOP_COMMANDER_ADMISSION_DB = db;
    const managedStage = 'X:/MCP/releases/desktopcommander-benchmark-followup-9f929f3f-20261210';
    if (process.platform === 'win32' && existsSync(managedStage)) {
        delete process.env.DESKTOP_COMMANDER_ADMISSION_DB;
        process.chdir(managedStage);
        assert.equal(durableAdmissionPath(), 'X:/MCP/state/desktop-commander-backend-admission.sqlite');
        process.chdir(originalCwd);
        process.env.DESKTOP_COMMANDER_ADMISSION_DB = db;
    }
    console.log(JSON.stringify({ passed: 15, cross_process_gate: true, frozen_rejection_before_dispatch: true,
        durable_uncertain_lease: true, restore_generation_guard: true, test_db: db }));
}

try {
    if (process.argv[2] === '--worker') await childRun(); else await test();
} finally {
    if (originalPath === undefined) delete process.env.DESKTOP_COMMANDER_ADMISSION_DB;
    else process.env.DESKTOP_COMMANDER_ADMISSION_DB = originalPath;
    process.chdir(originalCwd);
}
