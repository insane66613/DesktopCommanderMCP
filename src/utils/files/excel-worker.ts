import { parentPort } from 'node:worker_threads';
import { ExcelFileHandler, loadExcelJS } from './excel.js';
import type { SearchResult } from '../../search-manager.js';
const port = parentPort;
if (!port) throw new Error('Excel worker must run in a worker thread');
const handler = new ExcelFileHandler(true);

async function search(excelFiles: string[], searchTerm: string, ignoreCase: boolean, maxResults?: number): Promise<SearchResult[]> {
    const results: SearchResult[] = [];
    // ExcelJS, to search all sheets
    const ExcelJS = await loadExcelJS();

    for (const filePath of excelFiles) {
      if (maxResults && results.length >= maxResults) break;

      try {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(filePath);

        // Search ALL sheets in the workbook (row-wise for speed and cross-column matching)
        for (const worksheet of workbook.worksheets) {
          if (maxResults && results.length >= maxResults) break;

          const sheetName = worksheet.name;

          // Iterate through rows (faster than cell-by-cell)
          worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
            if (maxResults && results.length >= maxResults) return;

            // Build a concatenated string of all cell values in the row
            const rowValues: string[] = [];
            row.eachCell({ includeEmpty: false }, (cell) => {
              if (cell.value === null || cell.value === undefined) return;

              let cellStr: string;
              if (typeof cell.value === 'object') {
                if ('result' in cell.value) {
                  cellStr = String(cell.value.result ?? '');
                } else if ('richText' in cell.value) {
                  cellStr = (cell.value as any).richText.map((rt: any) => rt.text).join('');
                } else if ('text' in cell.value) {
                  cellStr = String((cell.value as any).text);
                } else {
                  cellStr = String(cell.value);
                }
              } else {
                cellStr = String(cell.value);
              }

              if (cellStr.trim()) {
                rowValues.push(cellStr);
              }
            });

            // Join all cell values with space for cross-column matching
            const rowText = rowValues.join(' ');

            const textToSearch = ignoreCase ? rowText.toLowerCase() : rowText;
            const matchIndex = textToSearch.indexOf(searchTerm);
            if (matchIndex !== -1) {
              const matchContext = getMatchContext(rowText, matchIndex, searchTerm.length);

              results.push({
                file: `${filePath}:${sheetName}!Row${rowNumber}`,
                line: rowNumber,
                match: matchContext,
                type: 'content'
              });
            }
          });
        }
      } catch (error) {
        // Skip files that can't be read (permission issues, corrupted, etc.)
        continue;
      }
    }

    return results;
}
function getMatchContext(text: string, matchStart: number, matchLength: number): string {
    const contextChars = 50; // chars before and after match
    const start = Math.max(0, matchStart - contextChars);
    const end = Math.min(text.length, matchStart + matchLength + contextChars);

    let context = text.substring(start, end);

    // Add ellipsis if truncated
    if (start > 0) context = '...' + context;
    if (end < text.length) context = context + '...';

    return context;
  }

async function main() {
    try { await loadExcelJS(); }
    catch (error) {
        port!.postMessage({type: 'startup-error', message: error instanceof Error ? error.message : String(error)});
        return;
    }
    // One workbook operation at a time. Concurrent read-modify-write append
    // calls must not all read the same old contents and overwrite each other.
    let operationTail: Promise<void> = Promise.resolve();
    port!.on('message', ({ id, operation, args }) => {
        const execute = async (): Promise<void> => {
        try {
            let value: unknown;
            switch (operation) {
                case 'read': value = await handler.read(args[0], args[1]); break;
                case 'write': value = await handler.write(args[0], args[1], args[2]); break;
                case 'editRange': value = await handler.editRange(args[0], args[1], args[2], args[3]); break;
                case 'getInfo': value = await handler.getInfo(args[0]); break;
                case 'search': value = await search(args[0], args[1], args[2], args[3]); break;
                default: throw new Error('Unknown Excel operation');
            }
            port!.postMessage({ type: 'result', id, value });
        } catch (error) {
            port!.postMessage({ type: 'error', id, message: error instanceof Error ? error.message : String(error), code: (error as NodeJS.ErrnoException)?.code });
        }
        };
        operationTail = operationTail.then(execute, execute);
    });
    port!.postMessage({type:'ready'});
}
void main();
