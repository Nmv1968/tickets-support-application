import ExcelJS from 'exceljs';
import { MAX_CELL_TEXT, MAX_COLUMNS, MAX_SHEET_ROWS, MAX_SHEET_TEXT, cellValue } from './sheet-cells';
import type { SheetRow } from './sheet-cells';

// The process that opens an .xlsx with ExcelJS: xlsx-rows.ts starts it, sends it the file, and may end it at any
// moment. Nothing else runs in it, and nothing imports this file but its types.

/** What this process answers: the rows of the first sheet, or why there are none. */
export type XlsxAnswer = { rows: SheetRow[] } | { refused: 'unreadable' | 'noSheets' | 'tooManyRows' | 'tooMuchText' };

async function read(file: Uint8Array): Promise<XlsxAnswer> {
  const workbook = new ExcelJS.Workbook();
  try {
    // The lists of a sheet to choose from say nothing to the import, and ExcelJS keeps one entry per cell
    // of theirs: a million for a whole column.
    await workbook.xlsx.load(file as unknown as Parameters<typeof workbook.xlsx.load>[0], { ignoreNodes: ['dataValidations'] });
  } catch {
    return { refused: 'unreadable' };
  }
  if (!workbook.worksheets.length) return { refused: 'noSheets' };

  const rows: SheetRow[] = [];
  let text = 0;
  workbook.worksheets[0].eachRow({ includeEmpty: false }, (row, number) => {
    if (rows.length === MAX_SHEET_ROWS || text > MAX_SHEET_TEXT) return;
    // ExcelJS row values are 1-based and sparse.
    const cells = Array.from((row.values as unknown[]).slice(1, MAX_COLUMNS + 1), (cell) => {
      const value = cellValue(cell);
      if (typeof value !== 'string') return value;
      text += Math.min(value.length, MAX_CELL_TEXT);
      return value.slice(0, MAX_CELL_TEXT);
    });
    rows.push({ number, cells });
  });
  if (rows.length === MAX_SHEET_ROWS) return { refused: 'tooManyRows' };
  return text > MAX_SHEET_TEXT ? { refused: 'tooMuchText' } : { rows };
}

process.once('message', (file: Uint8Array) => {
  void read(file).then((answer) => process.send?.(answer));
});
