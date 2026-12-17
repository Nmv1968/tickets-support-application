import { PackageError } from './package-format';

const NEWLINE = 0x0a;

/** The lines of a text that arrives in parts, each one without its end. Throws `PackageError` for one of more than `maxBytes`. */
export async function* lines(parts: AsyncIterable<Buffer>, maxBytes: number): AsyncGenerator<Buffer> {
  // What is left of the last part, whose line has not ended: in pieces, not to join it again for each part.
  let rest: Buffer[] = [];
  let restBytes = 0;
  for await (const part of parts) {
    let from = 0;
    for (let end = part.indexOf(NEWLINE); end !== -1; end = part.indexOf(NEWLINE, from)) {
      const line = part.subarray(from, end);
      from = end + 1;
      if (restBytes + line.length > maxBytes) throw tooLong(maxBytes);
      yield rest.length ? Buffer.concat([...rest, line]) : line;
      rest = [];
      restBytes = 0;
    }
    if (from < part.length) {
      rest.push(part.subarray(from));
      restBytes += part.length - from;
      if (restBytes > maxBytes) throw tooLong(maxBytes);
    }
  }
  if (rest.length) yield Buffer.concat(rest);
}

const KB = 1024;
const tooLong = (maxBytes: number): PackageError =>
  new PackageError(`El archivo está dañado: tiene una fila de más de ${maxBytes < KB * KB ? `${Math.round(maxBytes / KB)} KB` : `${Math.round(maxBytes / KB / KB)} MB`}.`);

const [QUOTE, BACKSLASH, COMMA, OPEN_LIST, OPEN_OBJECT] = Buffer.from('"\\,[{');

/**
 * Whether the JSON in `line` has no more than `most` values, by its commas and its brackets, the ones inside of a text
 * aside. For before it is parsed: that takes some forty times the bytes of a list of empty objects.
 */
export function isFlat(line: Buffer, most: number): boolean {
  let values = 0;
  for (let at = 0; at < line.length; at++) {
    const byte = line[at];
    if (byte === QUOTE) {
      for (at += 1; at < line.length && line[at] !== QUOTE; at++) if (line[at] === BACKSLASH) at += 1;
    } else if (byte === COMMA || byte === OPEN_LIST || byte === OPEN_OBJECT) {
      values += 1;
      if (values > most) return false;
    }
  }
  return true;
}
