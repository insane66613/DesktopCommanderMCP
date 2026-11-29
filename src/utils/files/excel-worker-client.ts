import { Worker } from 'node:worker_threads';
import { getAsset, isSea } from 'node:sea';
type ExcelOperation = 'read' | 'write' | 'editRange' | 'getInfo' | 'search';
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type State = { worker: Worker; ready: Promise<void>; pending: Map<number, Pending>; next: number; failed: boolean; stop: (error: Error) => void };
let active: State | undefined;
let retiring: Promise<number> | undefined;
let reserved = 0;
const STARTUP_MS = 4000;
const MAX_REQUESTS = 16;
// A bounded, configurable admission deadline also covers stalls after worker readiness.
const configuredOperationMs = Number(process.env.DESKTOP_COMMANDER_EXCEL_OPERATION_TIMEOUT_MS);
const OPERATION_MS = Number.isInteger(configuredOperationMs) && configuredOperationMs >= 250 && configuredOperationMs <= 600000
    ? configuredOperationMs : 120000;

function retire(worker: Worker): void {
    const termination = worker.terminate();
    retiring = termination;
    void termination.then(() => { if (retiring === termination) retiring = undefined; },
        () => { /* Do not replace a worker whose termination could not be confirmed. */ });
}

function createWorker(): State {
    // SEA embeds the separately bundled worker; never evaluate caller-supplied code.
    const worker = isSea()
        ? new Worker(getAsset('excel-worker.cjs', 'utf8'), { eval: true })
        : new Worker(new URL('./excel-worker.js', import.meta.url));
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const state: State = { worker, ready: new Promise<void>((resolve, reject) => {
        resolveReady = resolve; rejectReady = reject;
    }), pending: new Map(), next: 0, failed: false,
        stop: error => { fail(error); retire(worker); } };
    let ready = false;
    const timer = setTimeout(() => {
        fail(new Error('Excel worker did not initialize within 4000ms; no file operation was started. Retry shortly.'));
        retire(worker);
    }, STARTUP_MS);
    function fail(error: Error) {
        if (state.failed) return;
        state.failed = true;
        clearTimeout(timer);
        if (active === state) active = undefined;
        rejectReady(error);
        for (const request of state.pending.values()) {
            clearTimeout(request.timer);
            request.reject(error);
        }
        state.pending.clear();
    }
    const onFailure = (error: Error) => { if (!state.failed) { fail(error); retire(worker); } };
    worker.on('error', onFailure);
    worker.on('messageerror', onFailure);
    worker.on('exit', code => fail(new Error(`Excel worker exited (${code}); any admitted write has an uncertain outcome.`)));
    worker.on('message', message => {
        if (state.failed) return;
        if (message.type === 'ready') {
            if (!ready) { ready = true; clearTimeout(timer); resolveReady(); }
            return;
        }
        if (message.type === 'startup-error') {
            fail(new Error(message.message));
            retire(worker);
            return;
        }
        const pending = state.pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        state.pending.delete(message.id);
        if (message.type === 'result') pending.resolve(message.value);
        else {
            const error = Object.assign(new Error(message.message), { code: message.code });
            pending.reject(error);
        }
        if (!state.pending.size) worker.unref();
    });
    return state;
}

export async function runExcelOperation<T>(operation: ExcelOperation, args: unknown[]): Promise<T> {
    if (reserved >= MAX_REQUESTS) throw new Error('Excel worker is busy; no file operation was started. Retry shortly.');
    reserved++;
    try {
        if (retiring) {
            let timer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([retiring, new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Previous Excel worker is still stopping; no file operation was started.')), STARTUP_MS);
                })]);
            } finally { if (timer) clearTimeout(timer); }
        }
        const state = active ?? (active = createWorker());
        await state.ready;
        if (state.failed) throw new Error('Excel worker stopped before the file operation was dispatched.');
        return await new Promise<T>((resolve, reject) => {
        const id = ++state.next;
        state.worker.ref();
        const timer = setTimeout(() => {
            state.stop(new Error(`Excel worker operation exceeded ${OPERATION_MS}ms after dispatch; any admitted write has an uncertain outcome. No automatic retry.`));
        }, OPERATION_MS);
        state.pending.set(id, { resolve, reject, timer });
        try { state.worker.postMessage({ id, operation, args }); }
        catch (error) {
            clearTimeout(timer);
            state.pending.delete(id);
            if (!state.pending.size) state.worker.unref();
            reject(error);
        }
        });
    } finally { reserved--; }
}
