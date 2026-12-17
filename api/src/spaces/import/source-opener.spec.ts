import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConflictException } from '@nestjs/common';
import { refuseFullDisk } from '../package/free-disk';
import { encrypted } from '../package/package-cipher';
import { PACKAGE_LIMITS, V1_MIGRATION } from '../package/package-format';
import type { RowOf, TableName } from '../package/package-format';
import { TEST_FILES, packageEntries, testFolder, zipOf } from '../package/testing';
import type { TestEntry } from '../package/testing';
import { inspect } from './import-inspection';
import type { ImportSource } from './import-source';
import type { PgRestore } from './pg-restore';
import { SourceOpener } from './source-opener';
import type { OpenOptions } from './source-opener';
import { DISK_LOOK_BYTES } from './v1-source';

jest.mock('../package/free-disk', () => ({ refuseFullDisk: jest.fn(() => Promise.resolve()) }));
const room = jest.mocked(refuseFullDisk);

const STORED = '11111111-2222-3333-4444-555555555555.txt';
const PASSPHRASE = 'una frase larga de prueba';
/** What every dump of PostgreSQL starts with: the rest, the reader of the test makes it up. */
const DUMP = Buffer.from('PGDMP\x01\x10\x00 lo demás');

jest.setTimeout(60_000);

const block = (table: string, columns: string[], rows: string[][]): string =>
  [`COPY public."${table}" (${columns.map((column) => `"${column}"`).join(', ')}) FROM stdin;`, ...rows.map((row) => row.join('\t')), '\\.', '', ''].join('\n');

const migrations = (...names: string[]): string => block('_prisma_migrations', ['id', 'migration_name', 'finished_at', 'rolled_back_at'], names.map((name, index) => [`${index}`, name, '2026-11-18 10:00:00+00', '\\N']));

const AT = '2026-11-01 09:30:00.12';
/** The tables this installation has nothing in: pg_dump writes their block all the same. */
const EMPTY = ['Assignee', 'SupportType', 'SystemModule', 'SlaPolicy', 'Setting', 'TicketAssignee', 'TicketSupportType', 'TicketNote', 'TicketHistory', 'UserPreference'];
const V1_ROWS = [
  migrations('20261110000000_init', V1_MIGRATION),
  block('User', ['id', 'username', 'name', 'passwordHash', 'createdAt', 'role', 'active', 'tokenVersion'], [
    ['1', 'claude', 'Claude', '$2b$12$un-hash-inventado', AT, 'AGENT', 't', '0'],
    ['2', 'ana', 'Ana Prueba', '$2b$12$otro-hash-inventado', AT, 'ADMIN', 'f', '3'],
  ]),
  block('Company', ['id', 'name', 'sortKey', 'active', 'createdAt'], [['5', 'Empresa Ficticia', 'empresa ficticia', 't', AT]]),
  block('AiProviderConfig', ['provider', 'apiKeyEnc', 'baseUrl', 'model', 'active', 'updatedAt'], [['anthropic', 'una-clave-cifrada', '\\N', 'modelo', 't', AT]]),
  block(
    'Ticket',
    ['id', 'date', 'companyId', 'description', 'searchText', 'status', 'priority', 'estimatedMinutes', 'spentMinutes', 'timerStartedAt', 'moduleId', 'dueAt', 'resolvedAt', 'aiGenerated', 'createdById', 'createdAt', 'updatedAt', 'customerReply', 'promisedDate', 'lastActivityAt', 'time', 'archivedAt'],
    [['8', '2026-11-02', '5', 'Con\\ttabulador y\\nsalto \\\\', 'con tabulador y salto', 'PENDING', '\\N', '\\N', '0', '\\N', '\\N', '\\N', '\\N', 'f', '2', AT, AT, '\\N', '2026-11-09', AT, '08:45', '\\N']],
  ),
  block('Attachment', ['id', 'ticketId', 'filename', 'storedName', 'mime', 'size', 'createdAt'], [['1', '8', 'nota.txt', STORED, 'text/plain', '8', AT]]),
  ...EMPTY.map((table) => block(table, ['id'], [])),
  `SELECT pg_catalog.setval('public."Ticket_id_seq"', 12, true);\n`,
].join('');

describe('SourceOpener', () => {
  let temp: Awaited<ReturnType<typeof testFolder>>;
  let dumped: string;
  let asked: (readonly string[])[];
  /** The time that each reading of the dump is given. */
  let times: (number | undefined)[];
  /** How many times the reading of the dump ended, or was given up. */
  let ended = 0;
  let opened: ImportSource[];
  beforeAll(async () => (temp = await testFolder()));
  afterAll(() => temp.remove());
  beforeEach(() => {
    dumped = V1_ROWS;
    asked = [];
    times = [];
    opened = [];
  });
  afterEach(() => Promise.all(opened.map((source) => source.close())));

  /** Writes the rows of `dumped`, or only the ones of the tables it is asked for, as pg_restore does. */
  const pgRestore = {
    read: async function* (_path: string, { tables = [], timeoutMs }: { tables?: readonly string[]; timeoutMs?: number } = {}) {
      asked.push(tables);
      times.push(timeoutMs);
      const wanted = tables.length ? dumped.split(/(?=COPY )/).filter((part) => tables.some((table) => part.includes(`"${table}"`))).join('') : dumped;
      try {
        yield await Promise.resolve(Buffer.from(wanted));
      } finally {
        ended += 1;
      }
    },
  } as unknown as PgRestore;

  let works = 0;
  const open = async (path: string, options: Partial<OpenOptions> = {}): Promise<ImportSource> => {
    const source = await new SourceOpener(pgRestore).open(path, { workFolder: join(temp.path, `trabajo-${++works}`), ...options });
    opened.push(source);
    return source;
  };
  const rows = async <T extends TableName>(source: ImportSource, table: T): Promise<RowOf<T>[]> => {
    const all: RowOf<T>[] = [];
    for await (const row of source.rows(table)) all.push(row);
    return all;
  };
  const sealed = async (content: Buffer): Promise<Buffer> => {
    const parts: Buffer[] = [];
    const one = (async function* () {
      yield await Promise.resolve(content);
    })();
    for await (const part of encrypted(one, PASSPHRASE)) parts.push(part);
    return Buffer.concat(parts);
  };
  const folderOfBackups = async (names: string[], file: string | null = 'el texto'): Promise<string> => {
    const path = join(temp.path, `respaldos-${++works}`);
    await mkdir(join(path, 'adjuntos'), { recursive: true });
    for (const name of names) await writeFile(join(path, name), DUMP);
    if (file !== null) await writeFile(join(path, 'adjuntos', STORED), file);
    return path;
  };

  describe('with a package', () => {
    it('reads what it says of itself, whatever its file is called', async () => {
      const source = await open(await temp.file(await zipOf(packageEntries()), 'cualquier-cosa.dump'));
      expect(source.facts).toEqual({ kind: 'package', madeAt: new Date('2026-03-01T10:00:00.000Z'), app: '2.0.0', space: { slug: 'soporte', name: 'Soporte Ficticio' }, lastTicketNumber: 15, passwords: false });
      expect((await rows(source, 'Company')).map(({ name }) => name)).toEqual(['Empresa Ficticia']);
      expect(await source.file('otro')).toBeNull();
    });

    it('asks for the passphrase of an encrypted one, and for another when it is not that', async () => {
      const path = await temp.file(await sealed(await zipOf(packageEntries())));
      await expect(open(path)).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
      await expect(open(path, { passphrase: 'otra frase de prueba' })).rejects.toMatchObject({ code: 'PASSPHRASE_WRONG' });
      expect((await inspect(await open(path, { passphrase: PASSPHRASE }))).counts.Ticket).toBe(1);
    });

    it('refuses one with passwords that anybody can read', async () => {
      const entries = packageEntries({ manifest: (manifest) => ({ ...manifest, includes: { passwords: true } }) });
      await expect(open(await temp.file(await zipOf(entries)))).rejects.toThrow('no está cifrado');
      expect((await open(await temp.file(await sealed(await zipOf(entries))), { passphrase: PASSPHRASE })).facts.passwords).toBe(true);
    });

    const link: TestEntry = { name: 'attachments/enlace', content: '/proc/self/environ', mode: 0o120777 };
    const named = (name: string) => packageEntries({ list: ([file]) => [{ ...file, name }] });
    it.each<[string, () => TestEntry[], string]>([
      ['a link', () => packageEntries({ more: [link] }), 'un enlace'],
      ['a file the list names and is not there', () => packageEntries({ without: [`attachments/${STORED}`] }), 'falta o no pesa'],
      ['a file twice in the list', () => packageEntries({ list: ([file]) => [file, file] }), 'un adjunto que no puede ser'],
      ['no list of its files', () => packageEntries({ without: ['attachments.jsonl'] }), 'attachments.jsonl falta'],
      ['a table that is not there', () => packageEntries({ without: ['data/Ticket.jsonl'] }), 'data/Ticket.jsonl falta'],
      ['an attachment called ../2/<uuid>.pdf', () => named(`../2/${STORED}`), 'un adjunto que no puede ser'],
      ['an attachment called ../../../proc/self/environ', () => named('../../../proc/self/environ'), 'un adjunto que no puede ser'],
      ['a manifest that is not one', () => [{ name: 'manifest.json', content: 'hola' }], 'no es un paquete de Soporte'],
    ])('refuses one with %s', async (_, entries, text) => {
      await expect(open(await temp.file(await zipOf(entries())))).rejects.toMatchObject({ name: 'PackageError', message: expect.stringContaining(text) as string });
    });

    // Read whole, values of two bytes took all the memory of the API: 880 KB of ZIP were enough.
    it('refuses a manifest over its limit, before it is read', async () => {
      const entries = packageEntries({ manifest: (manifest) => ({ ...manifest, mas: 0 }) });
      const last = entries.length - 1;
      entries[last] = { name: 'manifest.json', content: (entries[last].content as string).replace('"mas":0', `"mas":[${'{},'.repeat(400_000)}0]`) };
      await expect(open(await temp.file(await zipOf(entries)))).rejects.toThrow('El archivo manifest.json del .zip pesa más de lo permitido');
      expect(PACKAGE_LIMITS.manifestBytes).toBe(1024 * 1024);
    });

    it('never gives a file the list does not name', async () => {
      const other = '99999999-2222-3333-4444-555555555555.txt';
      const source = await open(await temp.file(await zipOf(packageEntries({ more: [{ name: `attachments/${other}`, content: 'de más' }] }))));
      expect(await source.file(other)).toBeNull();
      expect(await source.file(STORED)).not.toBeNull();
    });
  });

  describe('with a backup of v1', () => {
    it('reads a dump as the rows of a package, without the passwords nor the keys', async () => {
      const source = await open(await temp.file(DUMP, 'soporte-2026-12-01.dump'));
      expect(source.facts).toEqual({ kind: 'v1', madeAt: new Date('2026-12-01T00:00:00.000Z'), app: '1.0.0', space: null, lastTicketNumber: 12, passwords: false });
      const at = '2026-11-01T09:30:00.120Z';
      expect(await rows(source, 'User')).toEqual([
        { id: 1, username: 'claude', name: 'Claude', passwordHash: null, active: true, isAssistant: false, mustChangePassword: true, createdAt: at },
        { id: 2, username: 'ana', name: 'Ana Prueba', passwordHash: null, active: false, isAssistant: false, mustChangePassword: true, createdAt: at },
      ]);
      expect(await rows(source, 'SpaceRole')).toMatchObject([{ id: 1, systemKey: 'ADMIN' }, { id: 2, systemKey: 'AGENT' }]);
      expect(await rows(source, 'Membership')).toEqual([
        { userId: 1, roleId: 2, active: true, removedAt: null, createdAt: at },
        { userId: 2, roleId: 1, active: false, removedAt: null, createdAt: at },
      ]);
      // The number of a case of v1 was its id.
      expect(await rows(source, 'Ticket')).toMatchObject([{ id: 8, number: 8, description: 'Con\ttabulador y\nsalto \\', time: '08:45', promisedDate: '2026-11-09', priority: null }]);
      expect(JSON.stringify(await rows(source, 'AiProviderConfig'))).not.toContain('una-clave-cifrada');
      // First its version, and then all of it.
      expect(asked).toEqual([['_prisma_migrations'], []]);
      // Its version, some rows, takes no more than a moment.
      expect(times).toEqual([2 * 60_000, undefined]);
      const { files } = await inspect(source);
      expect(files).toEqual({ found: 0, bytes: 0, missing: 1, damaged: 0 });
    });

    it.each<[string, () => string, string]>([
      ['of before v1.0.0', () => migrations('20261110000000_init'), 'Actualiza esa instalación a la 1.0.0 primero'],
      ['of v2', () => migrations('20261110000000_init', V1_MIGRATION, '20261209120000_spaces'), 'Exporta el espacio desde la consola'],
      ['of another program', () => block('otra_tabla', ['id'], [['1']]), 'pero no de Soporte'],
      ['whose last update did not end', () => migrations(V1_MIGRATION).replace('2026-11-18 10:00:00+00', '\\N'), 'pero no de Soporte'],
    ])('refuses a dump %s', async (_, text, message) => {
      dumped = text();
      await expect(open(await temp.file(DUMP))).rejects.toMatchObject({ name: 'PackageError', message: expect.stringContaining(message) as string });
      expect(asked).toHaveLength(1);
    });

    it('refuses a dump whose rows are not the ones of that version', async () => {
      dumped = V1_ROWS.replace('\tAGENT\t', '\tOTRO\t');
      await expect(open(await temp.file(DUMP))).rejects.toThrow('El respaldo está dañado o no es de la versión 1.0.0');
      dumped = V1_ROWS.replace('"sortKey"', '"otra"');
      await expect(open(await temp.file(DUMP))).rejects.toThrow('El respaldo está dañado o no es de la versión 1.0.0');
    });

    // With pg_dump --table, or with --exclude-table-data: what is not there would arrive as a space that never had any.
    it('refuses one without some of its tables, with their names', async () => {
      const only = (...missing: string[]) => EMPTY.reduce((text, table) => (missing.includes(table) ? text.replace(block(table, ['id'], []), '') : text), V1_ROWS);
      dumped = only('TicketNote', 'TicketHistory');
      await expect(open(await temp.file(DUMP))).rejects.toMatchObject({ name: 'PackageError', message: expect.stringContaining('Al respaldo le faltan tablas: TicketNote, TicketHistory. Haz otro de la base de datos completa') as string });
      dumped = only('TicketNote') + block('TicketNote', ['id'], []).replace('public.', 'copia.');
      await expect(open(await temp.file(DUMP))).rejects.toThrow('faltan tablas: TicketNote.');
      dumped = only();
      expect((await inspect(await open(await temp.file(DUMP)))).counts).toMatchObject({ Ticket: 1, TicketNote: 0, TicketHistory: 0 });
    });

    it('reads only what is of the application: not a table of the same name in another schema', async () => {
      const other = (text: string) => text.replaceAll('public.', 'copia.');
      dumped = [V1_ROWS, other(block('Company', ['id', 'name', 'sortKey', 'active', 'createdAt'], [['6', 'De otro', 'de otro', 't', AT]])), other(`SELECT pg_catalog.setval('public."Ticket_id_seq"', 900, true);\n`)].join('');
      const source = await open(await temp.file(DUMP));
      expect((await rows(source, 'Company')).map(({ id }) => id)).toEqual([5]);
      expect(source.facts.lastTicketNumber).toBe(12);
    });

    it('refuses one whose counter leaves no room for more cases', async () => {
      dumped = V1_ROWS.replace(`_seq"', 12, true`, `_seq"', 2147483647, true`);
      await expect(inspect(await open(await temp.file(DUMP)))).rejects.toThrow('el número de su último caso (2147483647) es demasiado alto');
    });

    it('looks whether there is room in the disk before it writes the dump of a .zip, and while it writes the rows', async () => {
      const zip = await temp.file(await zipOf([{ name: 'soporte.dump', content: DUMP }]));
      const workFolder = join(temp.path, 'sin-sitio');
      room.mockRejectedValueOnce(new ConflictException('No hay sitio en el disco del servidor.'));
      await expect(open(zip, { workFolder })).rejects.toThrow('No hay sitio');
      expect(room).toHaveBeenLastCalledWith(workFolder, DUMP.length, 'el respaldo que trae el archivo');
      expect(await readdir(workFolder)).toEqual([]);

      // Some 40 MB of rows, in companies with a long name: a look as they begin, and another past the 32 MB.
      const name = 'n'.repeat(490);
      const many = Array.from({ length: 36_000 }, (_, index) => [`${index + 10}`, `${name}${index}`, `${name}${index}`, 't', AT]);
      dumped = V1_ROWS.replace('COPY public."AiProviderConfig"', `${block('Company', ['id', 'name', 'sortKey', 'active', 'createdAt'], many)}COPY public."AiProviderConfig"`);
      room.mockClear();
      await open(await temp.file(DUMP));
      expect(room.mock.calls.map(([, bytes]) => bytes)).toEqual([DISK_LOOK_BYTES, DISK_LOOK_BYTES]);
      room.mockClear();
      ended = 0;
      room.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ConflictException('No hay sitio en el disco del servidor.'));
      await expect(open(await temp.file(DUMP))).rejects.toMatchObject({ status: 409 });
      // pg_restore is let go of.
      expect(ended).toBe(2);
    });

    it('takes the files of adjuntos/ next to a dump of the server, and not next to one that was uploaded', async () => {
      const path = join(await folderOfBackups(['soporte-2026-12-01.dump']), 'soporte-2026-12-01.dump');
      expect((await inspect(await open(path, { onServer: true }))).files).toEqual({ found: 1, bytes: 8, missing: 0, damaged: 0 });
      expect((await inspect(await open(path))).files).toMatchObject({ missing: 1 });
    });

    it('takes the folder of the backups, with its last dump, only on the server', async () => {
      const folder = await folderOfBackups(['soporte-2026-11-30.dump', 'soporte-2026-12-02.dump', 'soporte-2026-12-01.dump']);
      expect((await open(folder, { onServer: true })).facts.madeAt).toEqual(new Date('2026-12-02T00:00:00.000Z'));
      await expect(open(folder)).rejects.toThrow('no es un archivo');
      await expect(open(join(folder, 'adjuntos'), { onServer: true })).rejects.toThrow('ningún respaldo');
    });

    it.each(['', 'respaldos/'])('takes a .zip with the dump and its files inside (in "%s")', async (prefix) => {
      const entries = [
        { name: `${prefix}soporte-2026-12-01.dump`, content: DUMP },
        { name: `${prefix}adjuntos/${STORED}`, content: 'el texto' },
        { name: 'leeme.txt', content: 'nada' },
      ];
      const source = await open(await temp.file(await zipOf(entries)));
      expect(source.facts).toMatchObject({ kind: 'v1', madeAt: new Date('2026-12-01T00:00:00.000Z') });
      expect((await inspect(source)).files).toEqual({ found: 1, bytes: 8, missing: 0, damaged: 0 });
    });

    // v1 says the size of each file, and no hash: a copy that was cut was taken for a good one.
    it('tells the files that were cut, in the folder and in a .zip', async () => {
      const folder = await folderOfBackups(['soporte-2026-12-01.dump'], 'el t');
      expect((await inspect(await open(folder, { onServer: true }))).files).toEqual({ found: 1, bytes: 4, missing: 0, damaged: 1 });
      const zip = await zipOf([{ name: 'soporte.dump', content: DUMP }, { name: `adjuntos/${STORED}`, content: '' }]);
      expect((await inspect(await open(await temp.file(zip)))).files).toEqual({ found: 1, bytes: 0, missing: 0, damaged: 1 });
    });

    it('refuses a .zip with a file that is not the one that went in, of the same size too', async () => {
      const zip = await zipOf([{ name: 'soporte.dump', content: DUMP }, { name: `adjuntos/${STORED}`, content: 'el texto' }]);
      // The sum in the list of the ZIP, 16 bytes into its last entry.
      const sum = zip.lastIndexOf(Buffer.from('PK\x01\x02', 'latin1')) + 16;
      zip.writeUInt32LE((zip.readUInt32LE(sum) ^ 1) >>> 0, sum);
      await expect(inspect(await open(await temp.file(zip)))).rejects.toThrow('dañado o incompleto');
    });

    it('does not take a file that is a link for an attachment', async () => {
      const folder = await folderOfBackups(['soporte-2026-12-01.dump'], null);
      try {
        await symlink(await temp.file('un secreto'), join(folder, 'adjuntos', STORED));
      } catch (error) {
        // Windows only lets some users make one: a folder that is a link is the same to lstat.
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        await symlink(temp.path, join(folder, 'adjuntos', STORED), 'junction');
      }
      expect((await inspect(await open(folder, { onServer: true }))).files).toMatchObject({ found: 0, missing: 1 });
    });
  });

  it('refuses anything else, by what it has and not by its name', async () => {
    for (const content of ['', 'hola', '%PDF-1.7 no es nada de eso']) await expect(open(await temp.file(content, `${++works}.zip`))).rejects.toThrow('no es un paquete de Soporte ni un respaldo');
    await expect(open(await temp.file(await zipOf([{ name: 'foto.png', content: 'x' }])))).rejects.toThrow('no tiene un paquete de Soporte ni un respaldo');
    await expect(open(join(temp.path, 'no-existe.zip'))).rejects.toThrow('ya no está');
  });

  it('leaves what it writes in the folder of the work, for whoever calls to take away', async () => {
    const workFolder = join(temp.path, 'el-trabajo');
    await open(await temp.file(await zipOf([{ name: 'soporte.dump', content: DUMP }])), { workFolder, limits: PACKAGE_LIMITS });
    expect((await readdir(workFolder)).sort()).toEqual(['filas', 'respaldo.dump']);
    expect(Object.keys(TEST_FILES)).toEqual([STORED]);
  });
});
