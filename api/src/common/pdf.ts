import type { TicketStatus } from '@prisma/client';
import PdfPrinter from 'pdfmake';
import type { Content, CustomTableLayout, TDocumentDefinitions } from 'pdfmake/interfaces';

// What the PDFs of the API share: the list of cases (transfer/pdf-export.ts) and the report of the
// dashboard (dashboard/dashboard.report.ts).

/**
 * What the API makes a PDF of. It goes to the process that draws it (draw-pdf.ts), so it has no function in it: its
 * tables name their lines (`PdfTableLayout`), and `renderPdf` puts the foot of every page.
 */
export type PdfDocument = Omit<TDocumentDefinitions, 'footer'>;

/** The PDF uses the built-in Helvetica font, which only covers Latin-1. */
export function pdfSafe(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/[^\t\n -~\u00A0-\u00FF]/g, '?');
}

/** The longest piece of a word that pdfmake gets, in characters: about two lines of the widest column of text. */
const WORD_PIECE = 80;

/**
 * A text of any length that somebody wrote, as a cell. It reads as `pdfSafe` gives it, in parts: the time pdfmake takes
 * grows with the square of the length of a word that does not fit in its line, and of the words of a paragraph. Each
 * line is a paragraph of its own, and a long word goes in pieces, which pdfmake puts one after another.
 */
export function pdfText(text: string): Content {
  const lines = pdfSafe(text)
    .split('\n')
    .map((line) => {
      const pieces = line.split(new RegExp(`(\\S{${WORD_PIECE}})(?=\\S)`)).filter(Boolean);
      return pieces.length > 1 ? { text: pieces } : line;
    });
  return lines.length > 1 ? { stack: lines } : lines[0];
}

/** Colour of each status in the PDFs of the app. */
export const PDF_STATUS_COLOR: Record<TicketStatus, string> = { RESOLVED: '#12b76a', PENDING: '#b97a00', UNRESOLVED: '#e5484d' };

/** The other colours of the PDFs of the app: the brand blue of the titles, the grey of what is said in passing, and the lines between rows. */
export const PDF_COLOR = { primary: '#0c7beb', muted: '#5b6472', rule: '#dbe4f3' } as const;

/** The cell of the header of a table of the PDFs: white bold text on the brand blue. */
export const PDF_HEADER_CELL = { bold: true, color: '#ffffff', fillColor: PDF_COLOR.primary } as const;

const row = { vLineWidth: () => 0, hLineColor: () => PDF_COLOR.rule, paddingTop: () => 4, paddingBottom: () => 4 };

/** The lines and the space between the cells of the tables of the PDFs, by the name their `layout` says. */
const TABLE_LAYOUTS = {
  /** A line under each row. */
  rows: { ...row, hLineWidth: () => 0.5 },
  /** As `rows`, under a row with the title of the table. */
  titledRows: { ...row, hLineWidth: (index) => (index > 1 ? 0.5 : 0) },
  /** Cells with a colour, apart from each other. */
  tiles: { hLineWidth: () => 4, vLineWidth: () => 4, hLineColor: () => '#ffffff', vLineColor: () => '#ffffff' },
} satisfies Record<string, CustomTableLayout>;

export type PdfTableLayout = keyof typeof TABLE_LAYOUTS;

/**
 * What every PDF of the app has around its content, besides the number of each page: the font of `renderPdf`, and a
 * heading on each page with the title of the document and when it was made (`generated`). `sideMargin` is the margin
 * of its pages at each side, which the heading keeps too.
 */
export function pdfFrame(title: string, generated: string, sideMargin: number): Pick<PdfDocument, 'defaultStyle' | 'header'> {
  return {
    defaultStyle: { font: 'Helvetica', fontSize: 8 },
    header: {
      margin: [sideMargin, 22, sideMargin, 0],
      columns: [
        { text: title, fontSize: 15, bold: true, color: PDF_COLOR.primary },
        { text: `Generado el ${generated}`, alignment: 'right', fontSize: 8, color: PDF_COLOR.muted, margin: [0, 6, 0, 0] },
      ],
    },
  };
}

/** The foot of every page of every PDF. */
export function pageNumber(page: number, pages: number): Content {
  return { text: `Página ${page} de ${pages}`, alignment: 'center', fontSize: 7, color: PDF_COLOR.muted, margin: [0, 12, 0, 0] };
}

/**
 * Draws a document with Helvetica, the font built into every PDF reader: no font file to ship. In this process, which
 * does nothing else meanwhile: the API draws its PDFs with `drawPdf`.
 */
export async function renderPdf(definition: PdfDocument): Promise<Buffer> {
  const printer = new PdfPrinter({
    Helvetica: {
      normal: 'Helvetica',
      bold: 'Helvetica-Bold',
      italics: 'Helvetica-Oblique',
      bolditalics: 'Helvetica-BoldOblique',
    },
  });
  const document = printer.createPdfKitDocument({ ...definition, footer: pageNumber }, { tableLayouts: TABLE_LAYOUTS });
  return new Promise<Buffer>((resolvePdf, reject) => {
    const chunks: Buffer[] = [];
    document.on('data', (chunk: Buffer) => chunks.push(chunk));
    document.on('end', () => resolvePdf(Buffer.concat(chunks)));
    document.on('error', reject);
    document.end();
  });
}
