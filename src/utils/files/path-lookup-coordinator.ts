import path from 'node:path';

/**
 * Prevent one stalled folder from exhausting all lookup slots. Native fs
 * operations cannot be cancelled by a Promise timeout, so slots remain held
 * until the actual operation settles, even after its caller has timed out.
 */
export interface LookupCoordinatorOptions {
    timeoutMs: number;
    queueTimeoutMs?: number;
    poolSize?: number;
    maxQueued?: number;
    maxQueuedPerFolder?: number;
    /** Explicit Windows case-sensitive directories; compare names exactly beneath them. */
    caseSensitiveRoots?: string[];
    onTimeout?: (requestedPath: string) => void | Promise<void>;
}

type LookupTask = {
    key: string;
    folder: string;
    work: () => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    queueTimer?: ReturnType<typeof setTimeout>;
    queueDeadline: number;
};

function lookupKey(value: string, caseSensitiveRoots: readonly string[]): string {
    const normalized = path.normalize(path.resolve(value));
    const key = normalized === path.parse(normalized).root
        ? normalized
        : normalized.replace(/[\\/]$/, '');
    if (process.platform !== 'win32') return key;
    const folded = key.toLowerCase();
    const match = caseSensitiveRoots.find(root =>
        folded === root || folded.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
    // Fold the configured ancestor (drive/share spelling included), while
    // preserving case *within* that tree. Actual operations use raw paths.
    return match ? match + key.slice(match.length) : folded;
}

function timeoutError(p: string, waiting: boolean): Error {
    const error = new Error(`Path validation failed for path: ${p} (${waiting ? 'queue wait' : 'filesystem lookup'} timed out)`);
    return Object.assign(error, { code: 'ETIMEDOUT' });
}
function normalizeLookupError(error: unknown): Error {
    if (error instanceof Error) return error;
    try { return new Error(String(error)); }
    catch { return new Error('Path lookup failed with an unstringifiable rejection'); }
}

export class FolderLookupCoordinator {
    readonly globalLimit: number;
    readonly perFolderLimit: number;
    private readonly recoveryLimit: number;
    readonly maxQueued: number;
    readonly maxQueuedPerFolder: number;
    private readonly timeoutMs: number;
    private readonly queueTimeoutMs: number;
    private readonly onTimeout?: (requestedPath: string) => void | Promise<void>;
    private readonly caseSensitiveRoots: readonly string[];
    private readonly queued: LookupTask[] = [];
    private readonly activeRoots = new Set<string>();
    private readonly activeByFolder = new Map<string, number>();
    private readonly stalled = new Map<string, number>();
    private active = 0;
    private timedOutActive = 0;

    constructor(options: LookupCoordinatorOptions) {
        const raw = options.poolSize ?? Number(process.env.UV_THREADPOOL_SIZE ?? 4);
        const poolSize = Number.isSafeInteger(raw) && raw > 0 ? raw : 4;
        this.globalLimit = Math.max(1, poolSize - 1);
        // If ordinary slots are held by timed-out native work, allow one
        // additional recovery lookup on pools larger than two threads.
        // This is an opportunistic lane, not guaranteed native isolation.
        this.recoveryLimit = poolSize > 2 ? poolSize : this.globalLimit;
        // Preserve one normal slot for a different folder whenever possible.
        // A timed-out native task still retains its slot until actual settlement.
        this.perFolderLimit = Math.min(4, Math.max(1, this.globalLimit - 1));
        this.maxQueued = options.maxQueued ?? 128;
        this.maxQueuedPerFolder = options.maxQueuedPerFolder ?? 16;
        const configuredRoots = options.caseSensitiveRoots ??
            (process.env.DESKCOMMAND_CASE_SENSITIVE_ROOTS ?? '').split(';').filter(Boolean);
        this.caseSensitiveRoots = configuredRoots.map(root => lookupKey(root, []));
        // Node.js timers cannot represent delays above a signed 32-bit value.
        const maxTimerMs = 2_147_483_647;
        if (!Number.isInteger(this.maxQueued) || this.maxQueued < 1 ||
            !Number.isInteger(this.maxQueuedPerFolder) || this.maxQueuedPerFolder < 1 ||
            !Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > maxTimerMs ||
            !Number.isFinite(options.queueTimeoutMs ?? options.timeoutMs) ||
            (options.queueTimeoutMs ?? options.timeoutMs) <= 0 ||
            (options.queueTimeoutMs ?? options.timeoutMs) > maxTimerMs) {
            throw new Error('Invalid lookup scheduling limits');
        }
        this.timeoutMs = options.timeoutMs;
        this.queueTimeoutMs = options.queueTimeoutMs ?? options.timeoutMs;
        this.onTimeout = options.onTimeout;
    }

    private key(value: string): string {
        return lookupKey(value, this.caseSensitiveRoots);
    }

    private isStalled(key: string): boolean {
        for (const stopped of this.stalled.keys()) {
            if (key === stopped) return true;
            // A stalled root blocks only that root's own exact-key lookups.
            // Treating it as a prefix would disable every healthy descendant.
            if (stopped !== path.parse(stopped).root &&
                key.startsWith(stopped.endsWith(path.sep) ? stopped : stopped + path.sep)) {
                return true;
            }
        }
        return false;
    }
    run<T>(requestedPath: string, work: () => Promise<T>): Promise<T> {
        const key = this.key(requestedPath);
        if (this.isStalled(key)) {
            return Promise.reject(timeoutError(requestedPath, false));
        }
        const folder = this.key(path.dirname(key));
        // A single stalled folder cannot consume every global waiting slot.
        if (this.queued.length >= this.maxQueued ||
            this.queued.filter(task => task.folder === folder).length >= this.maxQueuedPerFolder) {
            return Promise.reject(Object.assign(
                new Error('Path validation queue full; retry after pending lookups complete'),
                { code: 'EBUSY' }
            ));
        }
        return new Promise<T>((resolve, reject) => {
            const task: LookupTask = {
                key, folder, work,
                queueDeadline: Date.now() + this.queueTimeoutMs,
                resolve: value => resolve(value as T), reject
            };
            task.queueTimer = setTimeout(() => {
                const index = this.queued.indexOf(task);
                if (index < 0) return;
                this.queued.splice(index, 1);
                this.notifyTimeout(requestedPath);
                reject(timeoutError(requestedPath, true));
                this.drain();
            }, this.queueTimeoutMs);
            this.queued.push(task);
            this.drain();
        });
    }

    private drain(): void {
        for (let index = 0; index < this.queued.length;) {
            const task = this.queued[index];
            if (Date.now() >= task.queueDeadline) {
                this.queued.splice(index, 1);
                clearTimeout(task.queueTimer);
                this.notifyTimeout(task.key);
                task.reject(timeoutError(task.key, true));
                continue;
            }
            if (this.isStalled(task.key)) {
                this.queued.splice(index, 1);
                clearTimeout(task.queueTimer);
                task.reject(timeoutError(task.key, false));
                continue;
            }
            // Keep scanning for already-stalled descendants, even with no
            // capacity left for new work. They must fail immediately.
            const limit = this.timedOutActive > 0 ? this.recoveryLimit : this.globalLimit;
            if (this.active >= limit) {
                index++;
                continue;
            }
            const folderActive = this.activeByFolder.get(task.folder) ?? 0;
            const root = task.key === path.parse(task.key).root;
            // A single native drive/share-root lookup may occupy the pool.
            // Duplicate roots must wait, then fail if that first lookup stalls.
            if (folderActive >= this.perFolderLimit ||
                (root && this.activeRoots.has(task.key))) {
                index++;
                continue;
            }
            this.queued.splice(index, 1);
            clearTimeout(task.queueTimer);
            this.start(task, folderActive);
        }
    }
    private notifyTimeout(requestedPath: string): void {
        // Observability must never break the scheduler's timeout bookkeeping.
        try {
            const result = this.onTimeout?.(requestedPath);
            if (result) void Promise.resolve(result).catch(() => { /* Best-effort telemetry. */ });
        } catch { /* Best-effort telemetry only. */ }
    }

    private start(task: LookupTask, folderActive: number): void {
        this.active++;
        if (task.key === path.parse(task.key).root) this.activeRoots.add(task.key);
        this.activeByFolder.set(task.folder, folderActive + 1);
        let callerSettled = false;
        let timedOut = false;
        const timer = setTimeout(() => {
            if (callerSettled) return;
            callerSettled = true;
            timedOut = true;
            this.timedOutActive++;
            // Record roots for exact-key rejection, but never quarantine
            // their descendants (see isStalled). The underlying OS work
            // retains its slot until actual completion.
            this.stalled.set(task.key, (this.stalled.get(task.key) ?? 0) + 1);
            this.notifyTimeout(task.key);
            task.reject(timeoutError(task.key, false));
            this.drain(); // Reject queued descendants without waiting for the OS.
        }, this.timeoutMs);
        // Attach handlers to the *real* operation. Do not release a lookup
        // slot when only the caller's timeout has fired.
        void Promise.resolve().then(task.work).then(
            value => {
                if (!callerSettled) {
                    callerSettled = true;
                    task.resolve(value);
                }
            },
            error => {
                if (!callerSettled) {
                    callerSettled = true;
                    task.reject(normalizeLookupError(error));
                }
            }
        ).finally(() => {
            clearTimeout(timer);
            this.active--;
            if (task.key === path.parse(task.key).root) this.activeRoots.delete(task.key);
            const left = (this.activeByFolder.get(task.folder) ?? 1) - 1;
            if (left > 0) this.activeByFolder.set(task.folder, left);
            else this.activeByFolder.delete(task.folder);
            if (timedOut) this.timedOutActive--;
            if (timedOut) {
                const outstanding = (this.stalled.get(task.key) ?? 1) - 1;
                if (outstanding > 0) this.stalled.set(task.key, outstanding);
                else this.stalled.delete(task.key);
            }
            this.drain();
        }).catch(error => {
            // A settlement handler or cleanup failure must not become an
            // unobserved rejection or leave a still-pending caller behind.
            if (!callerSettled) {
                callerSettled = true;
                task.reject(normalizeLookupError(error));
            }
        });
    }
}
