import { renderPdf } from './pdf';
import type { PdfDocument } from './pdf';

// The process that draws a PDF: draw-pdf.ts starts it, sends it the document, and may end it at any moment. Nothing
// else runs in it, and nothing imports this file but its types.

/** What this process answers: the file, or the error that kept it from one. */
export type PdfAnswer = { file: Uint8Array } | { failed: string };

process.once('message', (document: PdfDocument) => {
  void renderPdf(document).then(
    (file) => process.send?.({ file } satisfies PdfAnswer),
    (error: Error) => process.send?.({ failed: error.stack ?? String(error) } satisfies PdfAnswer),
  );
});
