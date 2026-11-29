import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExcelFileHandler } from '../dist/utils/files/excel.js';

const temp = await mkdtemp(join(tmpdir(), 'dc-excel-write-order-'));
const file = join(temp, 'book.xlsx');
const excel = new ExcelFileHandler();
try {
    await excel.write(file, [['header']]);
    const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) => excel.write(file, [[String(i)]], 'append'))
    );
    assert.equal(results.length, 12);
    const read = await excel.read(file);
    const rows = JSON.parse(read.content.slice(read.content.indexOf('\n\n') + 2));
    const values = rows.flat().map(String);
    assert.equal(values.length, 13, 'concurrent appends must not silently overwrite rows');
    assert.equal(values.filter(v => v === 'header').length, 1);
    for (let i = 0; i < 12; i++) {
        assert.equal(values.filter(v => v === String(i)).length, 1, 'lost/duplicate append: ' + i);
    }
    console.log('PASS 12 concurrent append calls preserved all 12 unique rows');
} finally {
    await rm(temp, { recursive: true, force: true });
}
