#!/usr/bin/env node
// Offline owner-only release control. No MCP/network listener or live service mutation.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, openSync, closeSync, realpathSync, statSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { BACKEND_ADMISSION_SCHEMA as schema } from '../dist/utils/durable-tool-admission.js';

const [action, dbFile, proofPath] = process.argv.slice(2);
const allowed = new Set(['create', 'status', 'freeze', 'proof', 'verify', 'thaw']);
function fail(message) { throw new Error('Admission operation refused: ' + message); }
function inspect() {
    if (!dbFile || !path.isAbsolute(dbFile) || !existsSync(dbFile)) fail('Missing or unsafe database');
    const resolved = path.resolve(dbFile);
    for (let p = resolved; ; p = path.dirname(p)) {
        if (lstatSync(p).isSymbolicLink()) fail('Linked database path');
        if (path.dirname(p) === p) break;
    }
    if (realpathSync.native(resolved).toLowerCase() !== resolved.toLowerCase()) fail('Path alias');
    const st = statSync(resolved, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.ino === 0n) fail('Unsafe database identity');
}
function transaction(db, fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
}
function readState(db) {
    const row = db.prepare('SELECT version,scope,instance,generation,state FROM gate WHERE singleton=1').get();
    if (!row || row.version !== schema.version || row.scope !== schema.scope || row.instance !== schema.instance ||
        !/^[a-f0-9]{32}$/.test(String(row.generation)) || !['open', 'frozen'].includes(row.state)) {
        fail('Unexpected scope, schema or generation');
    }
    const counts = db.prepare("SELECT count(*) AS leases, count(CASE WHEN status='uncertain' THEN 1 END) AS uncertain FROM leases").get();
    return { scope: row.scope, instance: row.instance, generation: row.generation,
        state: row.state, lease_count: counts.leases, uncertain_count: counts.uncertain };
}
function matches(provided, state) {
    return provided && Object.keys(provided).length === Object.keys(state).length &&
        Object.keys(state).every(key => Object.hasOwn(provided, key) && provided[key] === state[key]);
}
function main() {
    if (!allowed.has(action) || !dbFile || !path.isAbsolute(dbFile)) fail('Expected action and absolute database path');
    if ((action === 'verify' || action === 'thaw') !== Boolean(proofPath)) fail('Proof file required only for verify/thaw');
    let db;
    try {
        if (action === 'create') {
            if (existsSync(dbFile)) fail('Existing database, no overwrite');
            const handle = openSync(dbFile, 'wx', 0o600);
            closeSync(handle);
        }
        inspect();
        db = new DatabaseSync(dbFile, { readOnly: false, timeout: 250 });
        db.exec('PRAGMA synchronous=FULL');
        if (action === 'create') {
            db.exec('PRAGMA journal_mode=WAL');
            transaction(db, () => {
                db.exec("CREATE TABLE gate (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, scope TEXT NOT NULL, instance TEXT NOT NULL, generation TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('open','frozen')))");
                db.exec("CREATE TABLE leases (request_id TEXT PRIMARY KEY, generation TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('admitted','uncertain')))");
                db.prepare('INSERT INTO gate VALUES (1,?,?,?,?,?)').run(schema.version, schema.scope, schema.instance, randomUUID().replaceAll('-', ''), 'open');
            });
        }
        const result = transaction(db, () => {
            const state = readState(db);
            if (action === 'freeze') {
                if (state.state !== 'open') fail('Already frozen, inspect existing generation');
                const generation = randomUUID().replaceAll('-', '');
                db.prepare("UPDATE gate SET generation=?, state='frozen' WHERE singleton=1").run(generation);
                return readState(db);
            }
            if (action === 'proof') {
                if (state.state !== 'frozen' || state.lease_count !== 0) fail('Unresolved tool requests block proof');
                return state;
            }
            if (action === 'verify' || action === 'thaw') {
                if (!proofPath || !path.isAbsolute(proofPath) || !existsSync(proofPath)) fail('Untrusted proof path');
                const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
                if (!matches(proof, state) || state.state !== 'frozen' || state.lease_count !== 0) fail('Stale or uncertain proof');
                if (action === 'thaw') {
                    db.prepare("UPDATE gate SET generation=?, state='open' WHERE singleton=1").run(randomUUID().replaceAll('-', ''));
                    return readState(db);
                }
                return { ...state, verified: true };
            }
            return state;
        });
        process.stdout.write(JSON.stringify(result) + '\n');
    } finally { db?.close(); }
}
try { main(); } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
}
