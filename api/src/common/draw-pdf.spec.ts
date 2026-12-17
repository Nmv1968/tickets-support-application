import { BadRequestException, Logger } from '@nestjs/common';
import { drawPdf } from './draw-pdf';
import { pdfFrame, pdfText } from './pdf';
import type { PdfDocument } from './pdf';

/** A document with one row for each of `cells`, in the style of the ones of the API. */
const table = (cells: unknown[]): PdfDocument => ({
  ...pdfFrame('Casos', 'hoy', 28),
  content: [{ table: { widths: [171], body: cells.map((cell) => [cell]) }, layout: 'rows' }] as PdfDocument['content'],
});
const REFUSAL = 'Es demasiado para un PDF';

describe('drawPdf', () => {
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  afterAll(() => warn.mockRestore());

  it('draws the document in another process', async () => {
    const file = await drawPdf(table(['No abre la factura', pdfText('Uno\nDos')]), REFUSAL);

    expect(file.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(file.toString('latin1').trimEnd()).toMatch(/%%EOF$/);
  });

  // pdfmake measured again, for each of its lines, all that was left of a word: with these, two minutes.
  it('draws 1,900 descriptions of the longest there are, in one word each, while the API goes on', async () => {
    let longest = 0;
    let last = performance.now();
    const heart = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 20);

    const file = await drawPdf(table(Array.from({ length: 1_900 }, () => pdfText('x'.repeat(5_000)))), REFUSAL);

    clearInterval(heart);
    expect(file.length).toBeGreaterThan(1_000_000);
    expect(longest).toBeLessThan(2_000);
  }, 60_000);

  it.each([
    ['time', { timeLimit: 2_500, heapMb: 768 }, /\(2500 ms\)\.$/],
    ['memory', { timeLimit: 30_000, heapMb: 64 }, /\((SIGABRT|134)\)\.$/],
  ])('stops one that needs more %s than it has, and refuses it', async (_what, limits, reason) => {
    // One paragraph of 200,000 words: the case that nothing cuts in parts.
    const endless = table(['y '.repeat(200_000)]);

    await expect(drawPdf(endless, REFUSAL, limits)).rejects.toEqual(new BadRequestException(REFUSAL));

    expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/^Se detuvo la escritura de un PDF, que pasó de su memoria o de su tiempo/));
    expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(reason));
  }, 60_000);

  it('says what failed when the document has an error, which is of the API and not of who asked', async () => {
    await expect(drawPdf(table([{ image: 'no-existe.png' }]), REFUSAL)).rejects.toThrow(/image/i);
  });
});
