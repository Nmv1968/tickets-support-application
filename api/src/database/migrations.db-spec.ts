import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { ticketCode } from '../common/labels';
import { readDefaultSpaceId } from '../spaces/default-space';
import { MIGRATIONS, SCHEMA, createTestDatabase, describeDatabase, pgRestore, prismaCli, withClient, withSettings } from './testing';
import type { CommandRun, TestDatabase } from './testing';

// The migrations as an installation runs them: `prisma migrate deploy` when the API container starts
// (api/Dockerfile). Once over an empty database, as a new installation; once over the backup of a
// v1 installation (e2e/fixtures/v1, made by `npm run fixture:v1` in e2e/), as an update. The CI also
// compares the migrations with schema.prisma over an empty database (migrate diff, ci.yml); what
// only this spec sees is that they apply over the data and the history of an installation in use,
// and that no row of it, nor what it says, is lost or changed on the way. Run with `npm run test:db`
// (see database/testing.ts).

/** The backup of a v1 installation, and what fixture.json says is in it. */
const FIXTURE_DIR = join(__dirname, '..', '..', '..', 'e2e', 'fixtures', 'v1');

/**
 * What an update must keep of the data of a v1, as one JSON document: the SQL the suite "upgrade"
 * of e2e reads before and after an update (see the file). A phase that changes a table or a column
 * of v1 changes that file in its pull request, so that it reads the v1 value from both schemas.
 */
const INVARIANTS_SQL = join(__dirname, '..', '..', '..', 'e2e', 'scripts', 'upgrade-invariants.sql');

/** What this spec reads of fixture.json. The secrets and passwords in it change on each regeneration: none is written here. */
interface Fixture {
  postgres: { image: string };
  dump: { file: string; sha256: string };
  /** The migrations of v1, all applied in the dump. */
  migrations: string[];
  /** Rows of each table of the dump, `_prisma_migrations` included. */
  counts: Record<string, number>;
  /** `last_value` of each sequence of the dump. */
  sequences: Record<string, number>;
  tickets: { codes: string[]; nextCode: string };
  /** The users of v1, by id, with the role of each. */
  users: { id: number; username: string; role: 'ADMIN' | 'AGENT'; active: boolean }[];
  /** The assistant user of the MCP server, one of `users`. */
  mcpUser: { username: string };
}

/** A first run, of the database itself, can pull the image of pg_restore and replay every migration. */
const SLOW_MS = 300_000;
const COMMAND_MS = 120_000;

/** The migrations of this checkout, oldest first: the folders of prisma/migrations. */
const writtenMigrations = (): string[] =>
  readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

/** What INVARIANTS_SQL answers. Only the parts this spec looks at on their own are named; it compares all of them. */
interface Invariants {
  migrations: string[];
  cases: { code: string; contentMd5: string }[];
  [part: string]: unknown;
}

/** What INVARIANTS_SQL answers on the database of `db`: one value of type `json`, which Prisma gives parsed. */
async function readInvariants(db: PrismaClient): Promise<Invariants> {
  // eslint-disable-next-line no-restricted-properties -- the SQL is a file of the repository and takes no value (see eslint.config.mjs)
  const [row] = await db.$queryRawUnsafe<Record<string, Invariants>[]>(readFileSync(INVARIANTS_SQL, 'utf8'));
  return Object.values(row)[0];
}

/** The migrations the database has applied, oldest first. A failed or rolled back one is not. */
const appliedMigrations = async (db: PrismaClient): Promise<string[]> =>
  (
    await db.$queryRaw<{ name: string }[]>`
      SELECT migration_name AS name FROM _prisma_migrations
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
      ORDER BY migration_name`
  ).map((row) => row.name);

/**
 * The command ended with exit code 0, after printing something that matches `printed` if given.
 * Checked as one text, exit code first, so that a failure shows all the command printed: a diff of
 * objects would leave out an output that expect.any(String) accepted.
 */
function expectSucceeded(run: CommandRun, printed?: RegExp): void {
  expect(`exit code ${run.status}\n${run.output}`).toMatch(new RegExp(`^exit code 0\\n[\\s\\S]*${printed?.source ?? ''}`));
}

/** `migrate deploy` with the schema of this checkout. */
const deploy = (db: TestDatabase): CommandRun => prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);

/**
 * Prisma finds no migration left to apply, and the database it looked at is `db`: a DATABASE_URL
 * of an api/.env winning over the one given would show here.
 */
function expectUpToDate(db: TestDatabase): void {
  expectSucceeded(prismaCli(['migrate', 'status', '--schema', SCHEMA], db.url), new RegExp(`database "${db.name}"[\\s\\S]*Database schema is up to date!`));
}

/** The database has exactly the tables, columns, indexes and keys of schema.prisma: an empty migration from it to the schema (exit code 2 otherwise). */
function expectSameAsSchema(db: TestDatabase): void {
  expectSucceeded(prismaCli(['migrate', 'diff', '--from-schema-datasource', SCHEMA, '--to-schema-datamodel', SCHEMA, '--exit-code'], db.url));
}

/** The version of the sessions of each user, by id: a session of v1 stands while it does not change. Both columns are in either schema. */
const tokenVersions = (db: PrismaClient): Promise<{ id: number; tokenVersion: number }[]> => db.user.findMany({ select: { id: true, tokenVersion: true }, orderBy: { id: 'asc' } });

const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

/** The entries of `record` for `keys`, missing ones as undefined, so that a missing one shows in the comparison. */
const pick = <T>(record: Record<string, T>, keys: string[]): Record<string, T | undefined> => Object.fromEntries(keys.map((key) => [key, record[key]]));

describeDatabase(__filename, 'the migrations', () => {
  describe('over an empty database, as a new installation', () => {
    let db: TestDatabase | undefined;
    let deployed: CommandRun;

    beforeAll(async () => {
      db = await createTestDatabase('empty');
      // As docker-compose.yml starts the server: in the time zone of the team, and not in UTC.
      await withSettings(
        db.url,
        { database: db.name },
        (client) => client.$executeRaw`DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_setting('test.database'), 'America/Guayaquil'); END $$`,
      );
      deployed = deploy(db);
    }, SLOW_MS);

    afterAll(async () => {
      await db?.drop();
    }, COMMAND_MS);

    it('apply, every one of them', async () => {
      expectSucceeded(deployed);
      expect(await withClient(db!.url, appliedMigrations)).toEqual(writtenMigrations());
    });

    it(
      'leave it up to date and the same as schema.prisma',
      () => {
        expectUpToDate(db!);
        expectSameAsSchema(db!);
      },
      COMMAND_MS,
    );

    it('say when space 1 was made in UTC, as the API reads every date', async () => {
      const space = await withClient(db!.url, (client) => client.space.findUniqueOrThrow({ where: { id: 1 }, select: { createdAt: true } }));

      const age = Date.now() - space.createdAt.getTime();
      expect(Math.abs(age)).toBeLessThan(SLOW_MS);
    });
  });

  describe('over the backup of a v1 installation, as an update', () => {
    let fixture: Fixture;
    let db: TestDatabase | undefined;
    let client: PrismaClient | undefined;
    let before: string[];
    let sessionsBefore: { id: number; tokenVersion: number }[];
    let invariantsBefore: Invariants;
    let deployed: CommandRun;

    beforeAll(async () => {
      fixture = JSON.parse(readFileSync(join(FIXTURE_DIR, 'fixture.json'), 'utf8')) as Fixture;
      db = await createTestDatabase('v1');
      const restored = pgRestore(join(FIXTURE_DIR, fixture.dump.file), db, fixture.postgres.image);
      if (restored.status !== 0) throw new Error(`pg_restore no pudo restaurar el respaldo de la v1 (código de salida ${restored.status}):\n${restored.output}`);
      client = new PrismaClient({ datasourceUrl: db.url });
      before = await appliedMigrations(client);
      sessionsBefore = await tokenVersions(client);
      invariantsBefore = await readInvariants(client);
      deployed = deploy(db);
    }, SLOW_MS);

    afterAll(async () => {
      await client?.$disconnect();
      await db?.drop();
    }, COMMAND_MS);

    // A dump changed by Git (line endings) or replaced by hand would fail later and further from
    // the cause; .gitattributes keeps e2e/fixtures/** byte for byte.
    it('starts from the backup fixture.json describes, with every migration of v1 applied', () => {
      expect(sha256(join(FIXTURE_DIR, fixture.dump.file))).toBe(fixture.dump.sha256);
      expect(before).toEqual(fixture.migrations);
    });

    it(
      'apply the ones written after v1, and leave it up to date and the same as schema.prisma',
      async () => {
        expectSucceeded(deployed);
        expect(await appliedMigrations(client!)).toEqual(writtenMigrations());
        expectUpToDate(db!);
        expectSameAsSchema(db!);
      },
      COMMAND_MS,
    );

    // The tables of v1, each with the rows it had. A table added after v1 is not in fixture.json
    // and is not looked at; one renamed or dropped shows as undefined.
    it('keep every row of v1', async () => {
      const rows = await client!.$queryRaw<{ table: string; rows: number }[]>`
        SELECT c.relname AS "table",
               (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', c.relname), false, true, '')))[1]::text::int AS "rows"
        FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
        WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p')`;
      const counts = Object.fromEntries(rows.map((row) => [row.table, row.rows]));
      const { _prisma_migrations: migrationsOfV1, ...tables } = fixture.counts;

      expect(pick(counts, Object.keys(tables))).toEqual(tables);
      expect(migrationsOfV1).toBe(fixture.migrations.length);
      expect(counts._prisma_migrations).toBe(writtenMigrations().length);
    });

    // The code of a case is made of its number (ticketCode), which in v1 was its id: the update gives
    // every case its id as its number, and space 1 goes on numbering by id (docs/multi-tenant.md 3.9).
    // The deleted ones leave gaps that must stay, and the sequence must not go back: a new case after
    // the update takes the next code, never a deleted one.
    it('keep the codes of the cases, with their gaps, and the code of the next one', async () => {
      const tickets = await client!.ticket.findMany({ select: { id: true, number: true }, orderBy: { id: 'asc' } });
      const sequences = await client!.$queryRaw<{ name: string; last: bigint | null }[]>`
        SELECT sequencename AS name, last_value AS last FROM pg_sequences WHERE schemaname = 'public'`;
      const lastValues = Object.fromEntries(sequences.map((row) => [row.name, row.last === null ? null : Number(row.last)]));

      expect(tickets.filter((ticket) => ticket.number !== ticket.id)).toEqual([]);
      expect(tickets.map((ticket) => ticketCode(ticket.number))).toEqual(fixture.tickets.codes);
      expect(pick(lastValues, Object.keys(fixture.sequences))).toEqual(fixture.sequences);
      expect(ticketCode(Number(lastValues.Ticket_id_seq) + 1)).toBe(fixture.tickets.nextCode);
    });

    // The migration 20261209120000_spaces (docs/multi-tenant.md 6.1, step 1): the data of v1 becomes
    // space 1, the only space and the default one, numbered by id. Every row of each table of a space
    // is in it.
    it('put every row of v1 in space 1, the only space and the default one, numbered by id', async () => {
      const db = client!;
      expect(await db.space.findMany({ select: { id: true, slug: true, name: true, status: true, lastTicketNumber: true, deletedAt: true } })).toEqual([
        { id: 1, slug: 'espacio-1', name: 'Espacio 1', status: 'ACTIVE', lastTicketNumber: null, deletedAt: null },
      ]);
      expect(await db.instanceSetting.findMany()).toEqual([{ key: 'defaultSpaceId', value: 1 }]);
      expect(await readDefaultSpaceId(db)).toBe(1);

      // The spaces the rows of each table are in: [1], or [] for a table v1 left empty.
      const select = { select: { spaceId: true as const }, distinct: ['spaceId' as const] };
      const spacesOf = async (rows: Promise<{ spaceId: number }[]>): Promise<number[]> => (await rows).map((row) => row.spaceId);
      const spaces = {
        AiProviderConfig: await spacesOf(db.aiProviderConfig.findMany(select)),
        Assignee: await spacesOf(db.assignee.findMany(select)),
        Attachment: await spacesOf(db.attachment.findMany(select)),
        Company: await spacesOf(db.company.findMany(select)),
        Setting: await spacesOf(db.setting.findMany(select)),
        SlaPolicy: await spacesOf(db.slaPolicy.findMany(select)),
        SupportType: await spacesOf(db.supportType.findMany(select)),
        SystemModule: await spacesOf(db.systemModule.findMany(select)),
        Ticket: await spacesOf(db.ticket.findMany(select)),
        TicketAssignee: await spacesOf(db.ticketAssignee.findMany(select)),
        TicketHistory: await spacesOf(db.ticketHistory.findMany(select)),
        TicketNote: await spacesOf(db.ticketNote.findMany(select)),
        TicketSupportType: await spacesOf(db.ticketSupportType.findMany(select)),
        UserPreference: await spacesOf(db.userPreference.findMany(select)),
      };
      const spaceTables = Object.entries(fixture.counts).filter(([table]) => table !== '_prisma_migrations' && table !== 'User');
      expect(spaces).toEqual(Object.fromEntries(spaceTables.map(([table, rows]) => [table, rows > 0 ? [1] : []])));

      // The next space does not take the id of space 1.
      const [sequence] = await db.$queryRaw<{ last: bigint; called: boolean }[]>`SELECT last_value AS last, is_called AS called FROM "Space_id_seq"`;
      expect(sequence).toEqual({ last: 1n, called: true });
    });

    // The last lines of 20261215160000_row_level_security: without them, the first list of a large
    // installation waits for autovacuum. `last_analyze` is only the one somebody asked for.
    it('leave the statistics of the tables that the policies read', async () => {
      const missing = await client!.$queryRaw<{ table: string }[]>`
        SELECT s.relname AS "table" FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid
        WHERE s.schemaname = 'public' AND c.relrowsecurity AND s.last_analyze IS NULL`;
      expect(missing).toEqual([]);
      const [known] = await client!.$queryRaw<{ columns: bigint }[]>`
        SELECT count(*) AS columns FROM pg_stats WHERE schemaname = 'public' AND attname = 'spaceId' AND tablename IN ('Ticket', 'TicketNote')`;
      expect(known.columns).toBe(2n);
    });

    // The migration 20261215120000_roles_memberships (docs/multi-tenant.md 6.1, step 3): the role of
    // each user becomes a membership of space 1, with no session ended and nobody a superadmin yet
    // (the API marks the admin of the .env as it starts).
    it('give each user of v1 a membership of space 1 with the role they had, the inactive ones out of it', async () => {
      const db = client!;
      const names = { ADMIN: 'Administrador', AGENT: 'Agente' };
      const members = await db.membership.findMany({
        select: {
          userId: true,
          spaceId: true,
          active: true,
          removedAt: true,
          role: { select: { spaceId: true, name: true, systemKey: true } },
          user: { select: { username: true, active: true, isSuperadmin: true, isAssistant: true } },
        },
        orderBy: { userId: 'asc' },
      });

      expect(members).toEqual(
        fixture.users.map(({ id, username, role, active }) => ({
          userId: id,
          spaceId: 1,
          active,
          removedAt: null,
          role: { spaceId: 1, name: names[role], systemKey: role },
          user: { username, active, isSuperadmin: false, isAssistant: false },
        })),
      );
      // The fixture has what this test is about: both roles, someone inactive with each, the assistant.
      expect(new Set(fixture.users.map((user) => `${user.role} ${user.active}`)).size).toBe(4);
      expect(members.find((member) => member.user.username === fixture.mcpUser.username)?.role.systemKey).toBe('AGENT');
      expect(await tokenVersions(db)).toEqual(sessionsBefore);
    });

    it('give space 1 its two system roles, without permissions of their own, and leave the next role its id', async () => {
      const roles = await client!.spaceRole.findMany({ orderBy: { id: 'asc' } });
      expect(roles).toEqual([
        { id: 1, spaceId: 1, name: 'Administrador', nameKey: 'administrador', systemKey: 'ADMIN', permissions: [] },
        { id: 2, spaceId: 1, name: 'Agente', nameKey: 'agente', systemKey: 'AGENT', permissions: [] },
      ]);
      const [sequence] = await client!.$queryRaw<{ last: bigint; called: boolean }[]>`SELECT last_value AS last, is_called AS called FROM "SpaceRole_id_seq"`;
      expect(sequence).toEqual({ last: 2n, called: true });
    });

    // Equal counts and codes would not see a description emptied or a date moved one day by the
    // copy of a table: the fingerprint of each case (INVARIANTS_SQL) hashes what it says, its notes
    // and its history. No API starts between the two reads, so nothing of it may change but the
    // migrations applied.
    it('keep what each case says, with its notes and its history, and the rest of the invariants of the upgrade', async () => {
      const { migrations: appliedBefore, ...kept } = invariantsBefore;
      const { migrations: appliedAfter, ...after } = await readInvariants(client!);

      // Every case of v1, each with the hash of what it says.
      expect(kept.cases.map((item) => item.code)).toEqual(fixture.tickets.codes);
      expect(kept.cases.filter((item) => !/^[0-9a-f]{32}$/.test(item.contentMd5))).toEqual([]);
      expect(after).toEqual(kept);
      expect(appliedBefore).toEqual(fixture.migrations);
      expect(appliedAfter).toEqual(writtenMigrations());
    });
  });
});
