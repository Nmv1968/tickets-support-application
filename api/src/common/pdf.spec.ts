import { PDF_COLOR, pageNumber, pdfFrame, pdfSafe, pdfText, renderPdf } from './pdf';
import type { PdfDocument } from './pdf';

describe('pdfSafe', () => {
  it('keeps Spanish text and line breaks', () => {
    const text = 'Señor Núñez: ¿cómo está la «facturación»?\n¡Lista!';
    expect(pdfSafe(text)).toBe(text);
  });

  it('replaces typographic marks with their plain form and anything else Helvetica lacks with "?"', () => {
    expect(pdfSafe('“Hola” ‘mundo’ – — …')).toBe('"Hola" \'mundo\' - - ...');
    expect(pdfSafe('Listo ✓ → fin')).toBe('Listo ? ? fin');
  });
});

describe('pdfText', () => {
  it('leaves a line of ordinary words as it is, and makes each line of a longer text a paragraph', () => {
    expect(pdfText('No abre la “factura”')).toBe('No abre la "factura"');
    expect(pdfText('')).toBe('');
    expect(pdfText('Uno\n\nDos')).toEqual({ stack: ['Uno', '', 'Dos'] });
  });

  it('cuts in pieces a word that no line holds, and nothing else', () => {
    const word = 'a'.repeat(180);

    expect(pdfText(`No abre ${word} hoy`)).toEqual({ text: ['No abre ', 'a'.repeat(80), 'a'.repeat(80), `${'a'.repeat(20)} hoy`] });
    expect(pdfText(`${word}\nfin`)).toEqual({ stack: [{ text: ['a'.repeat(80), 'a'.repeat(80), 'a'.repeat(20)] }, 'fin'] });
    expect(pdfText('b'.repeat(80))).toBe('b'.repeat(80));
  });

  // In parts or whole, the same lines in the same place: the parts are only for pdfmake to take less time.
  it('is drawn as the whole text would be', async () => {
    const text = `Entra a https://erp.example.com/${'abc-123/'.repeat(30)} y revisa.\n\nToken: ${'0123456789'.repeat(30)}\nFin\n`;
    const drawn = async (cell: PdfDocument['content']): Promise<string> => {
      const table = { widths: [120, 60], body: [[cell, 'Hoy']] } as never;
      const file = (await renderPdf({ ...pdfFrame('Casos', 'hoy', 28), content: [{ table, layout: 'rows' }], compress: false })).toString('latin1');
      const lines = new Map<string, string>();
      for (const [, x, y, shown] of file.matchAll(/1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm[\s\S]*?\[([^\]]*)\] TJ/g)) {
        const said = [...shown.matchAll(/<([0-9a-f]*)>/g)].map(([, hex]) => Buffer.from(hex, 'hex').toString('latin1')).join('');
        // A line may come in several parts, each where the one before it ends.
        lines.set(y, `${lines.get(y) ?? `${x}:`}${said}`);
      }
      return JSON.stringify([...lines]);
    };

    expect(await drawn(pdfText(text))).toBe(await drawn(text));
  });
});

describe('pdfFrame', () => {
  const frame = pdfFrame('Casos de Soporte', '14/11/2026', 28);

  it('heads every page with the title and the day the document was made, within its side margins', () => {
    expect(frame.defaultStyle).toEqual({ font: 'Helvetica', fontSize: 8 });
    expect(frame.header).toEqual({
      margin: [28, 22, 28, 0],
      columns: [
        { text: 'Casos de Soporte', fontSize: 15, bold: true, color: PDF_COLOR.primary },
        { text: 'Generado el 14/11/2026', alignment: 'right', fontSize: 8, color: PDF_COLOR.muted, margin: [0, 6, 0, 0] },
      ],
    });
  });

  it('numbers each page at its foot', () => {
    expect(pageNumber(2, 3)).toEqual({
      text: 'Página 2 de 3',
      alignment: 'center',
      fontSize: 7,
      color: PDF_COLOR.muted,
      margin: [0, 12, 0, 0],
    });
  });

  it('draws with the font renderPdf has', async () => {
    const pdf = await renderPdf({ ...frame, content: ['Hola'] });

    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });
});
