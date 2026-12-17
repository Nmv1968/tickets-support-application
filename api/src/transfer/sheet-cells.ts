import { types } from 'node:util';

// What both sides of the reading of a sheet share: the API (sheet-reading.ts) and the process that opens the
// Excel files (xlsx-process.ts), which loads nothing else of the API.

/** A row of the sheet, with the number it has there: it is how a person finds it again. */
export interface SheetRow {
  number: number;
  cells: unknown[];
}

/**
 * Rows a sheet may have below its headers, blank ones included. The cases of a sheet are stored in
 * one transaction, and a transaction needs a time limit; the size of the file is no bound for it:
 * the 20 MB the upload admits hold a million short rows of CSV. It is as many cases as an export to
 * Excel carries (`XLSX_EXPORT_LIMIT`), so a whole export can be imported back.
 */
export const MAX_IMPORT_ROWS = 20_000;

/** Rows at the top of a sheet where the import looks for its headers. */
export const HEADER_ROWS = 21;

/**
 * Rows of a sheet the import reads at most: the headers as far down as they may be, the rows it
 * imports, and one more. With them it knows the file has too many; reading on would only take
 * memory, and a CSV of 20 MB made of empty lines has twenty million rows.
 */
export const MAX_SHEET_ROWS = HEADER_ROWS + MAX_IMPORT_ROWS + 1;

/** The 400 of a sheet with that many. */
export const TOO_MANY_ROWS = `El archivo tiene más de ${MAX_IMPORT_ROWS} filas debajo de los encabezados y se pueden importar hasta ${MAX_IMPORT_ROWS} a la vez. Divídelo en varios archivos.`;

/** Columns of a sheet the import reads: the rest are left out. Its own export has 18. */
export const MAX_COLUMNS = 256;

/** Characters of a cell the import reads, the most Excel lets one have. A description keeps `TEXT_MAX` of them. */
export const MAX_CELL_TEXT = 32_767;

/**
 * What the texts of a sheet may add up to. A CSV never gets there, and an .xlsx only by repeating the same
 * long text in many rows: it keeps each text once, so a file of a few KB can say gigabytes.
 */
export const MAX_SHEET_TEXT = 50_000_000;

/** Whether a cell holds a date. Not `instanceof`: the ones of an .xlsx come as copies, and in the tests those have another `Date`. */
export const isDate = (value: unknown): value is Date => types.isDate(value);

/** Flattens the shapes ExcelJS uses for a cell value. */
export function cellValue(value: unknown): string | number | Date | null {
  if (value === null || value === undefined) return null;
  if (isDate(value) || typeof value === 'number') return value;
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    const cell = value as { richText?: { text: string }[]; text?: unknown; result?: unknown; error?: unknown };
    if (cell.richText)
      return cell.richText
        .map((part) => part.text)
        .join('')
        .trim();
    if (cell.result !== undefined) return cellValue(cell.result);
    if (cell.text !== undefined) return cellValue(cell.text);
  }
  return null;
}
