import { Worker } from 'node:worker_threads';
import { getAsset, isSea } from 'node:sea';

type ExcelOperation = 'read' | 'write' | 'editRange' | 'getInfo' | 'search';
type Request = {
    operation: ExcelOperation;
    args: unknown[];
    resolve: (value: any) => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
    timer?: NodeJS.Timeout;
    queueTimer?: NodeJS.Timeout;
    dispatched?: boolean;
    id?: number;
    settled: boolean;
};
type State = {
    worker: Worker;
    ready: Promise<void>;
    rejectReady: (error: Error) => void;
    startupTimer?: NodeJS.Timeout;
    inFlight?: Request;
    failed: boolean;
    next: number;
};

const STARTUP_MS = 4000;
const MAX_REQUESTS = 16;
const configuredMs = Number(process.env.DESKTOP_COMMANDER_EXCEL_OPERATION_TIMEOUT_MS);
const OPERATION_MS = Number.isInteger(configuredMs) && configuredMs >= 250 && configuredMs <= 600000
    ? configuredMs : 120000;
const configuredQueueMs = Number(process.env.DESKTOP_COMMANDER_EXCEL_QUEUE_WAIT_TIMEOUT_MS);
const QUEUE_WAIT_MS = Number.isInteger(configuredQueueMs) && configuredQueueMs >= 250 && configuredQueueMs <= 600000
    ? configuredQueueMs : OPERATION_MS;
let active: State | undefined;
let retiring: Promise<number> | undefined;
let terminationError: Error | undefined;
let queue: Request[] = [];
let reserved = 0;
let pumping = false;

function asError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value));
}
function abortError(): Error {
    return Object.assign(new Error('Excel read aborted; no automatic retry.'), { name: 'AbortError' });
}
function settle(request: Request, error?: Error, result?: unknown): void {
    if (request.settled) return;
    request.settled = true;
    if (request.timer) clearTimeout(request.timer);
    if (request.queueTimer) clearTimeout(request.queueTimer);
    if (request.signal && request.onAbort) request.signal.removeEventListener('abort', request.onAbort);
    reserved--;
    if (error) request.reject(error);
    else request.resolve(result);
}
function unrefIfIdle(): void {
    if (active && !active.failed && !active.inFlight && !queue.length) active.worker.unref();
}
function rejectQueued(error: Error): void {
    const waiting = queue;
    queue = [];
    for (const request of waiting) settle(request, error);
}
function retire(state: State, error: Error, preserveUndispatched = false): void {
    if (state.failed) return;
    state.failed = true;
    clearTimeout(state.startupTimer);
    if (active === state) active = undefined;
    state.rejectReady(error);
    if (state.inFlight) {
        settle(state.inFlight, error);
        state.inFlight = undefined;
    }
    if (!preserveUndispatched) rejectQueued(error);
    const termination = state.worker.terminate();
    retiring = termination;
    void termination.then(() => {
        if (retiring === termination) retiring = undefined;
        schedulePump();
    }, reason => {
        terminationError = new Error('Excel worker termination could not be confirmed; refusing replacement: ' + asError(reason).message);
        if (retiring === termination) retiring = undefined;
        rejectQueued(terminationError);
    });
}
function createWorker(): State {
    const worker = isSea()
        ? new Worker(getAsset('excel-worker.cjs', 'utf8'), { eval: true })
        : new Worker(new URL('./excel-worker.js', import.meta.url));
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
    });
    // A cancellation may reject readiness before the dispatcher is awaiting it.
    void ready.catch(() => {});
    const state: State = {
        worker, ready, rejectReady, next: 0, failed: false,
    };
    state.startupTimer = setTimeout(() => {
        retire(state, new Error('Excel worker did not initialize within 4000ms; no file operation was started. Retry shortly.'));
    }, STARTUP_MS);
    worker.on('error', error => retire(state, asError(error)));
    worker.on('messageerror', error => retire(state, asError(error)));
    worker.on('exit', code => {
        if (state.failed) return;
        state.failed = true;
        clearTimeout(state.startupTimer);
        if (active === state) active = undefined;
        const error = new Error('Excel worker exited (' + code + '); any dispatched write has an uncertain outcome.');
        state.rejectReady(error);
        if (state.inFlight) {
            settle(state.inFlight, error);
            state.inFlight = undefined;
        }
        rejectQueued(error);
        schedulePump();
    });
    worker.on('message', message => {
        if (state.failed) return;
        if (message.type === 'ready') {
            clearTimeout(state.startupTimer);
            resolveReady();
            return;
        }
        if (message.type === 'startup-error') {
            retire(state, new Error(message.message));
            return;
        }
        const running = state.inFlight;
        if (!running || running.id !== message.id) return;
        state.inFlight = undefined;
        if (message.type === 'result') settle(running, undefined, message.value);
        else settle(running, Object.assign(new Error(message.message), { code: message.code }));
        if (!queue.length) state.worker.unref();
        schedulePump();
    });
    return state;
}

async function pump(): Promise<void> {
    if (!queue.length || active?.inFlight) return;
    if (terminationError) { rejectQueued(terminationError); return; }
    if (retiring) {
        let timer: NodeJS.Timeout | undefined;
        try {
            await Promise.race([retiring, new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(
                    'Previous Excel worker is still stopping; no queued file operation was started.'
                )), STARTUP_MS);
            })]);
        } catch (error) { rejectQueued(asError(error)); return; }
        finally { if (timer) clearTimeout(timer); }
    }
    if (!queue.length || active?.inFlight) return;
    if (terminationError) { rejectQueued(terminationError); return; }
    let state: State;
    try { state = active ?? (active = createWorker()); }
    catch (error) { rejectQueued(asError(error)); return; }
    const request = queue.shift();
    if (!request || request.settled) return;
    state.inFlight = request;
    try { await state.ready; }
    catch (error) { if (!request.settled) settle(request, asError(error)); return; }
    if (request.settled || state.failed || state.inFlight !== request) return;
    if (request.signal?.aborted) { cancelRequest(request); return; }
    request.id = ++state.next;
    request.dispatched = true;
    if (request.queueTimer) { clearTimeout(request.queueTimer); request.queueTimer = undefined; }
    state.worker.ref();
    request.timer = setTimeout(() => {
        retire(state, new Error('Excel worker operation exceeded ' + OPERATION_MS +
            'ms after dispatch; any dispatched write has an uncertain outcome. No automatic retry.'));
    }, OPERATION_MS);
    try {
        state.worker.postMessage({ id: request.id, operation: request.operation, args: request.args });
    } catch (error) {
        settle(request, asError(error));
        state.inFlight = undefined;
        if (!queue.length) state.worker.unref();
        schedulePump();
    }
}
function schedulePump(): void {
    if (pumping) return;
    pumping = true;
    queueMicrotask(() => {
        void pump().catch(error => rejectQueued(asError(error))).finally(() => {
            pumping = false;
            if (queue.length && !active?.inFlight) schedulePump();
        });
    });
}
function cancelRequest(request: Request): void {
    if (request.settled) return;
    if (active?.inFlight === request) {
        // Only a read carries a signal. With one dispatched operation at a time,
        // terminating it cannot interrupt an unrelated write. Unsent work survives.
        retire(active, abortError(), true);
        return;
    }
    const index = queue.indexOf(request);
    if (index !== -1) queue.splice(index, 1);
    settle(request, abortError());
    unrefIfIdle();
}

export function runExcelOperation<T>(
    operation: ExcelOperation,
    args: unknown[],
    options?: { signal?: AbortSignal }
): Promise<T> {
    if (options?.signal && operation !== 'read') {
        return Promise.reject(new Error('Cancellation is only supported for Excel reads; writes must not be interrupted by a caller signal.'));
    }
    if (options?.signal?.aborted) return Promise.reject(abortError());
    if (reserved >= MAX_REQUESTS) {
        return Promise.reject(new Error('Excel worker is busy; no file operation was started. Retry shortly.'));
    }
    reserved++;
    return new Promise<T>((resolve, reject) => {
        const request: Request = {
            operation, args, resolve, reject, signal: options?.signal, settled: false,
        };
        queue.push(request);
        request.queueTimer = setTimeout(() => {
            if (request.settled || request.dispatched) return;
            const error = new Error('Excel worker queue wait exceeded ' + QUEUE_WAIT_MS +
                'ms; no file operation was started. Retry shortly.');
            if (active?.inFlight === request) retire(active, error, true);
            else {
                const position = queue.indexOf(request);
                if (position !== -1) queue.splice(position, 1);
                settle(request, error);
                unrefIfIdle();
            }
        }, QUEUE_WAIT_MS);
        if (request.signal) {
            request.onAbort = () => cancelRequest(request);
            request.signal.addEventListener('abort', request.onAbort, { once: true });
            if (request.signal.aborted) cancelRequest(request);
        }
        schedulePump();
    });
}
