import { BadRequestException, Logger } from '@nestjs/common';
import { join } from 'node:path';
import { ProcessLimitError, inLimitedProcess } from '../common/limited-process';
import type { ProcessLimits } from '../common/limited-process';
import { MAX_SHEET_TEXT, TOO_MANY_ROWS } from './sheet-cells';
import type { SheetRow } from './sheet-cells';
import type { XlsxAnswer } from './xlsx-process';
import { UNREADABLE_XLSX, checkXlsxSize } from './xlsx-size';

/**
 * What the process has to open a file. The heaviest sheet `MAX_XLSX_UNCOMPRESSED_BYTES` lets through takes some
 * 4 s on a development machine, and a heap of 640 MB. One stopped for its time after the longest wait for
 * its turn (`FILE_WAIT_MS`) answers within the 180 s nginx waits.
 */
const READ_LIMITS: ProcessLimits = { timeLimit: 30_000, heapMb: 768 };

/** The 400 of a file that needs more than that. Almost always one with formats or merges over whole columns. */
export const TOO_HEAVY_XLSX =
  'El archivo Excel necesita demasiada memoria o demasiado tiempo para leerse. Copia solo las filas de los casos en un libro nuevo, o guárdalo como CSV.';

const REFUSALS: Record<Extract<XlsxAnswer, { refused: unknown }>['refused'], string> = {
  unreadable: UNREADABLE_XLSX,
  noSheets: 'El archivo no tiene hojas',
  tooManyRows: TOO_MANY_ROWS,
  tooMuchText: `Los textos del archivo suman más de ${MAX_SHEET_TEXT / 1_000_000} millones de caracteres. Divídelo en varios archivos.`,
};

const logger = new Logger('XlsxRows');

/**
 * The rows of the first sheet of an .xlsx. ExcelJS opens it in a process of its own, with a limit of memory and
 * of time (limited-process.ts). The size of a file does not bound either: with a merge, the width of its columns or a
 * name over a whole sheet, a file of 2 KB makes ExcelJS write down every one of its 17,000 million cells.
 */
export async function xlsxRows(file: Buffer, limits: Partial<ProcessLimits> = {}): Promise<SheetRow[]> {
  // Before the process, which inflates the whole file into memory.
  await checkXlsxSize(file);
  const answer = await inLimitedProcess<XlsxAnswer>(join(__dirname, 'xlsx-process'), file, { ...READ_LIMITS, ...limits }).catch((error: unknown) => {
    if (!(error instanceof ProcessLimitError)) throw error;
    logger.warn(`Se detuvo la lectura de un archivo Excel de ${file.length} bytes, que pasó de su memoria o de su tiempo (${error.message}).`);
    throw new BadRequestException(TOO_HEAVY_XLSX);
  });
  if ('refused' in answer) throw new BadRequestException(REFUSALS[answer.refused]);
  return answer.rows;
}
