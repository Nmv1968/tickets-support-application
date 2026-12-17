import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { ticketSearchKey } from '../../common/labels';
import { PERMISSION_KEYS } from '../../common/permissions';
import { MAX_MINUTES, TEXT_MAX } from '../../tickets/ticket-input';
import { isFlat } from './lines';
import { FILE_LINE_BYTES, LAST_NUMBER_MAX, MAX_VALUES, NOT_IN_PACKAGE, PACKAGE_LIMITS, PACKAGE_MIGRATION, PACKAGE_VERSION, TABLES, TABLE_NAMES, appVersion, checkedFile, checkedManifest, checkedRow, references, rowBytes, uniqueKeys } from './package-format';
import type { Manifest } from './package-format';
import { TEST_ROWS, packageEntries } from './testing';

describe('the format of a package', () => {
  // Fails for a table, or a column, that a migration adds and nobody decided whether a package carries.
  it('has every table and every column of the schema, or says why not', () => {
    const undecided = Prisma.dmmf.datamodel.models.flatMap(({ name, fields }) => {
      const left = NOT_IN_PACKAGE[name];
      if (typeof left === 'string') return [];
      const columns: object = (TABLES as Record<string, { columns: object } | undefined>)[name]?.columns ?? {};
      const own = fields.filter(({ kind, name: field }) => kind !== 'object' && field !== 'spaceId').map(({ name: field }) => field);
      return own.filter((field) => !(field in columns) && !(left && field in left)).map((field) => `${name}.${field}`);
    });
    expect(undecided).toEqual([]);
  });

  it('names only what the schema has, and leaves out nothing it carries', () => {
    const fields = new Map(Prisma.dmmf.datamodel.models.map(({ name, fields: all }) => [name, new Map(all.map((field) => [field.name, field]))]));
    for (const [table, { columns }] of Object.entries(TABLES)) {
      for (const [column, { kind, ...more }] of Object.entries<{ kind: string; null?: true }>(columns)) {
        const field = fields.get(table)?.get(column);
        expect([table, column, field?.isRequired]).toEqual([table, column, !more.null]);
        const types: Record<string, string[]> = { Int: ['id', 'count'], String: ['text', 'hour'], Boolean: ['bool'], DateTime: ['time', 'date'], Json: ['json'], Permission: ['permissions'] };
        expect([table, column, types[field?.type ?? ''] ?? ['enum']]).toEqual([table, column, expect.arrayContaining([kind])]);
      }
    }
    for (const [model, left] of Object.entries(NOT_IN_PACKAGE)) {
      expect([model, fields.has(model)]).toEqual([model, true]);
      if (typeof left === 'string') expect(TABLE_NAMES).not.toContain(model);
      else for (const column of Object.keys(left)) expect([model, column, fields.get(model)?.has(column), column in (TABLES as Record<string, { columns: object }>)[model].columns]).toEqual([model, column, true, false]);
    }
  });

  it('never carries a key of AI, who is a superadmin nor the sessions', () => {
    expect(NOT_IN_PACKAGE.AiProviderConfig).toHaveProperty('apiKeyEnc');
    expect(Object.keys(NOT_IN_PACKAGE.User)).toEqual(expect.arrayContaining(['isSuperadmin', 'tokenVersion', 'alertsReadId']));
  });

  // A space that is imported starts with an empty bell: nobody there gave anybody a case yet.
  it('never carries the notices of the bell', () => {
    expect(typeof NOT_IN_PACKAGE.Notice).toBe('string');
    expect(TABLE_NAMES).not.toContain('Notice');
  });

  it('says the last migration there is: a new one is a reason to look at what a package carries', () => {
    const migrations = readdirSync(join(__dirname, '../../../prisma/migrations'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name);
    expect(PACKAGE_MIGRATION).toBe(migrations.sort().at(-1));
  });

  // What the database refuses twice, an import has to find before it writes anything.
  it('knows every unique key of the schema', () => {
    for (const { name, fields, uniqueFields, primaryKey } of Prisma.dmmf.datamodel.models) {
      if (!Object.hasOwn(TABLES, name)) continue;
      const keys = [...uniqueFields, ...(primaryKey ? [primaryKey.fields] : []), ...fields.filter(({ isUnique }) => isUnique).map((field) => [field.name])];
      const own = keys.map((key) => key.filter((column) => column !== 'spaceId')).filter((key) => key.length > 0 && !key.includes('id'));
      const known = uniqueKeys(name as keyof typeof TABLES).map((key) => [...key]);
      expect([name, known]).toEqual([name, expect.arrayContaining(own)]);
      expect(known).toHaveLength(new Set(own.map((key) => key.join())).size);
    }
  });

  // The columns of PostgreSQL with a length, and the ones of an index, which holds 2,704 bytes.
  it('has a limit for every text that the database has one for', () => {
    const limits = (table: keyof typeof TABLES) => TABLES[table].columns as Record<string, { kind: string; max?: number }>;
    for (const { name, fields } of Prisma.dmmf.datamodel.models) {
      if (!Object.hasOwn(TABLES, name)) continue;
      const columns = limits(name as keyof typeof TABLES);
      for (const { name: field, nativeType } of fields) {
        if (nativeType?.[0] === 'VarChar') expect([name, field, columns[field].max]).toEqual([name, field, Number(nativeType[1][0])]);
      }
      for (const column of uniqueKeys(name as keyof typeof TABLES).flat()) {
        if (columns[column].kind === 'text') expect([name, column, columns[column].max]).toEqual([name, column, 500]);
      }
    }
  });

  // Without one, a package of 1.6 MB had texts enough to take all the memory of the API.
  it('has a limit for every other text too, and a short one for what is kept in memory until the import ends', () => {
    const limits = (table: keyof typeof TABLES) => Object.entries<{ kind: string; max?: number }>(TABLES[table].columns).filter(([, { kind }]) => kind === 'text' || kind === 'json');
    for (const table of TABLE_NAMES) {
      for (const [column, { max = Infinity }] of limits(table)) expect([table, column, max <= (table === 'Setting' && column === 'value' ? 1_000_000 : 20_000)]).toEqual([table, column, true]);
    }
    for (const table of ['User', 'SpaceRole', 'Membership', 'SystemModule', 'AiProviderConfig'] as const) {
      for (const [column, { max = Infinity }] of limits(table)) expect([table, column, max <= 500]).toEqual([table, column, true]);
    }
  });

  // Each line is read whole and parsed: the limit of a logo for all of them let two lines end the API.
  it('has room in a line for the longest row of each table, and not for many more', () => {
    const control = '\u001f';
    const longest = ({ kind, max, values }: { kind: string; max?: number; values?: readonly string[] }): unknown => {
      if (kind === 'text') return control.repeat(max!);
      // The quotes of a JSON inside of another one have a backslash each.
      if (kind === 'json') return JSON.stringify('"'.repeat(max! / 2 - 1));
      if (kind === 'permissions') return [...PERMISSION_KEYS];
      return { id: 2_147_483_647, count: max ?? 2_147_483_647, bool: false, time: '2026-03-01T10:00:00.000Z', date: '2026-03-01', hour: '23:59', enum: values?.[0] }[kind];
    };
    for (const table of TABLE_NAMES) {
      const row = Object.fromEntries(Object.entries<Parameters<typeof longest>[0]>(TABLES[table].columns).map(([column, what]) => [column, longest(what)]));
      expect(() => checkedRow(table, row, 1)).not.toThrow();
      const line = Buffer.from(JSON.stringify(row));
      expect([table, line.length <= rowBytes(table), isFlat(line, MAX_VALUES)]).toEqual([table, true, true]);
      expect([table, rowBytes(table) <= (table === 'Setting' ? 7_000_000 : 1_000_000)]).toEqual([table, true]);
    }
    const file = { name: 'a'.repeat(500), bytes: PACKAGE_LIMITS.attachmentBytes, sha256: 'a'.repeat(64) };
    expect(JSON.stringify(file).length).toBeLessThan(FILE_LINE_BYTES);
  });

  it('has each table after the ones its rows name', () => {
    for (const table of TABLE_NAMES) {
      for (const [, of] of references(table)) expect(TABLE_NAMES.indexOf(of)).toBeLessThanOrEqual(TABLE_NAMES.indexOf(table));
    }
  });

  it('knows the version of the application', () => expect(appVersion()).toMatch(/^\d+\.\d+\.\d+/));
});

describe('a row of a package', () => {
  const [ticket] = TEST_ROWS.Ticket;

  it('is the known columns, and nothing else of what it has', () => {
    expect(checkedRow('Ticket', { ...ticket, spaceId: 1, otra: 'cosa' }, 1)).toEqual(ticket);
    // Whatever it says, nobody arrives as a superadmin.
    expect(checkedRow('User', { ...TEST_ROWS.User[0], isSuperadmin: true, tokenVersion: 9 }, 1)).toEqual(TEST_ROWS.User[0]);
  });

  it.each<[string, object]>([
    ['id', { id: '100' }],
    ['id', { id: 0 }],
    ['id', { id: 3_000_000_000 }],
    ['number', { number: 1.5 }],
    ['number', { number: -1 }],
    ['date', { date: '2026-02-30' }],
    ['createdAt', { createdAt: '2026-03-01' }],
    ['createdAt', { createdAt: '2026-13-01T10:00:00.000Z' }],
    ['createdAt', { createdAt: null }],
    ['createdAt', { createdAt: '9999-12-31T10:00:00.000Z' }],
    ['date', { date: '0000-03-01' }],
    ['time', { time: '99:99' }],
    ['time', { time: '8:45' }],
    ['description', { description: 'con un \u0000 dentro' }],
    ['description', { description: { texto: 'no' } }],
    ['status', { status: 'OTRO' }],
    ['status', { status: 'toString' }],
    ['aiGenerated', { aiGenerated: 1 }],
    ['companyId', { companyId: null }],
  ])('is refused with a %s that is not one: %j', (column, wrong) => {
    expect(() => checkedRow('Ticket', { ...ticket, ...wrong }, 4)).toThrow(`la fila 4 de data/Ticket.jsonl tiene un valor que no vale en «${column}»`);
  });

  // A package made before a responsible could be linked to a user: none of its responsibles is.
  it('reads a responsible of a package made before the link as linked to nobody', () => {
    const assignee = { id: 3, name: 'Ana', nameKey: 'ana', active: true, createdAt: ticket.createdAt };
    expect(checkedRow('Assignee', assignee, 1)).toEqual({ ...assignee, userId: null });
    expect(checkedRow('Assignee', { ...assignee, userId: 10 }, 1)).toEqual({ ...assignee, userId: 10 });
    expect(() => checkedRow('Assignee', { ...assignee, userId: 'ana' }, 2)).toThrow('la fila 2 de data/Assignee.jsonl tiene un valor que no vale en «userId»');
  });

  it('is refused without one of its columns, and when it is no object', () => {
    expect(() => checkedRow('Ticket', { ...ticket, description: undefined }, 2)).toThrow('no tiene «description»');
    for (const value of [null, [], 'texto', 3]) expect(() => checkedRow('Ticket', value, 2)).toThrow('no es un objeto');
  });

  it('is refused with what does not fit in the database, with the table, the column and the value', () => {
    const type = { id: 1, name: 'Falla', nameKey: 'falla', color: '#e5484d', active: true, createdAt: ticket.createdAt };
    expect(checkedRow('SupportType', type, 1)).toEqual(type);
    expect(() => checkedRow('SupportType', { ...type, color: '#e5484d00' }, 3)).toThrow('la fila 3 de data/SupportType.jsonl tiene un texto demasiado largo («#e5484d00») en «color»');
    expect(() => checkedRow('Ticket', { ...ticket, time: '08:45:00' }, 1)).toThrow('demasiado largo («08:45:00») en «time»');
    const company = TEST_ROWS.Company[0];
    expect(() => checkedRow('Company', { ...company, name: `\u001b[2J${'a'.repeat(600)}` }, 1)).toThrow(`(«\ufffd[2J${'a'.repeat(36)}…») en «name»`);
    expect(checkedRow('Company', { ...company, name: 'ñ'.repeat(500) }, 1).name).toHaveLength(500);
    // What a case takes here, in its worst letters: the search has three for each one of these.
    const searchText = ticketSearchKey('각'.repeat(200), '각'.repeat(TEXT_MAX));
    expect(searchText.length).toBeGreaterThan(3 * TEXT_MAX);
    expect(checkedRow('Ticket', { ...ticket, searchText }, 1)).toMatchObject({ searchText });
    expect(() => checkedRow('Ticket', { ...ticket, description: 'a'.repeat(20_001) }, 2)).toThrow(`la fila 2 de data/Ticket.jsonl tiene un texto demasiado largo («${'a'.repeat(40)}…») en «description»`);
    // PostgreSQL has no year 0.
    expect(() => checkedRow('Company', { ...company, createdAt: '0000-03-01T10:00:00.000Z' }, 1)).toThrow('«createdAt»');
  });

  // The counter of the space goes on from the highest one: from there no case could be registered.
  it('is refused with a number that leaves no room for more cases', () => {
    expect(checkedRow('Ticket', { ...ticket, number: LAST_NUMBER_MAX }, 1).number).toBe(2_000_000_000);
    expect(() => checkedRow('Ticket', { ...ticket, number: 2_147_483_647 }, 1)).toThrow('un número demasiado alto (2147483647) en «number»');
  });

  // With them the case could be imported, and then neither its timer stopped nor the case closed.
  it('is refused with numbers that the application could not go on from', () => {
    expect(checkedRow('Ticket', { ...ticket, estimatedMinutes: MAX_MINUTES, spentMinutes: 3 * MAX_MINUTES }, 1)).toMatchObject({ estimatedMinutes: 1_000_000, spentMinutes: 3_000_000 });
    expect(() => checkedRow('Ticket', { ...ticket, estimatedMinutes: MAX_MINUTES + 1 }, 1)).toThrow('un número demasiado alto (1000001) en «estimatedMinutes»');
    expect(() => checkedRow('Ticket', { ...ticket, spentMinutes: 2_147_483_647 }, 1)).toThrow('un número demasiado alto (2147483647) en «spentMinutes»');
    expect(() => checkedRow('Attachment', { ...TEST_ROWS.Attachment[0], size: 2_147_483_647 }, 1)).toThrow('un número demasiado alto (2147483647) en «size»');
  });

  // A spreadsheet dates the notes and the last activity of its cases with the day they say, whatever it is.
  it('takes the typing mistakes that the application does', () => {
    for (const year of ['1026', '9026']) {
      const mistaken = { ...ticket, date: `${year}-03-01`, promisedDate: '9999-12-31', lastActivityAt: `${year}-03-01T12:00:00.000Z`, time: '23:59' };
      expect(checkedRow('Ticket', mistaken, 1)).toEqual(mistaken);
      const note = { ...TEST_ROWS.TicketNote[0], createdAt: `${year}-03-01T12:00:00.000Z` };
      expect(checkedRow('TicketNote', note, 1)).toEqual(note);
    }
  });

  it('is refused with a permission there is not, or a JSON that is not one', () => {
    expect(() => checkedRow('SpaceRole', { ...TEST_ROWS.SpaceRole[0], permissions: ['casos.ver', 'todo'] }, 1)).toThrow('permissions');
    expect(() => checkedRow('UserPreference', { userId: 1, key: 'a', value: '{"a":', updatedAt: ticket.updatedAt }, 1)).toThrow('value');
  });
});

describe('the manifest of a package', () => {
  const text = (change: (manifest: Manifest) => object = (same) => same): string => packageEntries({ manifest: change }).at(-1)!.content as string;

  it('is read whole', () => {
    expect(checkedManifest(text())).toMatchObject({ space: { slug: 'soporte', name: 'Soporte Ficticio', lastTicketNumber: 15 }, includes: { passwords: false }, tables: { Ticket: { rows: 1 } } });
  });

  it.each<[string, (manifest: Manifest) => object]>([
    ['a later version of the format', (manifest) => ({ ...manifest, version: PACKAGE_VERSION + 1, app: '3.1.0' })],
    ['a later migration', (manifest) => ({ ...manifest, migration: '20991231000000_otra', app: '3.1.0' })],
  ])('of %s is refused, with the version that reads it', (_, change) => {
    expect(() => checkedManifest(text(change))).toThrow('Actualiza esta instalación a la 3.1.0 o a una posterior');
  });

  it('of an earlier migration is read', () => {
    expect(checkedManifest(text((manifest) => ({ ...manifest, migration: '20261216150000_alerts' }))).migration).toBe('20261216150000_alerts');
  });

  it.each<[string, (manifest: Manifest) => unknown]>([
    ['no object', () => []],
    ['another format', (manifest) => ({ ...manifest, format: 'otro' })],
    ['a version that is no number', (manifest) => ({ ...manifest, version: '1' })],
    ['a migration that is not one', (manifest) => ({ ...manifest, migration: '../otra' })],
    ['no space', (manifest) => ({ ...manifest, space: undefined })],
    ['no tables', (manifest) => ({ ...manifest, tables: undefined })],
    ['a table missing', (manifest) => ({ ...manifest, tables: { ...manifest.tables, TicketNote: undefined } })],
    ['a hash that is not one', (manifest) => ({ ...manifest, tables: { ...manifest.tables, Ticket: { ...manifest.tables.Ticket, sha256: 'abc' } } })],
    ['a size below zero', (manifest) => ({ ...manifest, attachments: { ...manifest.attachments, bytes: -1 } })],
    ['the list of the attachments inside', (manifest) => ({ ...manifest, attachments: [] })],
    ['an identifier of more than a space has', (manifest) => ({ ...manifest, space: { ...manifest.space, slug: 'a'.repeat(41) } })],
    ['a name of more than a space has', (manifest) => ({ ...manifest, space: { ...manifest.space, name: 'a'.repeat(81) } })],
  ])('with %s is refused', (_, change) => {
    expect(() => checkedManifest(text(change as (manifest: Manifest) => object))).toThrow(expect.objectContaining({ name: 'PackageError' }) as Error);
  });

  it('with a counter that leaves no room for more cases is refused', () => {
    const counter = (lastTicketNumber: number) => text((manifest) => ({ ...manifest, space: { ...manifest.space, lastTicketNumber } }));
    expect(checkedManifest(counter(LAST_NUMBER_MAX)).space.lastTicketNumber).toBe(2_000_000_000);
    expect(() => checkedManifest(counter(2_147_483_647))).toThrow('el número del último caso (2147483647) es demasiado alto');
  });

  it('has the files apart, each one with its name, its size and its hash', () => {
    const file = { name: 'uno.txt', bytes: 3, sha256: 'a'.repeat(64) };
    expect(checkedFile({ ...file, otra: 'cosa' }, 1)).toEqual(file);
    for (const wrong of [null, [], { ...file, name: 1 }, { ...file, bytes: -1 }, { ...file, bytes: 1.5 }, { ...file, sha256: 'A'.repeat(64) }]) {
      expect(() => checkedFile(wrong, 7)).toThrow('la línea 7 de attachments.jsonl no dice qué archivo es');
    }
  });

  it('that is no JSON is refused', () => expect(() => checkedManifest('{"format":')).toThrow('no es un paquete de Soporte'));
});
