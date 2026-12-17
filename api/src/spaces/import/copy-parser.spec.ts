import { lines } from '../package/lines';
import { PackageError } from '../package/package-format';
import { copyEvents, copyRow } from './copy-parser';
import type { CopyEvent } from './copy-parser';

/** The events of `text`, which arrives cut every `size` bytes. */
async function eventsOf(text: string | Buffer, size = 7): Promise<CopyEvent[]> {
  const bytes = Buffer.from(text);
  const parts = async function* () {
    for (let at = 0; at < bytes.length; at += size) yield await Promise.resolve(bytes.subarray(at, at + size));
  };
  const events: CopyEvent[] = [];
  for await (const event of copyEvents(lines(parts(), 1_000_000))) events.push(event);
  return events;
}

const row = (text: string) => copyRow(Buffer.from(text));

describe('a row of COPY', () => {
  it('is its values between tabs, the empty ones too', () => {
    expect(row('12\tAcme\t\tSí')).toEqual(['12', 'Acme', '', 'Sí']);
    expect(row('')).toEqual(['']);
    expect(row('\t')).toEqual(['', '']);
  });

  it('has no more values than there are columns, and one to tell that it did', () => {
    const line = Buffer.from('\t'.repeat(1_000_000));
    expect(copyRow(line, 3)).toHaveLength(4);
    expect(copyRow(Buffer.from('a\tb\tc'), 3)).toEqual(['a', 'b', 'c']);
  });

  it('tells a null from a text that looks like one', () => {
    expect(row('\\N\t\\\\N\tN\t\\N ')).toEqual([null, '\\N', 'N', 'N ']);
  });

  it.each([
    ['\\b', '\b'],
    ['\\f', '\f'],
    ['\\n', '\n'],
    ['\\r', '\r'],
    ['\\t', '\t'],
    ['\\v', '\v'],
    ['\\\\', '\\'],
    // What is after a backslash stands for itself.
    ['\\.', '.'],
    ['\\"', '"'],
    ['\\ñ', 'ñ'],
    ['\\\\n', '\\n'],
    ['\\\\\\n', '\\\n'],
    // One to three octal digits, and no more.
    ['\\101', 'A'],
    ['\\7', '\x07'],
    ['\\1012', 'A2'],
    ['\\59', '\x059'],
    ['\\8', '8'],
    // One or two hexadecimal ones.
    ['\\x41', 'A'],
    ['\\x9', '\t'],
    ['\\x414', 'A4'],
    ['\\xg', 'xg'],
    // The escapes are bytes: the two of an ñ, the four of an emoji.
    ['\\303\\261', 'ñ'],
    ['\\xc3\\xb1', 'ñ'],
    ['\\360\\237\\232\\227', '🚗'],
    // A backslash at the very end, which PostgreSQL never writes.
    ['fin\\', 'fin\\'],
  ])('reads %s', (escaped, value) => {
    expect(row(`a${escaped}`)).toEqual([`a${value}`]);
    expect(row(`${escaped}\tb`)).toEqual([value, 'b']);
  });

  it('refuses bytes that are no text', () => {
    expect(() => copyRow(Buffer.from([0x61, 0xff]))).toThrow(PackageError);
    expect(() => row('\\377')).toThrow(PackageError);
  });
});

describe('the text of pg_restore', () => {
  const TEXT = String.raw`--
-- PostgreSQL database dump
--
\restrict abc
SET client_encoding = 'UTF8';
SELECT pg_catalog.set_config('search_path', '', false);

COPY public."Company" (id, name, "sortKey", "raro ""nombre""") FROM stdin;
1	Ferretería\nDos líneas	ferreteria	\N
2	COPY public."User" (id) FROM stdin;	--	x
\.

COPY public._prisma_migrations (id, migration_name) FROM stdin;
\.

SELECT pg_catalog.setval('public."Ticket_id_seq"', 12, true);
SELECT pg_catalog.setval('public."Company_id_seq"', 1, false);
\unrestrict abc
`;
  const EVENTS: CopyEvent[] = [
    { type: 'table', table: 'Company', columns: ['id', 'name', 'sortKey', 'raro "nombre"'] },
    { type: 'row', values: ['1', 'Ferretería\nDos líneas', 'ferreteria', null] },
    { type: 'row', values: ['2', 'COPY public."User" (id) FROM stdin;', '--', 'x'] },
    { type: 'table', table: '_prisma_migrations', columns: ['id', 'migration_name'] },
    { type: 'sequence', sequence: 'Ticket_id_seq', last: 12 },
    { type: 'sequence', sequence: 'Company_id_seq', last: 0 },
  ];

  it.each([1, 2, 5, 64, 100_000])('is read the same when it arrives %i bytes at a time', async (size) => {
    expect(await eventsOf(TEXT, size)).toEqual(EVENTS);
  });

  it('is read the same with the line ends of Windows', async () => {
    expect(await eventsOf(TEXT.replaceAll('\n', '\r\n'))).toEqual(EVENTS);
  });

  // Whoever keeps another program in the same database, or a copy of these tables, has them in another schema.
  it('passes over the tables and the sequences of another schema', async () => {
    const other = String.raw`COPY otro."Company" (id, name) FROM stdin;
1	Ajena
\.

COPY "Public"."User" (id) FROM stdin;
9
\.

SELECT pg_catalog.setval('otro."Ticket_id_seq"', 900, true);
`;
    expect(await eventsOf(other)).toEqual([]);
    expect(await eventsOf(TEXT.replace('COPY public._prisma', `${other}COPY public._prisma`))).toEqual(EVENTS);
    await expect(eventsOf(other.slice(0, other.indexOf('\\.')))).rejects.toThrow(/dañado o incompleto/);
  });

  it('refuses a block that is cut, or a row with a value too many or too few', async () => {
    const end = TEXT.indexOf('\\.');
    await expect(eventsOf(TEXT.slice(0, end))).rejects.toThrow(/dañado o incompleto/);
    await expect(eventsOf(TEXT.replace('\tferreteria\t', '\t'))).rejects.toThrow(/dañado o incompleto/);
    await expect(eventsOf(TEXT.replace('\tferreteria\t', '\t\t\t'))).rejects.toThrow(/dañado o incompleto/);
  });

  it('refuses another encoding', async () => {
    await expect(eventsOf(TEXT.replace("'UTF8'", "'LATIN1'"))).rejects.toThrow(/UTF-8/);
  });
});

describe('the lines of a text', () => {
  const of = async (parts: string[], max: number): Promise<string[]> => {
    const read: string[] = [];
    for await (const line of lines((async function* () { for (const part of parts) yield await Promise.resolve(Buffer.from(part)); })(), max)) read.push(line.toString());
    return read;
  };

  it('are put together however they come, the last one without its end too', async () => {
    expect(await of(['a', 'b\nc', '\n\n', 'd', 'e'], 10)).toEqual(['ab', 'c', '', 'de']);
    expect(await of([], 10)).toEqual([]);
  });

  it('are refused over their limit, before they end', async () => {
    expect(await of(['1234', '5\n6'], 5)).toEqual(['12345', '6']);
    await expect(of(['1234', '56\n7'], 5)).rejects.toThrow(PackageError);
    await expect(of(['1234', '56'], 5)).rejects.toThrow(PackageError);
  });
});
