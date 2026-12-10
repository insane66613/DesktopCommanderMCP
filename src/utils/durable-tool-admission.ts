import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const SCHEMA_VERSION = 1;
const SCOPE = 'desktop-commander-backend';
const INSTANCE = 'protected-tools-v1';
const MANAGED_ROOT = /^x:[\\/]mcp[\\/]releases[\\/]desktopcommander-/i;
const MANAGED_DATABASE = 'X:/MCP/state/desktop-commander-backend-admission.sqlite';

type SqliteStatement = { get(...args: unknown[]): Record<string, unknown> | undefined; run(...args: unknown[]): { changes: number | bigint } };
type SqliteDatabase = { exec(sql: string): void; prepare(sql: string): SqliteStatement; close(): void };
const require = createRequire(import.meta.url);

export class DurableAdmissionError extends Error {
    constructor(message: string) { super(message); this.name = 'DurableAdmissionError'; }
}

export class AdmissionFrozenError extends DurableAdmissionError {
    constructor() { super('Maintenance admission frozen; protected operation not started'); this.name = 'AdmissionFrozenError'; }
}

function sqlite(file: string): SqliteDatabase {
    const nodeSqlite = require('node:sqlite');
    if (!nodeSqlite?.DatabaseSync) throw new DurableAdmissionError('Node SQLite is unavailable');
    return new nodeSqlite.DatabaseSync(file, { readOnly: false, timeout: 250 }) as SqliteDatabase;
}

function assertRegularPath(file: string): { real: string; dev: bigint; ino: bigint } {
    if (!path.isAbsolute(file) || !existsSync(file)) throw new DurableAdmissionError('Admission database missing or not absolute');
    const resolved = path.resolve(file);
    for (let p = resolved; ; p = path.dirname(p)) {
        if (lstatSync(p).isSymbolicLink()) throw new DurableAdmissionError('Admission path contains a link');
        if (path.dirname(p) === p) break;
    }
    const real = realpathSync.native(resolved);
    if (path.normalize(real).toLowerCase() !== resolved.toLowerCase()) throw new DurableAdmissionError('Admission path resolves to an alias');
    const stat = statSync(resolved, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n) throw new DurableAdmissionError('Admission file identity is unsafe');
    return { real, dev: stat.dev, ino: stat.ino };
}

export function durableAdmissionPath(): string | undefined {
    const explicit = process.env.DESKTOP_COMMANDER_ADMISSION_DB;
    if (explicit !== undefined) {
        if (!explicit || !path.isAbsolute(explicit)) throw new DurableAdmissionError('Invalid configured admission path');
        return explicit;
    }
    return process.platform === 'win32' && MANAGED_ROOT.test(process.cwd()) ? MANAGED_DATABASE : undefined;
}

class BackendAdmissionGate {
    private readonly db: SqliteDatabase;
    private readonly identity: { real: string; dev: bigint; ino: bigint };
    constructor(private readonly file: string) {
        this.identity = assertRegularPath(file);
        this.db = sqlite(file);
        this.db.exec('PRAGMA synchronous=FULL');
        this.db.exec('PRAGMA foreign_keys=ON');
        this.transaction(() => this.validate());
    }
    private identityCheck(): void {
        const next = assertRegularPath(this.file);
        if (next.real !== this.identity.real || next.dev !== this.identity.dev || next.ino !== this.identity.ino) {
            throw new DurableAdmissionError('Admission database identity changed');
        }
    }
    private validate(): { generation: string; state: string } {
        const row = this.db.prepare('SELECT version,scope,instance,generation,state FROM gate WHERE singleton=1').get();
        if (!row || row.version !== SCHEMA_VERSION || row.scope !== SCOPE || row.instance !== INSTANCE ||
            typeof row.generation !== 'string' || !/^[a-f0-9]{32}$/.test(row.generation) ||
            (row.state !== 'open' && row.state !== 'frozen')) {
            throw new DurableAdmissionError('Admission database scope or schema mismatch');
        }
        return { generation: row.generation, state: row.state as string };
    }
    private transaction<T>(fn: () => T): T {
        this.identityCheck();
        this.db.exec('BEGIN IMMEDIATE');
        try { const value = fn(); this.db.exec('COMMIT'); return value; }
        catch (error) { try { this.db.exec('ROLLBACK'); } catch { /* prior failure remains */ } throw error; }
    }
    admit(): string {
        return this.transaction(() => {
            const row = this.validate();
            if (row.state !== 'open') throw new AdmissionFrozenError();
            const id = randomUUID();
            const result = this.db.prepare("INSERT INTO leases (request_id,generation,status) VALUES (?,?,'admitted')").run(id, row.generation);
            if (Number(result.changes) !== 1) throw new DurableAdmissionError('Unable to persist admission');
            return id;
        });
    }
    finish(id: string, certain: boolean): void {
        this.transaction(() => {
            this.validate();
            const result = certain ?
                this.db.prepare("DELETE FROM leases WHERE request_id=? AND status='admitted'").run(id) :
                this.db.prepare("UPDATE leases SET status='uncertain' WHERE request_id=? AND status='admitted'").run(id);
            if (Number(result.changes) !== 1) throw new DurableAdmissionError('Operation outcome lease not reconciled');
        });
    }
}

let backendGate: BackendAdmissionGate | undefined;
let backendGatePath: string | undefined;
export async function withDurableToolAdmission<T extends { isError?: boolean }>(
    operation: () => Promise<T>, signal?: AbortSignal,
): Promise<T> {
    const file = durableAdmissionPath();
    if (!file) {
        if (backendGate) throw new DurableAdmissionError('Admission configuration removed during process lifetime');
        return operation();
    }
    if (backendGate && backendGatePath !== file) throw new DurableAdmissionError('Admission database path changed');
    const gate = backendGate ?? (backendGate = new BackendAdmissionGate(file));
    backendGatePath = file;
    const id = gate.admit();
    let certain = false;
    try {
        const result = await operation();
        certain = result !== undefined && signal?.aborted !== true;
        return result;
    } finally {
        gate.finish(id, certain);
    }
}

export const BACKEND_ADMISSION_SCHEMA = Object.freeze({ version: SCHEMA_VERSION, scope: SCOPE, instance: INSTANCE });
