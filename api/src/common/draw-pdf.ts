import { BadRequestException, Logger } from '@nestjs/common';
import { join } from 'node:path';
import { ProcessLimitError, inLimitedProcess } from './limited-process';
import type { ProcessLimits } from './limited-process';
import type { PdfDocument } from './pdf';
import type { PdfAnswer } from './pdf-process';

/**
 * The heaviest list the limits of an export let through, 2,000 descriptions of one word each, takes some 14 s and all
 * of this heap but a little on a development machine; 5,000 cases with 500 characters of Spanish, 5 s. One stopped
 * for its time after the longest wait for its turn (`FILE_WAIT_MS`) answers within the 180 s nginx waits.
 */
const DRAW_LIMITS: ProcessLimits = { timeLimit: 30_000, heapMb: 768 };

const logger = new Logger('DrawPdf');

/**
 * Draws a document in a process of its own (limited-process.ts). pdfmake lays it out in one go, with the whole of it in
 * memory, and no count of characters foresees what a text takes. `refusal` is the 400 of one that needs more than its
 * limits. Within a turn of `FileQueue`: two at once would be twice that memory.
 */
export async function drawPdf(document: PdfDocument, refusal: string, limits = DRAW_LIMITS): Promise<Buffer> {
  const answer = await inLimitedProcess<PdfAnswer>(join(__dirname, 'pdf-process'), document, limits).catch((error: unknown) => {
    if (!(error instanceof ProcessLimitError)) throw error;
    logger.warn(`Se detuvo la escritura de un PDF, que pasó de su memoria o de su tiempo (${error.message}).`);
    throw new BadRequestException(refusal);
  });
  if ('failed' in answer) throw new Error(answer.failed);
  return Buffer.from(answer.file.buffer, answer.file.byteOffset, answer.file.byteLength);
}
