import * as mod from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { writeFileSync } from 'node:fs';

if (!isMainThread && typeof mod.registerHooks === 'function' && process.env.DC_EXCEL_STALL_MARKER) {
    mod.registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specifier === 'exceljs') {
                let first = false;
                try {
                    writeFileSync(process.env.DC_EXCEL_STALL_MARKER, 'held', { flag: 'wx' });
                    first = true;
                } catch (error) {
                    if (error.code !== 'EEXIST') throw error;
                }
                if (first) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6500);
            }
            return nextResolve(specifier, context);
        }
    });
}
