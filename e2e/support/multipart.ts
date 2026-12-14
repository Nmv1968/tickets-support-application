import { randomBytes } from 'node:crypto';
import type { FileUpload } from './api';

/** One part of a form: a file, or a field of text. */
export type Part = { name: string; file: FileUpload } | { name: string; value: string };

/** A form as the bytes of a request body, with the Content-Type that names its boundary. */
export interface MultipartBody {
  contentType: string;
  body: Buffer;
}

/** A name of a field or a file between the quotes of its Content-Disposition. */
function quoted(text: string): string {
  if (/["\r\n]/.test(text)) throw new Error(`Nombre no válido para un formulario: ${JSON.stringify(text)}.`);
  return `"${text}"`;
}

/**
 * The bytes of a multipart/form-data body, built here and not by Playwright: the same bytes can then
 * go at once through nginx or slowly from inside the api container (stack.ts, slowRequest).
 */
export function multipart(parts: Part[]): MultipartBody {
  const boundary = `soporte-e2e-${randomBytes(12).toString('hex')}`;
  const pieces: Buffer[] = [];
  for (const part of parts) {
    const head =
      'file' in part
        ? `Content-Disposition: form-data; name=${quoted(part.name)}; filename=${quoted(part.file.name)}\r\nContent-Type: ${part.file.mimeType}`
        : `Content-Disposition: form-data; name=${quoted(part.name)}`;
    pieces.push(Buffer.from(`--${boundary}\r\n${head}\r\n\r\n`), 'file' in part ? part.file.buffer : Buffer.from(part.value, 'utf8'), Buffer.from('\r\n'));
  }
  pieces.push(Buffer.from(`--${boundary}--\r\n`));
  return { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(pieces) };
}
