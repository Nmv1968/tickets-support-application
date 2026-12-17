import { PackageError } from '../package/package-format';

/*
 * The text `pg_restore --data-only --file=-` writes, read as data: the blocks of COPY and the last value of
 * each sequence. Nothing of it is ever run. A block is
 *
 *   COPY public."Company" (id, name, "sortKey") FROM stdin;
 *   12<tab>Acme \\ Sur\nSucursal 2<tab>\N
 *   \.
 *
 * one row per line and its values between tabs, as the text format of COPY has them: `\N` for a null, and
 * a backslash before what would end the value or the line. PostgreSQL writes `\b \f \n \r \t \v` and `\\`;
 * its documentation also lets in `\` and up to three octal digits, `\x` and up to two hexadecimal ones, and
 * any other character after a backslash, which stands for itself. All of them are read.
 *
 * Only the schema `public`, where the application has its tables: whoever keeps another program, or a copy of
 * theirs, in another schema of the same database has tables there with the same names.
 */

export type CopyEvent =
  | { type: 'table'; table: string; columns: string[] }
  /** A row of the last `table`, null for a null: as many values as that table has columns. */
  | { type: 'row'; values: (string | null)[] }
  /** The last value a sequence gave, 0 for one nobody has used. */
  | { type: 'sequence'; sequence: string; last: number };

const COPY = /^COPY (?:("(?:[^"]|"")+"|[\w$]+)\.)?("(?:[^"]|"")+"|[\w$]+) \((.+)\) FROM stdin;$/;
const IDENTIFIER = /"((?:[^"]|"")+)"|([\w$]+)/g;
const SETVAL = /^SELECT pg_catalog\.setval\('(?:public\.)?"?([\w$]+)"?', (\d+), (true|false)\);$/;
const ENCODING = /^SET client_encoding = '([^']*)';$/;

const BACKSLASH = 0x5c;
const TAB = 0x09;

const DAMAGED = 'El respaldo está dañado o incompleto. Copia el archivo otra vez e inténtalo de nuevo.';

/** Reads the lines of the text. Throws `PackageError` for a block that has no end, for a row with other columns, and for a text that is not UTF-8. */
export async function* copyEvents(lines: AsyncIterable<Buffer>): AsyncGenerator<CopyEvent> {
  // Of the block it is in. `ours` false: a table of another schema, whose rows are passed over.
  let block: { columns: number; ours: boolean } | null = null;
  for await (const bytes of lines) {
    const line = bytes.at(-1) === 0x0d ? bytes.subarray(0, -1) : bytes;
    if (block) {
      if (line.length === 2 && line[0] === BACKSLASH && line[1] === 0x2e) {
        block = null;
        continue;
      }
      if (!block.ours) continue;
      const values = copyRow(line, block.columns);
      if (values.length !== block.columns) throw new PackageError(DAMAGED);
      yield { type: 'row', values };
      continue;
    }
    // Everything that matters out of a block is short: the rest is comments and settings.
    if (line.length > 10_000) continue;
    const text = line.toString('utf8');
    const copy = COPY.exec(text);
    if (copy) {
      const [, schema, table, list] = copy;
      const columns = identifiers(list);
      block = { columns: columns.length, ours: schema === undefined || identifiers(schema)[0] === 'public' };
      if (block.ours) yield { type: 'table', table: identifiers(table)[0], columns };
      continue;
    }
    const sequence = SETVAL.exec(text);
    if (sequence) yield { type: 'sequence', sequence: sequence[1], last: sequence[3] === 'true' ? Number(sequence[2]) : Number(sequence[2]) - 1 };
    const encoding = ENCODING.exec(text);
    if (encoding && encoding[1] !== 'UTF8') throw new PackageError('El respaldo está en una codificación de caracteres que el sistema no lee. Tiene que ser UTF-8.');
  }
  if (block) throw new PackageError(DAMAGED);
}

const identifiers = (list: string): string[] => [...list.matchAll(IDENTIFIER)].map(([, quoted, plain]) => quoted?.replaceAll('""', '"') ?? plain);

/** The values of one line of a block, which has `most` columns: of a line with more, only one of those. */
export function copyRow(line: Buffer, most = Infinity): (string | null)[] {
  const values: (string | null)[] = [];
  // Neither byte is ever part of a character of UTF-8 that takes several.
  for (let start = 0; ; ) {
    const tab = line.indexOf(TAB, start);
    const end = tab === -1 ? line.length : tab;
    values.push(copyValue(line.subarray(start, end)));
    if (tab === -1 || values.length > most) return values;
    start = tab + 1;
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const ESCAPES: Readonly<Record<string, number>> = { b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b };

/** One value. The escapes are bytes, not characters: `\303\261` is an ñ. */
function copyValue(raw: Buffer): string | null {
  if (raw.length === 2 && raw[0] === BACKSLASH && raw[1] === 0x4e) return null;
  return decoded(raw.includes(BACKSLASH) ? unescaped(raw) : raw);
}

function decoded(bytes: Buffer): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new PackageError(DAMAGED);
  }
}

function unescaped(raw: Buffer): Buffer {
  const bytes = Buffer.allocUnsafe(raw.length);
  let length = 0;
  for (let at = 0; at < raw.length; at++) {
    if (raw[at] !== BACKSLASH || at === raw.length - 1) {
      bytes[length++] = raw[at];
      continue;
    }
    const after = raw.toString('latin1', at + 1, at + 4);
    const number = /^[0-7]{1,3}/.exec(after)?.[0] ?? /^x[0-9a-fA-F]{1,2}/.exec(after)?.[0];
    if (number) {
      bytes[length++] = (number.startsWith('x') ? parseInt(number.slice(1), 16) : parseInt(number, 8)) & 0xff;
      at += number.length;
    } else {
      bytes[length++] = ESCAPES[after[0]] ?? raw[at + 1];
      at += 1;
    }
  }
  return bytes.subarray(0, length);
}
