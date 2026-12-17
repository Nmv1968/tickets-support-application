import { BadRequestException, Logger } from '@nestjs/common';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { MAX_CELL_TEXT, MAX_COLUMNS, MAX_SHEET_ROWS, TOO_MANY_ROWS } from './sheet-cells';
import { TOO_HEAVY_XLSX, xlsxRows } from './xlsx-rows';

/** An .xlsx as ExcelJS writes it, with what `fill` puts in its one sheet. */
async function xlsx(fill: (sheet: ExcelJS.Worksheet) => void): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Casos');
  sheet.addRow(['Empresa', 'Descripción']);
  sheet.addRow(['ACME', 'No imprime']);
  fill(sheet);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** The same file with `changed` in the place of `text` in one of its parts, as no program would write it. */
async function tampered(part: string, text: string, changed: string): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await xlsx(() => undefined));
  const xml = await zip.file(part)!.async('string');
  expect(xml).toContain(text);
  zip.file(part, xml.replace(text, changed));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
const SHEET = 'xl/worksheets/sheet1.xml';

describe('the rows of an .xlsx', () => {
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  afterAll(() => warn.mockRestore());

  it('are the ones of its first sheet, flat and with their numbers, a merged cell with the value of the first one', async () => {
    const day = new Date('2026-03-02T00:00:00.000Z');
    const file = await xlsx((sheet) => {
      sheet.getRow(5).values = ['ACME', { richText: [{ text: 'No ' }, { text: 'abre ' }] }, day, 7, undefined, { formula: 'D5*2', result: 14 }];
      sheet.mergeCells('A5:A6');
    });

    const rows = await xlsxRows(file);

    expect(rows.map(({ number }) => number)).toEqual([1, 2, 5, 6]);
    expect(rows[2].cells.slice(0, 2)).toEqual(['ACME', 'No abre']);
    expect((rows[2].cells[2] as Date).getTime()).toBe(day.getTime());
    expect(rows[2].cells.slice(3)).toEqual([7, null, 14]);
    expect(rows[3].cells).toEqual(['ACME']);
  });

  // Each of these files weighs 7 KB, and ExcelJS writes down one by one the cells, the columns or the names they speak of.
  it.each([
    ['a merge', SHEET, '</sheetData>', '</sheetData><mergeCells count="1"><mergeCell ref="C1:XFD1048576"/></mergeCells>'],
    ['the width of its columns', SHEET, '<sheetData>', '<cols><col min="1" max="2000000000" width="9"/></cols><sheetData>'],
    ['a name', 'xl/workbook.xml', '</sheets>', '</sheets><definedNames><definedName name="x">Casos!$A$1:$XFD$1048576</definedName></definedNames>'],
  ])('are refused, and nothing else stops, when %s makes it need more memory than it has', async (_what, part, text, changed) => {
    let beats = 0;
    const heart = setInterval(() => beats++, 20);

    await expect(xlsxRows(await tampered(part, text, changed), { heapMb: 128 })).rejects.toEqual(new BadRequestException(TOO_HEAVY_XLSX));

    clearInterval(heart);
    expect(beats).toBeGreaterThan(5);
    expect(warn).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Se detuvo la lectura de un archivo Excel de \d+ bytes, que pasó de su memoria o de su tiempo \((SIGABRT|134)\)\.$/),
    );
  });

  it('are refused when the file takes too long to open', async () => {
    // A row so far down that ExcelJS takes minutes to walk to it.
    const file = await tampered(SHEET, '<row r="2"', '<row r="4294967290"><c r="A4294967290"><v>1</v></c></row><row r="2"');

    await expect(xlsxRows(file, { timeLimit: 2_000 })).rejects.toEqual(new BadRequestException(TOO_HEAVY_XLSX));
  });

  // As in the template of the import. ExcelJS would keep one entry for each of the cells: a million for a whole column.
  it('do not depend on the lists to choose from of the sheet, however many cells they cover', async () => {
    const list = '<dataValidations count="1"><dataValidation type="list" sqref="A1:XFD1048576"><formula1>"a,b"</formula1></dataValidation></dataValidations>';

    await expect(xlsxRows(await tampered(SHEET, '</sheetData>', `</sheetData>${list}`), { heapMb: 128 })).resolves.toHaveLength(2);
  });

  it('have no more columns nor longer cells than the import reads', async () => {
    const file = await xlsx((sheet) => {
      for (let row = 3; row <= 3_000; row++) sheet.getCell(row, 16_384).value = 'lejos';
      sheet.getCell('A4').value = 'x'.repeat(MAX_CELL_TEXT + 10);
    });

    const rows = await xlsxRows(file);

    expect(rows).toHaveLength(3_000);
    expect(rows[2].cells).toHaveLength(MAX_COLUMNS);
    expect(rows[3].cells[0]).toHaveLength(MAX_CELL_TEXT);
  });

  it('are refused when there are more than an import takes', async () => {
    const file = await xlsx((sheet) => sheet.addRows(Array.from({ length: MAX_SHEET_ROWS }, () => ['ACME'])));

    await expect(xlsxRows(file)).rejects.toEqual(new BadRequestException(TOO_MANY_ROWS));
  });

  // The file keeps a text once, however many cells have it: these add up to 60 million characters in 100 KB.
  it('are refused when their texts repeated add up to too much', async () => {
    const long = 'No imprime. '.repeat(2_500);
    const file = await xlsx((sheet) => sheet.addRows(Array.from({ length: 2_000 }, () => ['ACME', long])));

    await expect(xlsxRows(file)).rejects.toThrow('Los textos del archivo suman más de 50 millones de caracteres. Divídelo en varios archivos.');
  });
});
