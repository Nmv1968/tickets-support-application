import { readFileSync } from 'node:fs';
import { Prisma, PrismaClient } from '@prisma/client';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The default of `spaceId` since the migration 20261214120000_space_guc_defaults (docs/multi-tenant.md,
// phase 1C, 2 and 3.4), on a real PostgreSQL: a new row takes the space its transaction names in the
// setting app.space_id (set_config(..., true)), and without one it is refused, never written in space
// 1. Also that the setting lasts only until its transaction ends, which is why the default reads it
// through NULLIF, and that the rows created nested in a case take the space of the case. Connected as
// the owner of the tables: the default holds for any role, and there is no row-level security yet
// (phase 1F). Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

/**
 * The default of `spaceId` as PostgreSQL stores it (pg_get_expr), and as schema.prisma has to say it,
 * byte for byte, for `prisma migrate diff` to find no difference (docs/multi-tenant-spikes.md, S3).
 */
const SPACE_DEFAULT = "(NULLIF(current_setting('app.space_id'::text, true), ''::text))::integer";

/** The 14 tables of a space (docs/multi-tenant.md 2). */
const SPACE_TABLES = [
  'AiProviderConfig',
  'Assignee',
  'Attachment',
  'Company',
  'Setting',
  'SlaPolicy',
  'SupportType',
  'SystemModule',
  'Ticket',
  'TicketAssignee',
  'TicketHistory',
  'TicketNote',
  'TicketSupportType',
  'UserPreference',
] as const;

type SpaceTable = (typeof SPACE_TABLES)[number];

/** Rows of space 2, written with their space, that the rows of the tests point at. */
interface Rows {
  user: number;
  company: number;
  assignee: number;
  supportType: number;
  ticket: number;
}

/** A new case of the company of `rows`, with the number `number`, without its space. */
const newCase = (rows: Rows, number: number) => ({
  number,
  date: new Date('2026-12-01T00:00:00Z'),
  companyId: rows.company,
  description: 'Caso de prueba del espacio de la transacción',
  searchText: 'caso de prueba del espacio de la transaccion',
});

/** One new row of a table of a space, written without `spaceId`: what it gets comes from the default. */
type Write = (db: PrismaClient, rows: Rows) => Prisma.PrismaPromise<{ spaceId: number }>;

const spaceOnly = { select: { spaceId: true } } as const;

/** A row of each table of a space, without its space. Each goes in once, in space 2: a second one would repeat a key unique in its space. */
const WRITES: Record<SpaceTable, Write> = {
  AiProviderConfig: (db) => db.aiProviderConfig.create({ data: { provider: 'falso-guc', model: 'modelo-falso' }, ...spaceOnly }),
  Assignee: (db) => db.assignee.create({ data: { name: 'Responsable Guc', nameKey: 'responsable guc' }, ...spaceOnly }),
  Attachment: (db, rows) =>
    db.attachment.create({
      data: { ticketId: rows.ticket, filename: 'nota.txt', storedName: 'dddddddd-dddd-dddd-dddd-dddddddddddd.txt', mime: 'text/plain', size: 1 },
      ...spaceOnly,
    }),
  Company: (db) => db.company.create({ data: { name: 'Empresa Guc', sortKey: 'empresa guc' }, ...spaceOnly }),
  Setting: (db) => db.setting.create({ data: { key: 'guc', value: 'valor' }, ...spaceOnly }),
  SlaPolicy: (db) => db.slaPolicy.create({ data: { priority: 'LOW', hours: 72 }, ...spaceOnly }),
  SupportType: (db) => db.supportType.create({ data: { name: 'Consulta Guc', nameKey: 'consulta guc', color: '#0000aa' }, ...spaceOnly }),
  SystemModule: (db) => db.systemModule.create({ data: { name: 'Inventario', nameKey: 'inventario' }, ...spaceOnly }),
  Ticket: (db, rows) => db.ticket.create({ data: newCase(rows, 101), ...spaceOnly }),
  TicketAssignee: (db, rows) => db.ticketAssignee.create({ data: { ticketId: rows.ticket, assigneeId: rows.assignee }, ...spaceOnly }),
  TicketHistory: (db, rows) => db.ticketHistory.create({ data: { ticketId: rows.ticket, field: 'status' }, ...spaceOnly }),
  TicketNote: (db, rows) => db.ticketNote.create({ data: { ticketId: rows.ticket, text: 'Nota', searchText: 'nota' }, ...spaceOnly }),
  TicketSupportType: (db, rows) => db.ticketSupportType.create({ data: { ticketId: rows.ticket, supportTypeId: rows.supportType }, ...spaceOnly }),
  UserPreference: (db, rows) => db.userPreference.create({ data: { userId: rows.user, key: 'columnas', value: ['fecha'] }, ...spaceOnly }),
};

/** The statement that names the space of its transaction, as the API runs it: the id as text (S4). */
const setSpace = (db: PrismaClient, space: string): Prisma.PrismaPromise<number> => db.$executeRaw`SELECT set_config('app.space_id', ${space}, true)`;

/** What Prisma says of a rejected statement: its code and what it names, or the message of an error it does not know. */
async function failureOf(work: Promise<unknown>): Promise<Record<string, unknown>> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (error === undefined) return { failed: false };
  if (error instanceof Prisma.PrismaClientKnownRequestError) return { code: error.code, meta: error.meta ?? {} };
  if (error instanceof Error) return { message: error.message };
  return { thrown: error };
}

/** A write of a model without a space fails on the NOT NULL of `spaceId`: P2011. */
async function expectNoSpaceRefusal(work: Promise<unknown>): Promise<void> {
  expect(await failureOf(work)).toMatchObject({ code: 'P2011', meta: { constraint: ['spaceId'] } });
}

/** A statement of SQL without a space fails on the NOT NULL of `spaceId`: 23502, which Prisma reports as P2010. */
async function expectNoSpaceRefusalInSql(work: Promise<unknown>): Promise<void> {
  expect(await failureOf(work)).toMatchObject({ code: 'P2010', meta: { code: '23502' } });
}

/** The default of `spaceId` each model of schema.prisma gives, as written there. */
function schemaDefaults(): Record<string, string | undefined> {
  const schema = readFileSync(SCHEMA, 'utf8').replace(/\r\n/g, '\n');
  const models = [...schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)];
  return Object.fromEntries(models.map(([, model, body]) => [model, /^\s+spaceId\s+Int\s+(.*?)\s*$/m.exec(body)?.[1]]));
}

/** The setting app.space_id where the statement runs, and its connection. */
interface Setting {
  value: string | null;
  pid: number;
}

const readSetting = (db: PrismaClient): Prisma.PrismaPromise<Setting[]> =>
  db.$queryRaw<Setting[]>`SELECT current_setting('app.space_id', true) AS value, pg_backend_pid() AS pid`;

describeDatabase(__filename, 'the space of a new row (migration 20261214120000_space_guc_defaults)', () => {
  let db: TestDatabase | undefined;
  let client: PrismaClient;
  let rows: Rows;

  beforeAll(async () => {
    db = await createTestDatabase('guc');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    client = new PrismaClient({ datasourceUrl: db.url });

    // Space 2, so that a row that takes its space from the setting cannot pass for one that took the 1
    // of phase 1B. What the tests point at is written with its space, without the setting.
    await client.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    await client.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
    const user = await client.user.create({ data: { username: 'usuario-guc', name: 'Usuario Guc' } });
    const company = await client.company.create({ data: { spaceId: 2, name: 'Empresa Base', sortKey: 'empresa base' } });
    const assignee = await client.assignee.create({ data: { spaceId: 2, name: 'Responsable Base', nameKey: 'responsable base' } });
    const supportType = await client.supportType.create({ data: { spaceId: 2, name: 'Falla Base', nameKey: 'falla base', color: '#aa0000' } });
    const partial = { user: user.id, company: company.id, assignee: assignee.id, supportType: supportType.id, ticket: 0 };
    const ticket = await client.ticket.create({ data: { ...newCase(partial, 1), spaceId: 2 } });
    rows = { ...partial, ticket: ticket.id };
  }, SLOW_MS);

  afterAll(async () => {
    await client?.$disconnect();
    await db?.drop();
  }, SLOW_MS);

  describe('the default of spaceId', () => {
    let columns: Record<string, { default: string | null; nullable: string }>;
    let schema: Record<string, string | undefined>;

    beforeAll(async () => {
      const found = await client.$queryRaw<{ table: string; default: string | null; nullable: string }[]>`
        SELECT table_name AS "table", column_default AS "default", is_nullable AS nullable
        FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'spaceId'`;
      columns = Object.fromEntries(found.map(({ table, ...column }) => [table, column]));
      schema = schemaDefaults();
    });

    // A table left out of the migration, or a model of schema.prisma with another text, shows here by
    // name; `prisma migrate diff` would only say that something differs.
    it.each(SPACE_TABLES)('%s: NOT NULL, with the space of the transaction as its default, in the database and in schema.prisma', (table) => {
      expect({ table, database: columns[table], schema: schema[table] }).toEqual({
        table,
        database: { default: SPACE_DEFAULT, nullable: 'NO' },
        schema: `@default(dbgenerated("${SPACE_DEFAULT}"))`,
      });
    });

    it('is the one of every NOT NULL spaceId of the database: a table of a space added later fails closed too', () => {
      const others = Object.entries(columns).filter(([, column]) => column.nullable === 'NO' && column.default !== SPACE_DEFAULT);
      expect(others).toEqual([]);
    });
  });

  describe('a row of a space', () => {
    it.each(SPACE_TABLES)('%s: written without a space, is refused (P2011)', async (table) => {
      await expectNoSpaceRefusal(WRITES[table](client, rows));
    });

    it.each(SPACE_TABLES)('%s: written in a transaction that set app.space_id, takes that space', async (table) => {
      const [, row] = await client.$transaction([setSpace(client, '2'), WRITES[table](client, rows)]);
      expect(row).toEqual({ spaceId: 2 });
    });

    it('createMany: refuses every row without a space, and gives each the space of its transaction', async () => {
      const data = [
        { name: 'Empresa Lote A', sortKey: 'empresa lote a' },
        { name: 'Empresa Lote B', sortKey: 'empresa lote b' },
      ];
      await expectNoSpaceRefusal(client.company.createMany({ data }));
      expect(await client.company.count({ where: { sortKey: { startsWith: 'empresa lote' } } })).toBe(0);

      const [, created] = await client.$transaction([setSpace(client, '2'), client.company.createManyAndReturn({ data, select: { spaceId: true } })]);
      expect(created).toEqual([{ spaceId: 2 }, { spaceId: 2 }]);
    });

    it('in an interactive transaction (as tenantTransaction runs one), every write after set_config takes its space', async () => {
      const written = await client.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.space_id', ${'2'}, true)`;
        const company = await tx.company.create({ data: { name: 'Empresa Interactiva', sortKey: 'empresa interactiva' } });
        const ticket = await tx.ticket.create({ data: newCase({ ...rows, company: company.id }, 102), select: { spaceId: true } });
        return [company.spaceId, ticket.spaceId];
      });
      expect(written).toEqual([2, 2]);
    });

    it('in SQL: an INSERT without a space is refused (23502), and with set_config in its transaction takes that space', async () => {
      await expectNoSpaceRefusalInSql(client.$executeRaw`INSERT INTO "Company" ("name", "sortKey") VALUES ('Empresa Sql', 'empresa sql')`);

      const [, inserted] = await client.$transaction([
        setSpace(client, '1'),
        client.$queryRaw<{ spaceId: number }[]>`INSERT INTO "Company" ("name", "sortKey") VALUES ('Empresa Sql', 'empresa sql') RETURNING "spaceId"`,
      ]);
      expect(inserted).toEqual([{ spaceId: 1 }]);
    });
  });

  // set_config(..., true) is local to its transaction: the connection goes back to the pool without
  // the space, and the next statement on it, of any request, does not inherit it (spikes S1 and S4).
  // It does not go back to NULL, though, but to '': hence the NULLIF of the default (and of
  // app_space_id() in phase 1F).
  describe('the setting app.space_id', () => {
    let single: PrismaClient;

    beforeAll(() => {
      // One connection: every statement runs on the same backend, the first one on a new backend.
      const url = new URL(db!.url);
      url.searchParams.set('connection_limit', '1');
      single = new PrismaClient({ datasourceUrl: url.href });
    });

    afterAll(async () => {
      await single?.$disconnect();
    });

    it("is NULL on a new connection, the space inside its transaction, and '' (not NULL) on the same connection after it", async () => {
      const [fresh] = await readSetting(single);
      const [, [inside]] = await single.$transaction([setSpace(single, '2'), readSetting(single)]);
      const [after] = await readSetting(single);

      expect({ fresh, inside, after }).toEqual({
        fresh: { value: null, pid: fresh.pid },
        inside: { value: '2', pid: fresh.pid },
        after: { value: '', pid: fresh.pid },
      });
    });

    it("with '' left on the connection, a row without a space is still refused as one without a space, thanks to NULLIF", async () => {
      await single.$transaction([setSpace(single, '2'), readSetting(single)]);
      const [left] = await readSetting(single);
      expect(left.value).toBe('');

      // Without NULLIF the default would cast '' and fail with another error, 22P02.
      expect(await failureOf(single.$queryRaw`SELECT current_setting('app.space_id', true)::integer AS space`)).toMatchObject({
        code: 'P2010',
        meta: { code: '22P02' },
      });
      await expectNoSpaceRefusal(WRITES.Company(single, rows));
      await expectNoSpaceRefusalInSql(single.$executeRaw`INSERT INTO "Company" ("name", "sortKey") VALUES ('Empresa Vacía', 'empresa vacia')`);
      expect(await readSetting(single)).toEqual([{ value: '', pid: left.pid }]);
    });
  });

  // The rows created inside the create or the update of a case (tickets.service.ts, ticket-update.ts)
  // do not use the default: the key of two columns (ticketId, spaceId) is a relation of Prisma, which
  // gives each child the space of its case, read from the RETURNING of the case (spike S2).
  describe('the rows created nested in a case', () => {
    /** Rows of every relation of a case, without their space; `number` keeps the name of the file unique. */
    const children = (number: number) => ({
      notes: { create: [{ text: 'Nota anidada', searchText: 'nota anidada', authorId: rows.user }] },
      history: { create: [{ field: 'status', oldValue: null, newValue: 'PENDING', userId: rows.user }] },
      assignees: { create: [{ assigneeId: rows.assignee }] },
      supportTypes: { create: [{ supportTypeId: rows.supportType }] },
      attachments: {
        create: [{ filename: 'captura.png', storedName: `cccccccc-cccc-cccc-cccc-${String(number).padStart(12, '0')}.png`, mime: 'image/png', size: 10 }],
      },
    });
    const include = { notes: true, history: true, assignees: true, supportTypes: true, attachments: true } as const;

    /** The spaces of the children of a case, by relation. */
    const spacesOf = (ticket: Prisma.TicketGetPayload<{ include: typeof include }>) => ({
      case: ticket.spaceId,
      notes: ticket.notes.map((row) => row.spaceId),
      history: ticket.history.map((row) => row.spaceId),
      assignees: ticket.assignees.map((row) => row.spaceId),
      supportTypes: ticket.supportTypes.map((row) => row.spaceId),
      attachments: ticket.attachments.map((row) => row.spaceId),
    });
    const allIn = (space: number) => ({ case: space, notes: [space], history: [space], assignees: [space], supportTypes: [space], attachments: [space] });

    it('take the space of a case that took its own from set_config, in a batch transaction', async () => {
      const [, ticket] = await client.$transaction([
        setSpace(client, '2'),
        client.ticket.create({ data: { ...newCase(rows, 201), ...children(201) }, include }),
      ]);
      expect(spacesOf(ticket)).toEqual(allIn(2));
    });

    // With the setting in space 1, children that took the default would point at the case in a space
    // it is not in, and the key of two columns would refuse them (P2003).
    it('take the space of their case, not the one of the setting', async () => {
      const [, ticket] = await client.$transaction([
        setSpace(client, '1'),
        client.ticket.create({ data: { ...newCase(rows, 202), spaceId: 2, ...children(202) }, include }),
      ]);
      expect(spacesOf(ticket)).toEqual(allIn(2));
    });

    // As ticket-update.ts adds a note and the history of a change. Without a setting, children that
    // took the default would be refused (P2011).
    it('created in the update of a case, without a setting, take the space of the case', async () => {
      const { id } = await client.ticket.create({ data: { ...newCase(rows, 203), spaceId: 2 }, select: { id: true } });
      const updated = await client.ticket.update({
        where: { id },
        data: {
          notes: { create: [{ text: 'Nota al editar', searchText: 'nota al editar' }] },
          history: { create: [{ field: 'priority', newValue: 'HIGH' }] },
        },
        include: { notes: true, history: true },
      });
      expect({ case: updated.spaceId, notes: updated.notes.map((row) => row.spaceId), history: updated.history.map((row) => row.spaceId) }).toEqual({
        case: 2,
        notes: [2],
        history: [2],
      });
    });
  });
});
