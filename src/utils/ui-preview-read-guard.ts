import type { Mode } from './performance-regulators.js';
export interface UiPreviewReadGuardOptions {
    mode?: Mode;
    burstLimit?: number;
    burstWindowMs?: number;
    quietPeriodMs?: number;
    now?: () => number;
}

export interface UiPreviewReadDecision {
    allowed: boolean;
    retryAfterMs?: number;
    tripped?: boolean;
    wouldSuppress?: boolean;
}

const DEFAULT_BURST_LIMIT = 4;
const DEFAULT_BURST_WINDOW_MS = 1250;
const DEFAULT_QUIET_PERIOD_MS = 1500;

export function isUiPreviewReadCall(name: string, args: unknown): boolean {
    return (
        name === 'read_file'
        && typeof args === 'object'
        && args !== null
        && (args as { origin?: unknown }).origin === 'ui'
    );
}

/**
 * Bounds stale/replayed file-preview hydration without throttling model-facing
 * reads. A normal preview can burst a few reads, but once the burst limit is
 * exceeded the circuit remains open until UI read traffic has been quiet for
 * the configured period. Requests received while open extend that quiet period,
 * so a 250 ms replay storm cannot repeatedly re-arm itself.
 */
export class UiPreviewReadCircuitBreaker {
    private burstLimit: number;
    private burstWindowMs: number;
    private quietPeriodMs: number;
    private mode: Mode;
    private readonly now: () => number;
    private recentAllowedAt: number[] = [];
    private blockedUntil = 0;
    private counters = { evaluated: 0, admitted: 0, suppressed: 0, monitorWouldSuppress: 0, disabledBypass: 0 };

    constructor(options: UiPreviewReadGuardOptions = {}) {
        this.burstLimit = options.burstLimit ?? DEFAULT_BURST_LIMIT;
        this.burstWindowMs = options.burstWindowMs ?? DEFAULT_BURST_WINDOW_MS;
        this.quietPeriodMs = options.quietPeriodMs ?? DEFAULT_QUIET_PERIOD_MS;
        this.mode = options.mode ?? 'enforce';
        this.now = options.now ?? Date.now;
    }

    configure(options: Omit<UiPreviewReadGuardOptions, 'now'>): void {
        const mode = options.mode ?? 'enforce';
        const limit = options.burstLimit ?? DEFAULT_BURST_LIMIT;
        const windowMs = options.burstWindowMs ?? DEFAULT_BURST_WINDOW_MS;
        const quietMs = options.quietPeriodMs ?? DEFAULT_QUIET_PERIOD_MS;
        if (!['enforce', 'monitor', 'disabled'].includes(mode)
          || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000
          || !Number.isSafeInteger(windowMs) || windowMs < 1 || windowMs > 60000
          || !Number.isSafeInteger(quietMs) || quietMs < 0 || quietMs > 60000) {
            throw new RangeError('Invalid UI request-storm configuration');
        }
        if (mode === this.mode && limit === this.burstLimit &&
            windowMs === this.burstWindowMs && quietMs === this.quietPeriodMs) return;
        this.mode = mode;
        this.burstLimit = limit;
        this.burstWindowMs = windowMs;
        this.quietPeriodMs = quietMs;
        this.recentAllowedAt = [];
        this.blockedUntil = 0;
    }

    metrics() { return { ...this.counters }; }

    tryAcquire(): UiPreviewReadDecision {
        const now = this.now();
        this.counters.evaluated++;
        if (this.mode === 'disabled') {
            this.counters.admitted++;
            this.counters.disabledBypass++;
            return { allowed: true };
        }
        const reject = (tripped: boolean): UiPreviewReadDecision => {
            const monitoring = this.mode === 'monitor';
            if (monitoring) {
                this.counters.admitted++;
                this.counters.monitorWouldSuppress++;
            } else {
                this.counters.suppressed++;
            }
            return { allowed: monitoring, wouldSuppress: true, retryAfterMs: this.quietPeriodMs,
                     ...(tripped ? { tripped: true } : {}) };
        };
        if (now < this.blockedUntil) {
            this.blockedUntil = now + this.quietPeriodMs;
            return reject(false);
        }
        this.recentAllowedAt = this.recentAllowedAt.filter(t => now - t < this.burstWindowMs);
        if (this.recentAllowedAt.length >= this.burstLimit) {
            this.recentAllowedAt = [];
            this.blockedUntil = now + this.quietPeriodMs;
            return reject(true);
        }
        this.recentAllowedAt.push(now);
        this.counters.admitted++;
        return { allowed: true };
    }
}
export const uiPreviewReadCircuitBreaker = new UiPreviewReadCircuitBreaker();
