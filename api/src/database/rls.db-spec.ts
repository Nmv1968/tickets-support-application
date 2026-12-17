import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, Get, Inject } from '@nestjs/common';
import type { INestApplication, LoggerService } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { compareSync, hashSync } from 'bcryptjs';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { textLimit } from '../common/exports';
import type { TextOptions } from '../common/exports';
import { NO_RECORD_MESSAGE, PrismaExceptionFilter } from '../common/prisma-exception.filter';
import { askerOf, inRequest, inSpace, openQueue, testUser } from '../common/testing';
import { XLSX_TEXT_LIMIT } from '../common/xlsx';
import { CompaniesService } from '../companies/companies.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { ensureDbRoles } from '../db-roles';
import { EventsService } from '../events/events.service';
import type { SettingsService } from '../settings/settings.service';
import { TENANT_MODELS } from '../spaces/prisma-extension';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { parseTicketFilters, spaceWhere } from '../tickets/ticket-filters';
import type { TicketFilters } from '../tickets/ticket-filters';
import { TicketsService } from '../tickets/tickets.service';
import { exportRows } from '../transfer/export-cases';
import { UsersService } from '../users/users.service';
import {
  NEW_ROWS,
  SCHEMA,
  SPACE_TABLES,
  baseRows,
  createTestDatabase,
  describeDatabase,
  dropTestRoles,
  failureOf,
  newCase,
  pgDump,
  pgRestore,
  prismaCli,
  setSpace,
  testName,
  urlAs,
  urlWithContext,
  withClient,
  withSettings,
} from './testing';
import type { ConnectionContext, TestDatabase } from './testing';

// Row-level security (docs/multi-tenant.md 3.5 and phase 1F) on a real PostgreSQL: what the policies of
// 20261215160000_row_level_security let through to the role the API connects as, table by table. Most
// of it asks with a client of its own, without TenantPrisma: the filter of the extension would hide
// what the database does by itself, which is the point of the policies. That the API works with them on
// is in every other db-spec, which goes through the same role (`apiUrl`). Run with `npm run test:db`
// (see database/testing.ts).

/** Creating the databases, applying every migration and the restore can take a while. */
const SLOW_MS = 300_000;

/** A secret as an installation has one, only for these tests. */
const APP_SECRET = 'secreto-de-prueba-de-las-politicas-'.padEnd(48, 'x');

/** The image of the backups of an installation, as the fixture of v1 says it. */
const { postgres } = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'e2e', 'fixtures', 'v1', 'fixture.json'), 'utf8')) as { postgres: { image: string } };

/** What the tests ask of any table: the methods of its model, without its types. */
interface AnyTable {
  count(args?: object): Prisma.PrismaPromise<number>;
  findMany(args?: object): Prisma.PrismaPromise<Record<string, unknown>[]>;
  createMany(args: { data: object[] }): Prisma.PrismaPromise<{ count: number }>;
  updateMany(args: { where?: object; data: object }): Prisma.PrismaPromise<{ count: number }>;
  deleteMany(args?: object): Prisma.PrismaPromise<{ count: number }>;
}

const table = (client: PrismaClient, name: string): AnyTable =>
  (client as unknown as Record<string, AnyTable>)[name.charAt(0).toLowerCase() + name.slice(1)];

/** What Prisma says of a write that fails, in one line and without the quotes escaped. */
const refusalOf = async (work: Promise<unknown>): Promise<string> => JSON.stringify(await failureOf(work)).replace(/\\/g, '');

/** The write is refused by a policy of `name`: 42501, with the name of the table. */
async function expectPolicyRefusal(name: string, work: Promise<unknown>): Promise<void> {
  const refusal = await refusalOf(work);
  expect(refusal).toContain(`new row violates row-level security policy for table "${name}"`);
  expect(refusal).toContain('42501');
}

/**
 * The tables with the data of a space, and the one of the users, each with what it lacks to be protected.
 * A migration that adds one without its policies shows here (CONTRIBUTING.md, "API").
 */
const protection = (client: Pick<PrismaClient, '$queryRaw'>) => client.$queryRaw<{ table: string; missing: string[] }[]>`
  SELECT c.relname AS "table",
    array_remove(ARRAY[
      CASE WHEN NOT c.relrowsecurity THEN 'ENABLE' END,
      CASE WHEN NOT c.relforcerowsecurity THEN 'FORCE' END,
      CASE WHEN NOT 'r' = ANY (p.commands) THEN 'SELECT' END,
      CASE WHEN NOT 'a' = ANY (p.commands) THEN 'INSERT' END,
      -- Nobody changes the audit nor an alert: having no policy for it is what refuses it.
      CASE WHEN NOT 'w' = ANY (p.commands) AND c.relname NOT IN ('AuditLog', 'Alert') THEN 'UPDATE' END,
      CASE WHEN NOT 'd' = ANY (p.commands) AND c.relname <> 'AuditLog' THEN 'DELETE' END
    ], NULL) AS missing
  FROM pg_class c,
    LATERAL (SELECT COALESCE(array_agg(polcmd::text), '{}') AS commands FROM pg_policy WHERE polrelid = c.oid) p
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
    AND (c.relname = 'User' OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'spaceId' AND NOT a.attisdropped))
  ORDER BY 1`;

const unprotected = async (client: Pick<PrismaClient, '$queryRaw'>) => (await protection(client)).filter(({ missing }) => missing.length > 0);

/** The functions of the schema that every role of the server may run, and the ones `role` may. */
async function executables(client: PrismaClient, role: string): Promise<{ everyone: string[]; own: string[] }> {
  const functions = await client.$queryRaw<{ name: string; everyone: boolean; own: boolean }[]>`
    SELECT p.proname::text AS name, has_function_privilege('public', p.oid, 'EXECUTE') AS everyone, has_function_privilege(${role}::name, p.oid, 'EXECUTE') AS own
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`;
  const named = (of: 'everyone' | 'own') => functions.filter((each) => each[of]).map(({ name }) => name);
  return { everyone: named('everyone'), own: named('own') };
}

/** What the role of the API runs: the functions of the policies, and the ones of the audit and of the alerts, not the ones of the triggers. */
const API_FUNCTIONS = ['app_alert_insert', 'app_alert_purge', 'app_all_spaces', 'app_console', 'app_space_id', 'app_user_id', 'app_user_is_superadmin', 'app_user_other_spaces', 'audit_insert_global'];

/** A node of a plan of EXPLAIN (FORMAT JSON). */
interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
}

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

/** Where the routes of RefusedController find a client of the API whose connections name the space 1. */
const API_IN_1 = Symbol('API_IN_1');

/** Writes that a policy refuses, sent in each way the API sends a statement: Prisma reports each in its own. */
@Controller('refused')
class RefusedController {
  constructor(@Inject(API_IN_1) private readonly api: PrismaClient) {}

  private readonly intruder = { spaceId: 2, name: 'Intruso', nameKey: 'intruso' };

  @Get('model')
  model(): Promise<unknown> {
    return this.api.assignee.create({ data: this.intruder });
  }

  @Get('raw')
  raw(): Promise<unknown> {
    return this.api.$executeRaw`INSERT INTO "Assignee" ("spaceId", "name", "nameKey") VALUES (2, 'Intruso', 'intruso')`;
  }

  @Get('batch')
  batch(): Promise<unknown> {
    return this.api.$transaction([this.api.assignee.count(), this.api.assignee.createMany({ data: [this.intruder] })]);
  }

  @Get('interactive')
  interactive(): Promise<unknown> {
    return this.api.$transaction((tx) => tx.assignee.create({ data: this.intruder }));
  }
}

describeDatabase(__filename, 'row-level security', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables, a superuser: no policy holds it. It prepares the rows and looks at what is left. */
  let owner: PrismaClient;
  let apiUrl: string;
  /** The API: TenantPrisma over its role of the database. */
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let audit: AuditService;

  /** Clients of the role of the API without TenantPrisma, one for each context. */
  const clients = new Map<string, PrismaClient>();
  const api = (context: ConnectionContext = {}): PrismaClient => {
    const key = JSON.stringify(context);
    const made = clients.get(key) ?? new PrismaClient({ datasourceUrl: urlWithContext(apiUrl, context) });
    clients.set(key, made);
    return made;
  };

  beforeAll(async () => {
    db = await createTestDatabase('rls');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    apiUrl = await db.apiUrl();
    root = new PrismaClient({ datasourceUrl: apiUrl });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    audit = new AuditService(prisma);

    // Two spaces with the same rows: one or more in every table of each.
    await owner.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    await owner.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
    for (const spaceId of [1, 2]) {
      const rows = await baseRows(owner, spaceId);
      for (const name of SPACE_TABLES) await owner.$transaction([setSpace(owner, String(spaceId)), NEW_ROWS[name](owner, rows)]);
    }
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([owner, root, ...clients.values()].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  describe('the catalogue of the database', () => {
    it('has every table of a space, and the one of the users, enabled, forced and with a policy for each command', async () => {
      const tables = await protection(owner);

      // The list is the one of the database: a table the API does not know of would show here.
      expect(tables.map((each) => each.table).sort()).toEqual([...TENANT_MODELS, 'User'].sort());
      expect(tables.filter(({ missing }) => missing.length > 0)).toEqual([]);
    });

    it('shows a table that a migration adds without protecting it, and what it lacks', async () => {
      const undone = new Error('se deshace');

      await expect(
        owner.$transaction(async (tx) => {
          await tx.$executeRaw`CREATE TABLE "Nueva" ("id" serial PRIMARY KEY, "spaceId" integer NOT NULL)`;
          expect(await unprotected(tx)).toEqual([{ table: 'Nueva', missing: ['ENABLE', 'FORCE', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'] }]);

          await tx.$executeRaw`ALTER TABLE "Nueva" ENABLE ROW LEVEL SECURITY`;
          await tx.$executeRaw`CREATE POLICY "Nueva_select" ON "Nueva" FOR SELECT USING ("spaceId" = app_space_id())`;
          await tx.$executeRaw`CREATE POLICY "Nueva_insert" ON "Nueva" FOR INSERT WITH CHECK ("spaceId" = app_space_id())`;
          expect(await unprotected(tx)).toEqual([{ table: 'Nueva', missing: ['FORCE', 'UPDATE', 'DELETE'] }]);
          throw undone;
        }),
      ).rejects.toBe(undone);
    });

    // `prisma migrate diff` does not see a policy: one changed by hand, or by a later migration, shows here.
    it('has the same policies in every table of a space: its own rows, and every one only to read, with app.all_spaces', async () => {
      const policies = await owner.$queryRaw<{ table: string; command: string; read: string | null; written: string | null }[]>`
        SELECT tablename::text AS "table", cmd AS command, qual AS read, with_check AS written
        FROM pg_policies WHERE schemaname = 'public' AND tablename NOT IN ('User', 'AuditLog', 'Alert') AND permissive = 'PERMISSIVE' AND roles = '{public}'`;
      const own = '("spaceId" = app_space_id())';

      expect(policies).toHaveLength(SPACE_TABLES.length * 4);
      for (const name of SPACE_TABLES) {
        const { SELECT: select, ...writes } = Object.fromEntries(
          policies.filter((each) => each.table === name).map(({ command, read, written }) => [command, { read, written }]),
        );
        expect({ name, writes }).toEqual({
          name,
          writes: { INSERT: { read: null, written: own }, UPDATE: { read: own, written: own }, DELETE: { read: own, written: null } },
        });
        // Who works in a space is read in one more case: the memberships of the user of the context, and their roles.
        if (name === 'Membership') expect(select.read).toBe(`(${own} OR app_all_spaces() OR ("userId" = app_user_id()))`);
        else if (name === 'SpaceRole') expect(select.read).toMatch(/^\(\("spaceId" = app_space_id\(\)\) OR app_all_spaces\(\) OR \(EXISTS \(.*"userId" = app_user_id\(\).*\)\)\)$/s);
        else expect(select.read).toBe(`(${own} OR app_all_spaces())`);
      }
    });

    it('lets no other role run its functions, and the one of the API only the ones it needs', async () => {
      expect(await executables(owner, new URL(apiUrl).username)).toEqual({ everyone: [], own: API_FUNCTIONS });
    });
  });

  describe.each(SPACE_TABLES)('the rows of %s', (name) => {
    /** Every row of both spaces, as the owner reads them. */
    let rows: Record<string, unknown>[];
    const of = (spaceId: number) => rows.filter((row) => row.spaceId === spaceId);
    /** `row` to write it once more. Without its empty columns: createMany takes no null for one of JSON. */
    const copy = (row: Record<string, unknown>): object => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));

    beforeAll(async () => {
      rows = await table(owner, name).findMany();
      expect(of(1).length).toBeGreaterThan(0);
      expect(of(2).length).toBeGreaterThan(0);
    });

    // Whatever a test tried, the tables are as they were.
    afterAll(async () => {
      const left = await table(owner, name).findMany();
      expect(left).toHaveLength(rows.length);
      expect(left).toEqual(expect.arrayContaining(rows));
    });

    it('are none without a context, and none is written', async () => {
      const nowhere = table(api(), name);

      expect(await nowhere.count()).toBe(0);
      await expectPolicyRefusal(name, nowhere.createMany({ data: [copy(of(1)[0])] }));
      expect(await nowhere.updateMany({ data: { spaceId: 1 } })).toEqual({ count: 0 });
      expect(await nowhere.deleteMany()).toEqual({ count: 0 });
    });

    it('are the ones of the space of the context, to read, to change and to delete', async () => {
      const in1 = table(api({ spaceId: 1 }), name);

      const seen = await in1.findMany();
      expect(seen).toHaveLength(of(1).length);
      expect(seen).toEqual(expect.arrayContaining(of(1)));
      expect(await in1.count({ where: { spaceId: 2 } })).toBe(0);
      expect(await in1.updateMany({ where: { spaceId: 2 }, data: { spaceId: 2 } })).toEqual({ count: 0 });
      expect(await in1.deleteMany({ where: { spaceId: 2 } })).toEqual({ count: 0 });
    });

    it('do not enter another space', async () => {
      const data = [copy(of(2)[0])];

      await expectPolicyRefusal(name, table(api({ spaceId: 1 }), name).createMany({ data }));
      // In its own space only its key refuses it, as it is there already: the policy lets it through.
      expect(await failureOf(table(api({ spaceId: 2 }), name).createMany({ data }))).toMatchObject({ code: 'P2002' });
    });

    it('are read in every space with app.all_spaces, and written in none', async () => {
      const everywhere = table(api({ allSpaces: true }), name);

      expect(await everywhere.count()).toBe(rows.length);
      await expectPolicyRefusal(name, everywhere.createMany({ data: [copy(of(1)[0])] }));
      expect(await everywhere.updateMany({ data: { spaceId: 1 } })).toEqual({ count: 0 });
      expect(await everywhere.deleteMany()).toEqual({ count: 0 });
    });

    it('are out of reach of the console, which is for the users', async () => {
      const fromConsole = table(api({ console: true }), name);

      expect(await fromConsole.count()).toBe(0);
      await expectPolicyRefusal(name, fromConsole.createMany({ data: [copy(of(1)[0])] }));
    });
  });

  // The triggers of 1B refuse to move a row to another space before any policy is asked. Here they are
  // switched off, to see that the policies refuse it as well.
  describe('a row moved to another space', () => {
    const switchTriggers = (state: 'DISABLE' | 'ENABLE') =>
      withSettings(
        db!.url,
        { state, tables: SPACE_TABLES.join(',') },
        (admin) => admin.$executeRaw`DO $$
        DECLARE
          tab text;
        BEGIN
          FOREACH tab IN ARRAY string_to_array(current_setting('test.tables'), ',') LOOP
            EXECUTE format('ALTER TABLE %I %s TRIGGER USER', tab, current_setting('test.state'));
          END LOOP;
        END $$`,
      );

    beforeAll(() => switchTriggers('DISABLE'));
    afterAll(() => switchTriggers('ENABLE'));

    it.each(SPACE_TABLES)('%s: is refused by the WITH CHECK of its policy', async (name) => {
      await expectPolicyRefusal(name, table(api({ spaceId: 1 }), name).updateMany({ data: { spaceId: 2 } }));
    });
  });

  describe('who works in a space', () => {
    let both: number;
    let newcomer: number;

    beforeAll(async () => {
      both = (await owner.user.create({ data: { username: 'de.los.dos', name: 'De Los Dos' } })).id;
      newcomer = (await owner.user.create({ data: { username: 'recien.llegado', name: 'Recién Llegado' } })).id;
      for (const spaceId of [1, 2]) {
        const { id } = await owner.spaceRole.create({ data: { spaceId, name: 'Rol De Los Dos', nameKey: 'rol de los dos' } });
        await owner.membership.create({ data: { userId: both, spaceId, roleId: id } });
      }
    });

    it('is read before there is a space: the memberships of the user of the session, and their roles', async () => {
      const session = api({ userId: both });

      expect(await session.membership.findMany({ orderBy: { spaceId: 'asc' }, select: { userId: true, spaceId: true } })).toEqual([
        { userId: both, spaceId: 1 },
        { userId: both, spaceId: 2 },
      ]);
      expect(await session.spaceRole.findMany({ orderBy: { spaceId: 'asc' }, select: { spaceId: true, name: true } })).toEqual([
        { spaceId: 1, name: 'Rol De Los Dos' },
        { spaceId: 2, name: 'Rol De Los Dos' },
      ]);
      // Nothing else of those spaces.
      for (const name of SPACE_TABLES.filter((each) => each !== 'Membership' && each !== 'SpaceRole')) {
        expect({ name, rows: await table(session, name).count() }).toEqual({ name, rows: 0 });
      }
    });

    // Reading one's own membership of another space never gives a way to change it.
    it.each([
      ['before there is a space', {}, 0],
      ['from the space 1 in the space 2', { spaceId: 1 }, 1],
    ])('is not changed %s', async (_where, context, inItsSpace) => {
      const session = api({ ...context, userId: both });
      const { id: roleId } = await owner.spaceRole.findFirstOrThrow({ where: { spaceId: 2, nameKey: 'rol base' } });

      expect(await session.membership.updateMany({ where: { userId: both, spaceId: 2 }, data: { roleId, active: false } })).toEqual({ count: 0 });
      expect(await session.membership.deleteMany({ where: { userId: both, spaceId: 2 } })).toEqual({ count: 0 });
      expect(await session.spaceRole.updateMany({ where: { spaceId: 2 }, data: { name: 'Rol Cambiado' } })).toEqual({ count: 0 });
      expect(await session.spaceRole.deleteMany({ where: { spaceId: 2 } })).toEqual({ count: 0 });
      await expectPolicyRefusal('SpaceRole', session.spaceRole.createMany({ data: [{ spaceId: 2, name: 'Rol Propio', nameKey: 'rol propio' }] }));
      await expectPolicyRefusal('Membership', session.membership.createMany({ data: [{ userId: newcomer, spaceId: 2, roleId }] }));

      // In the space of the context, theirs is one more row of it.
      expect(await session.membership.updateMany({ where: { userId: both, spaceId: 1 }, data: { active: true } })).toEqual({ count: inItsSpace });
    });
  });

  describe('the users', () => {
    const PEOPLE = {
      admin: { spaces: [1] },
      miembro: { spaces: [1] },
      // Their name still shows as the author of what they did.
      retirado: { spaces: [1], removed: true },
      dos: { spaces: [1, 2] },
      otro: { spaces: [2] },
      nadie: { spaces: [] },
      raiz: { spaces: [], isSuperadmin: true },
      jefa: { spaces: [1], isSuperadmin: true },
      antigua: { spaces: [1], isSuperadmin: true, active: false },
    };
    type Person = keyof typeof PEOPLE;
    const names = Object.keys(PEOPLE) as Person[];
    const ids = {} as Record<Person, number>;

    beforeAll(async () => {
      await owner.membership.deleteMany();
      await owner.user.deleteMany();
      for (const username of names) {
        const { spaces, removed = false, ...user } = PEOPLE[username] as { spaces: number[]; removed?: boolean; isSuperadmin?: boolean; active?: boolean };
        ids[username] = (await owner.user.create({ data: { username, name: username, ...user } })).id;
        for (const spaceId of spaces) {
          const role = await owner.spaceRole.findFirstOrThrow({ where: { spaceId, nameKey: 'rol base' } });
          await owner.membership.create({ data: { userId: ids[username], spaceId, roleId: role.id, active: !removed, removedAt: removed ? new Date() : null } });
        }
      }
    }, SLOW_MS);

    const seen = async (context: ConnectionContext): Promise<string[]> =>
      (await api(context).user.findMany({ orderBy: { id: 'asc' }, select: { username: true } })).map(({ username }) => username);

    /** The users whose row can be written in `context`. */
    const changed = async (context: ConnectionContext): Promise<Person[]> => {
      const reached: Person[] = [];
      for (const username of names) {
        const { count } = await api(context).user.updateMany({ where: { id: ids[username] }, data: { name: username } });
        if (count === 1) reached.push(username);
      }
      return reached;
    };

    it('are, without any filter, oneself, whoever has or had a membership in the space, and the superadmins', async () => {
      expect(await seen({ spaceId: 1, userId: ids.admin })).toEqual(['admin', 'miembro', 'retirado', 'dos', 'raiz', 'jefa', 'antigua']);
      expect(await seen({ spaceId: 2, userId: ids.otro })).toEqual(['dos', 'otro', 'raiz', 'jefa', 'antigua']);
      expect(await seen({ userId: ids.nadie })).toEqual(['nadie', 'raiz', 'jefa', 'antigua']);
      // The superadmins sign in every space, so they show without a context too. Nobody else does.
      expect(await seen({})).toEqual(['raiz', 'jefa', 'antigua']);
      expect(await seen({ allSpaces: true })).toEqual(names);
      expect(await seen({ console: true })).toEqual(names);
    });

    it('are changed from a space only when they are in no other one and are no superadmin, or are oneself', async () => {
      expect(await changed({ spaceId: 1, userId: ids.admin })).toEqual(['admin', 'miembro', 'retirado']);
      expect(await changed({ spaceId: 2, userId: ids.otro })).toEqual(['otro']);
      // One's own row, as to change one's password: whatever the spaces one is in.
      expect(await changed({ spaceId: 1, userId: ids.dos })).toEqual(['admin', 'miembro', 'retirado', 'dos']);
      expect(await changed({ userId: ids.dos })).toEqual(['dos']);
      expect(await changed({})).toEqual([]);
      expect(await changed({ allSpaces: true })).toEqual([]);
      expect(await changed({ console: true })).toEqual(names);
    });

    // The database reads who is one in its own table, whatever the API says of the session.
    it('are changed by an active superadmin when they are in the space, whoever they are', async () => {
      expect(await changed({ spaceId: 1, userId: ids.raiz })).toEqual(['admin', 'miembro', 'retirado', 'dos', 'raiz', 'jefa', 'antigua']);
      expect(await changed({ spaceId: 1, userId: ids.antigua })).toEqual(['admin', 'miembro', 'retirado', 'antigua']);
    });

    it('are added without RETURNING, as a new one is not in the space yet', async () => {
      const client = api({ spaceId: 1, userId: ids.admin });

      await expectPolicyRefusal('User', client.user.create({ data: { username: 'nueva', name: 'Nueva' } }));
      expect(await client.user.createMany({ data: [{ username: 'nueva', name: 'Nueva' }] })).toEqual({ count: 1 });

      await owner.user.delete({ where: { username: 'nueva' } });
    });

    it('are deleted only from the console', async () => {
      const { id } = await owner.user.create({ data: { username: 'de.paso', name: 'De Paso' } });
      const role = await owner.spaceRole.findFirstOrThrow({ where: { spaceId: 1, nameKey: 'rol base' } });
      await owner.membership.create({ data: { userId: id, spaceId: 1, roleId: role.id } });
      const remove = (context: ConnectionContext) => api(context).user.deleteMany({ where: { id } });

      const elsewhere: ConnectionContext[] = [{}, { spaceId: 1, userId: ids.raiz }, { spaceId: 1, userId: id }, { allSpaces: true }];
      for (const context of elsewhere) expect(await remove(context)).toEqual({ count: 0 });
      expect(await remove({ console: true })).toEqual({ count: 1 });
      // Their membership went with them: what a foreign key deletes, no policy holds.
      expect(await owner.membership.count({ where: { userId: id } })).toBe(0);
    });

    // The filter "Registrado por": who registered a case of the space, also once out of it, and a superadmin who never
    // was in it. Read by their ids: without them, the database would show the space every superadmin.
    it('who registered a case of the space are read by their ids, and no superadmin who registered none', async () => {
      const company = async (spaceId: number) => (await owner.company.findFirstOrThrow({ where: { spaceId }, orderBy: { id: 'asc' } })).id;
      const [one, two] = [await company(1), await company(2)];
      const authors: [spaceId: number, createdById: number | null][] = [
        [1, ids.miembro],
        [1, ids.retirado],
        [1, ids.raiz],
        [1, ids.miembro],
        [1, null],
        [2, ids.otro],
      ];
      const numbers = authors.map((_, index) => 201 + index);
      await owner.ticket.createMany({
        data: authors.map(([spaceId, createdById], index) => ({ ...newCase({ company: spaceId === 1 ? one : two }, numbers[index]), spaceId, createdById })),
      });
      try {
        const users = new UsersService(prisma, new EventsService(), audit);
        const asAdmin = { userId: ids.admin, actor: { id: ids.admin, username: 'admin', asSuperadmin: false } };
        expect(await inSpace(1, () => users.creators(), asAdmin)).toEqual([
          { id: ids.miembro, name: 'miembro' },
          { id: ids.raiz, name: 'raiz' },
          { id: ids.retirado, name: 'retirado' },
        ]);
      } finally {
        await owner.ticket.deleteMany({ where: { number: { in: numbers } } });
      }
    });

    it('are counted in the other spaces they are in by a function that answers the number, and leaves the context as it was', async () => {
      const client = api({ spaceId: 1, userId: ids.admin });

      const [counts, [after]] = await client.$transaction([
        client.$queryRaw<{ username: string; others: number }[]>`
          SELECT u.username, app_user_other_spaces(u.id, 1) AS others
          FROM unnest(${names.map((name) => ids[name])}::int[], ${names}::text[]) AS u(id, username) ORDER BY u.id`,
        client.$queryRaw<{ allSpaces: string; space: number; strangers: number }[]>`
          SELECT current_setting('app.all_spaces', true) AS "allSpaces", app_space_id() AS space,
            (SELECT count(*)::int FROM "Membership" WHERE "spaceId" <> 1) AS strangers`,
      ]);

      expect(counts.filter(({ others }) => others > 0)).toEqual([
        { username: 'dos', others: 1 },
        { username: 'otro', others: 1 },
      ]);
      expect(after).toEqual({ allSpaces: '', space: 1, strangers: 0 });
    });

    describe('the marks of superadmin and of assistant', () => {
      const REFUSED = 'Las marcas de superadministrador y de asistente de un usuario solo cambian desde la consola';
      const marksOf = async (username: Person) => {
        const { isSuperadmin, isAssistant } = await owner.user.findUniqueOrThrow({ where: { username } });
        return { isSuperadmin, isAssistant };
      };

      const REQUESTS: [mark: 'isSuperadmin' | 'isAssistant', of: Person, by: Person][] = [
        ['isSuperadmin', 'miembro', 'admin'],
        ['isAssistant', 'miembro', 'admin'],
        // One's own row, which the policy lets one change.
        ['isSuperadmin', 'admin', 'admin'],
        // Not even a superadmin.
        ['isAssistant', 'miembro', 'raiz'],
      ];
      it.each(REQUESTS)('%s of %s: is refused to a request of %s', async (mark, of, by) => {
        const before = await marksOf(of);

        const refusal = await refusalOf(api({ spaceId: 1, userId: ids[by] }).user.updateMany({ where: { id: ids[of] }, data: { [mark]: true } }));

        expect(refusal).toContain(REFUSED);
        expect(refusal).toContain('42501');
        expect(await marksOf(of)).toEqual(before);
      });

      it('are refused to a request in a new user, and to be taken away', async () => {
        const client = api({ spaceId: 1, userId: ids.raiz });

        expect(await refusalOf(client.user.createMany({ data: [{ username: 'colada', name: 'Colada', isSuperadmin: true }] }))).toContain(REFUSED);
        expect(await refusalOf(client.user.updateMany({ where: { id: ids.jefa }, data: { isSuperadmin: false } }))).toContain(REFUSED);

        expect(await owner.user.count({ where: { username: 'colada' } })).toBe(0);
        expect(await marksOf('jefa')).toEqual({ isSuperadmin: true, isAssistant: false });
      });

      it('change with app.console, in a space, as the seed does it', async () => {
        const seed = api({ spaceId: 1, console: true });

        for (const isAssistant of [true, false]) {
          expect(await seed.user.updateMany({ where: { id: ids.miembro }, data: { isAssistant } })).toEqual({ count: 1 });
          expect(await marksOf('miembro')).toEqual({ isSuperadmin: false, isAssistant });
        }
      });

      // README.md, "Usuarios y roles": from psql, as the user of the server and with no context.
      it('change by hand as the owner of the tables', async () => {
        await owner.user.update({ where: { username: 'miembro' }, data: { isAssistant: true } });

        expect(await owner.$executeRaw`UPDATE "User" SET "isSuperadmin" = false WHERE username = 'jefa'`).toBe(1);
        expect(await owner.$executeRaw`UPDATE "User" SET "isAssistant" = false WHERE username = 'miembro'`).toBe(1);

        expect([await marksOf('jefa'), await marksOf('miembro')]).toEqual(Array(2).fill({ isSuperadmin: false, isAssistant: false }));
        await owner.user.update({ where: { username: 'jefa' }, data: { isSuperadmin: true } });
      });
    });

    it('log in, and change their own password from the space they work in, though they are in two', async () => {
      await owner.user.update({ where: { id: ids.dos }, data: { passwordHash: hashSync('clave-de-antes', 4) } });
      const auth = new AuthService(prisma, new JwtService({ secret: APP_SECRET }), new EventsService(), audit);
      const me = testUser({ id: ids.dos, username: 'dos' });

      await expect(inRequest(() => auth.login({ username: 'dos', password: 'clave-de-antes' }, '198.51.100.7'))).resolves.toBeDefined();
      await inSpace(2, () => auth.changePassword(me, { sub: me.id, ver: 0, token: 'x' }, 'clave-de-antes', 'clave-de-ahora', '198.51.100.7'), { userId: me.id, actor: { id: me.id, username: 'dos', asSuperadmin: false } });

      const { passwordHash, tokenVersion } = await owner.user.findUniqueOrThrow({ where: { id: me.id } });
      expect({ password: compareSync('clave-de-ahora', passwordHash!), tokenVersion }).toEqual({ password: true, tokenVersion: 1 });
      expect(await owner.auditLog.count({ where: { action: 'auth.password_changed', actorUserId: me.id } })).toBeGreaterThan(0);
    });
  });

  describe('the audit', () => {
    const row = (spaceId: number | null, action: string) => ({ spaceId, action, actorUsername: 'prueba' });

    beforeAll(async () => {
      await owner.auditLog.createMany({ data: [row(1, 'prueba.rls'), row(2, 'prueba.rls')] });
      await owner.$queryRaw`SELECT audit_insert_global(NULL, NULL, 'prueba', false, 'prueba.rls', NULL, NULL, NULL, NULL, NULL, NULL)::text`;
      expect(await owner.auditLog.count({ where: { action: 'prueba.rls' } })).toBe(3);
    });

    const seen = async (context: ConnectionContext) =>
      (await api(context).auditLog.findMany({ where: { action: 'prueba.rls' }, orderBy: { id: 'asc' }, select: { spaceId: true } })).map(({ spaceId }) => spaceId);

    it('is read by space, and the rows of the whole installation only with app.all_spaces', async () => {
      expect(await seen({ spaceId: 1 })).toEqual([1]);
      expect(await seen({ spaceId: 2, userId: 1 })).toEqual([2]);
      expect(await seen({ allSpaces: true })).toEqual([1, 2, null]);
      expect(await seen({ console: true })).toEqual([]);
      expect(await seen({})).toEqual([]);
    });

    it('is added to in the space of the context, and in no other', async () => {
      const write = (context: ConnectionContext, spaceId: number | null) => api(context).auditLog.createMany({ data: [row(spaceId, 'prueba.escrita')] });

      expect(await write({ spaceId: 1 }, 1)).toEqual({ count: 1 });
      await expectPolicyRefusal('AuditLog', write({ spaceId: 1 }, 2));
      await expectPolicyRefusal('AuditLog', write({}, 1));
      await expectPolicyRefusal('AuditLog', write({ allSpaces: true }, 1));
      await expectPolicyRefusal('AuditLog', write({ console: true }, 1));
      // A row of no space enters only through audit_insert_global (audit.db-spec.ts).
      expect(await refusalOf(write({ spaceId: 1 }, null))).toContain('Una fila de auditoría sin espacio solo entra por audit_insert_global.');

      expect(await owner.auditLog.findMany({ where: { action: 'prueba.escrita' }, select: { spaceId: true } })).toEqual([{ spaceId: 1 }]);
    });

    it('is not changed nor deleted, not even in its space', async () => {
      const own = api({ spaceId: 1 }).auditLog;

      expect(await refusalOf(own.updateMany({ data: { action: 'prueba.cambiada' } }))).toContain('42501');
      expect(await refusalOf(own.deleteMany())).toContain('42501');
    });
  });

  // The extension filters the queries of the models. SQL written by hand has its author and the policies.
  describe('the API', () => {
    const asAna = <T>(spaceId: number, work: () => Promise<T>): Promise<T> =>
      inSpace(spaceId, work, { userId: 1, actor: { id: 1, username: 'ana', asSuperadmin: false } });

    it('reaches only its space with SQL that names none', async () => {
      const own = await owner.ticket.count({ where: { spaceId: 1 } });
      expect(own).toBeLessThan(await owner.ticket.count());
      const undone = new Error('se deshace');

      const counted = await asAna(1, () =>
        prisma.tenantTransaction((tx) => tx.$queryRaw<{ cases: number }[]>`SELECT count(*)::int AS cases FROM "Ticket"`),
      );
      let written = 0;
      await expect(
        asAna(1, () =>
          prisma.tenantTransaction(async (tx) => {
            written = await tx.$executeRaw`UPDATE "Ticket" SET "searchText" = 'cambiado'`;
            throw undone;
          }),
        ),
      ).rejects.toBe(undone);

      expect({ counted, written }).toEqual({ counted: [{ cases: own }], written: own });
    });

    it('creates a case with its rows in its space, and a company renamed rewrites the cases of its space only', async () => {
      const companyOf = (spaceId: number) => owner.company.findFirstOrThrow({ where: { spaceId, sortKey: 'empresa base' } });
      const [mine, theirs] = [await companyOf(1), await companyOf(2)];
      const assignee = await owner.assignee.findFirstOrThrow({ where: { spaceId: 1, nameKey: 'responsable base' } });
      const supportType = await owner.supportType.findFirstOrThrow({ where: { spaceId: 1, nameKey: 'falla base' } });
      const before = await owner.ticket.findMany({ where: { spaceId: 2 }, orderBy: { id: 'asc' } });

      const created = await asAna(1, () =>
        prisma.ticket.create({
          data: {
            spaceId: 1,
            number: 700,
            date: new Date('2026-12-01T00:00:00Z'),
            companyId: mine.id,
            description: 'Caso con sus filas',
            searchText: 'empresa base caso con sus filas',
            notes: { create: [{ text: 'Nota', searchText: 'nota' }] },
            history: { create: [{ field: 'status', newValue: 'PENDING' }] },
            assignees: { create: [{ assigneeId: assignee.id }] },
            supportTypes: { create: [{ supportTypeId: supportType.id }] },
          },
          include: { notes: true, history: true, assignees: true, supportTypes: true },
        }),
      );
      const rows = [created, ...created.notes, ...created.history, ...created.assignees, ...created.supportTypes];
      expect(rows.map((each) => each.spaceId)).toEqual([1, 1, 1, 1, 1]);

      await asAna(1, () => new CompaniesService(prisma, audit).update(mine.id, { name: 'Empresa Renombrada' }));

      expect((await owner.ticket.findUniqueOrThrow({ where: { id: created.id } })).searchText).toBe('empresa renombrada caso con sus filas');
      expect(await companyOf(2)).toEqual(theirs);
      expect(await owner.ticket.findMany({ where: { spaceId: 2 }, orderBy: { id: 'asc' } })).toEqual(before);
    });

    describe('refused by a policy', () => {
      let nest: INestApplication<App> | undefined;
      const logged = { log: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(), verbose: jest.fn(), fatal: jest.fn() } satisfies LoggerService;

      beforeAll(async () => {
        const moduleRef = await Test.createTestingModule({
          controllers: [RefusedController],
          providers: [
            { provide: API_IN_1, useValue: api({ spaceId: 1 }) },
            { provide: APP_FILTER, useClass: PrismaExceptionFilter },
          ],
        }).compile();
        nest = moduleRef.createNestApplication<INestApplication<App>>({ logger: logged });
        await nest.init();
      });
      afterAll(() => nest?.close());

      it.each(['model', 'raw', 'batch', 'interactive'])('answers the 404 of a record that is not there, and the log names the table (%s)', async (route) => {
        logged.error.mockClear();

        const response = await request(nest!.getHttpServer()).get(`/refused/${route}`);

        expect({ status: response.status, body: response.body as unknown }).toEqual({
          status: 404,
          body: { message: NO_RECORD_MESSAGE, error: 'Not Found', statusCode: 404 },
        });
        expect(logged.error).toHaveBeenCalledTimes(1);
        expect(logged.error).toHaveBeenCalledWith(
          `La base de datos le negó un permiso a la API en GET /refused/${route} (SQLSTATE 42501): ` +
            'new row violates row-level security policy for table "Assignee"; se respondió 404.',
          expect.any(String),
          'PrismaExceptionFilter',
        );
        expect(await owner.assignee.count({ where: { nameKey: 'intruso' } })).toBe(0);
      });
    });
  });

  describe('a space with thousands of cases', () => {
    // More than one query of Prisma can load with what each has (tickets/every-case.ts).
    const CASES = 9_000;

    beforeAll(async () => {
      await owner.space.create({ data: { id: 3, slug: 'espacio-3', name: 'Espacio 3', lastTicketNumber: CASES } });
      await owner.company.create({ data: { spaceId: 3, name: 'Empresa Grande', sortKey: 'empresa grande' } });
      await owner.assignee.create({ data: { spaceId: 3, name: 'Responsable Grande', nameKey: 'responsable grande' } });
      // And a third as many in the space 2.
      await owner.$executeRaw`
        INSERT INTO "Ticket" ("spaceId", "number", "date", "companyId", "description", "searchText", "status", "updatedAt")
        SELECT c."spaceId", 1000 + g, DATE '2026-12-01' - (g % 900), c.id, 'Caso inventado ' || g, 'caso inventado ' || g,
          (CASE WHEN g % 5 = 0 THEN 'PENDING' ELSE 'RESOLVED' END)::"TicketStatus", now()
        FROM "Company" c, generate_series(1, ${CASES}::int) g
        WHERE c."sortKey" = 'empresa grande' OR (c."spaceId" = 2 AND c."sortKey" = 'empresa base' AND g <= ${CASES / 3}::int)`;
      await owner.$executeRaw`
        INSERT INTO "TicketAssignee" ("ticketId", "assigneeId", "spaceId")
        SELECT t.id, a.id, 3 FROM "Ticket" t, "Assignee" a WHERE t."spaceId" = 3 AND a."spaceId" = 3`;
      await owner.$executeRaw`ANALYZE`;
    }, SLOW_MS);

    it('lists a page by an index that starts with the space', async () => {
      const statements: { query: string; params: string }[] = [];
      const logging = new PrismaClient({ datasourceUrl: apiUrl, log: [{ emit: 'event', level: 'query' }] });
      logging.$on('query', (event) => statements.push(event));
      const client = logging as unknown as PrismaClient;
      const settings = { reminderRules: () => Promise.resolve({ staleBefore: null, promiseSoonDays: 0 }) } as unknown as SettingsService;
      const tickets = new TicketsService(createTenantPrisma(client, createScopedPrisma(client)), settings, audit, new EventsService());

      const page = await inSpace(3, () => tickets.list(parseTicketFilters({})));
      await logging.$disconnect();
      expect({ total: page.total, items: page.items.length }).toEqual({ total: CASES, items: 50 });

      // The statement of the list as Prisma wrote it, planned for the role of the API in its space.
      const list = statements.find(({ query }) => /^SELECT .* FROM "public"\."Ticket" .* ORDER BY .* LIMIT /s.test(query));
      const params = JSON.parse(list!.params) as unknown[];
      // eslint-disable-next-line no-restricted-properties -- the EXPLAIN of a statement of Prisma, which is no template
      const [explained] = await api({ spaceId: 3 }).$queryRawUnsafe<{ 'QUERY PLAN': { Plan: PlanNode }[] }[]>(`EXPLAIN (FORMAT JSON) ${list!.query}`, ...params);
      const reads = nodesOf(explained['QUERY PLAN'][0].Plan).filter((node) => node['Relation Name'] === 'Ticket');

      expect(reads).toEqual([
        expect.objectContaining({
          'Node Type': 'Index Scan',
          'Index Name': expect.stringMatching(/^Ticket_spaceId_/) as unknown,
          'Index Cond': expect.stringMatching(/"spaceId" = /) as unknown,
        }),
      ]);
    });

    it('is whole in the dashboard and in the exports', async () => {
      const summary = await inSpace(3, () => new DashboardService(prisma, audit, openQueue()).summary({}, askerOf()));
      expect(summary.totals).toMatchObject({ total: CASES, pending: CASES / 5 });
      expect(summary.byAssignee).toEqual([{ name: 'Responsable Grande', unresolved: 0, pending: CASES / 5, resolved: (CASES * 4) / 5, total: CASES }]);
      expect(summary.byCompany).toEqual([{ name: 'Empresa Grande', total: CASES }]);

      const rows = await exported(parseTicketFilters({}));
      expect(new Set(rows.map((each) => each.id)).size).toBe(CASES);
      expect(rows.every((each) => each.company.name === 'Empresa Grande' && each.assignees.length === 1)).toBe(true);
    }, 60_000);

    it('is exported in the order of the list, each case with what is its own', async () => {
      const module = await owner.systemModule.create({ data: { spaceId: 3, name: 'Ventas', nameKey: 'ventas' } });
      const submodule = await owner.systemModule.create({ data: { spaceId: 3, name: 'Facturas', nameKey: 'facturas', parentId: module.id } });
      const type = await owner.supportType.create({ data: { spaceId: 3, name: 'Capacitación', nameKey: 'capacitacion', color: '#0c7beb' } });
      const [first, last] = await Promise.all([1001, 1000 + CASES].map((number) => owner.ticket.update({ where: { spaceId_number: { spaceId: 3, number } }, data: { moduleId: submodule.id } })));
      await owner.ticketSupportType.create({ data: { spaceId: 3, ticketId: last.id, supportTypeId: type.id } });
      const note = (text: string, day: number) => ({ spaceId: 3, ticketId: first.id, text, searchText: text, createdAt: new Date(Date.UTC(2026, 11, day)) });
      await owner.ticketNote.createMany({ data: [note('después', 5), note('antes', 3)] });

      const rows = await exported(parseTicketFilters({ dir: 'asc' }));

      expect(rows.map((each) => each.number)).toEqual(Array.from({ length: CASES }, (_, index) => 1001 + index));
      const facturas = { name: 'Facturas', parent: { name: 'Ventas' } };
      expect(rows[0]).toMatchObject({ id: first.id, module: facturas, supportTypes: [], notes: [{ text: 'antes' }, { text: 'después' }] });
      expect(rows[CASES - 1]).toMatchObject({ id: last.id, module: facturas, supportTypes: [{ supportType: { name: 'Capacitación', color: '#0c7beb' } }], notes: [] });
      expect(rows.filter((each) => each.module || each.supportTypes.length || each.notes.length)).toHaveLength(2);
    }, 60_000);

    // What `textLimit` adds up: the texts of the cases asked for, of this space alone.
    it('weighs the texts of its cases, as characters or as what a PDF has to lay out', async () => {
      const company = await owner.company.findFirstOrThrow({ where: { spaceId: 3 } });
      const create = (spaceId: number, companyId: number, number: number, description: string) =>
        owner.ticket.create({ data: { spaceId, companyId, number, date: new Date(Date.UTC(2026, 11, 1)), description, searchText: '', status: 'PENDING' } });
      const mine = await create(3, company.id, 900_001, 'añadió\ndos-東京');
      const foreign = await owner.company.findFirstOrThrow({ where: { spaceId: 2 } });
      const other = await create(2, foreign.id, 900_001, 'de otro espacio');
      await owner.ticketNote.create({ data: { spaceId: 3, ticketId: mine.id, text: 'a b', searchText: '' } });
      /** True when the texts weigh `weight`: they pass that limit, and not one less. */
      const weighs = async (weight: number, options: TextOptions): Promise<boolean> => {
        const passes = (limit: number): Promise<boolean> =>
          inSpace(3, () => prisma.tenantTransaction((tx) => textLimit(limit, 'demasiado', options)(tx, [mine.id, other.id]))).then(
            () => true,
            () => false,
          );
        return (await passes(weight)) && !(await passes(weight - 1));
      };

      expect(await weighs(13, { notes: false, layout: false })).toBe(true);
      expect(await weighs(16, { notes: true, layout: false })).toBe(true);
      // Two breaks, the end of a line and two letters that a PDF writes as "?" in the description, and one break in the observation.
      expect(await weighs(16 + 5 * 10 + 20, { notes: true, layout: true })).toBe(true);
      await owner.ticket.deleteMany({ where: { number: 900_001 } });
    });

    const exported = (filters: TicketFilters) =>
      inSpace(3, () => exportRows(prisma, spaceWhere(filters), filters, { limit: XLSX_TEXT_LIMIT, refusal: 'Demasiado texto', layout: false }));
  });

  // README.md, "Restaurar": pg_restore --no-owner --no-privileges, and the API starts.
  describe('after restoring a backup', () => {
    let restored: TestDatabase | undefined;

    beforeAll(async () => {
      const dump = pgDump(db!, postgres.image);
      restored = await createTestDatabase('rlsrestored');
      await withClient(restored.url, async (owning) => {
        await owning.$executeRaw`DROP SCHEMA public CASCADE`;
        await owning.$executeRaw`CREATE SCHEMA public`;
      });
      const run = pgRestore(dump, restored, postgres.image);
      if (run.status !== 0) throw new Error(`pg_restore no pudo restaurar el respaldo (código de salida ${run.status}):\n${run.output}`);
    }, SLOW_MS);

    afterAll(() => restored?.drop(), SLOW_MS);

    it('protects the same tables, and the start takes the functions from every other role and gives the API its own', async () => {
      await withClient(restored!.url, async (owning) => {
        expect(await protection(owning)).toEqual(await protection(owner));
        // A backup does not keep the REVOKE of the migration: this is what the start mends.
        expect((await executables(owning, 'public')).everyone).toContain('app_user_other_spaces');
      });

      const url = await restored!.apiUrl();

      await withClient(restored!.url, async (owning) =>
        expect(await executables(owning, new URL(url).username)).toEqual({ everyone: [], own: API_FUNCTIONS }),
      );
      const cases = (context: ConnectionContext) => withClient(urlWithContext(url, context), (client) => client.ticket.count());
      expect(await cases({})).toBe(0);
      for (const spaceId of [1, 2]) expect(await cases({ spaceId })).toBe(await owner.ticket.count({ where: { spaceId } }));
    });
  });

  // An installation on a PostgreSQL of its own, whose owner of the tables is no superuser and has no
  // BYPASSRLS: FORCE holds it as the policies hold the API.
  describe('with an owner that is not a superuser', () => {
    const OWNER = testName('rlsowner');
    const APP = testName('rlsownedapp');
    let owned: TestDatabase | undefined;
    let ownerUrl: string;
    let appUrl: string;

    beforeAll(async () => {
      await dropTestRoles([OWNER]);
      owned = await createTestDatabase('rlsowned');
      await withSettings(
        owned.url,
        { role: OWNER, database: owned.name },
        (admin) => admin.$executeRaw`DO $$ BEGIN
          EXECUTE format('CREATE ROLE %I LOGIN CREATEROLE PASSWORD %L', current_setting('test.role'), 'clave-del-propietario');
          EXECUTE format('ALTER DATABASE %I OWNER TO %I', current_setting('test.database'), current_setting('test.role'));
        END $$`,
      );
      ownerUrl = urlAs(owned.url, OWNER, 'clave-del-propietario');
      const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], ownerUrl);
      if (run.status !== 0) throw new Error(run.output);
      appUrl = await ensureDbRoles({ DIRECT_DATABASE_URL: ownerUrl, APP_DB_USER: APP, APP_SECRET });

      await withClient(owned.url, async (admin) => {
        await admin.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
        for (const spaceId of [1, 2]) {
          const { user, role } = await baseRows(admin, spaceId);
          await admin.membership.create({ data: { userId: user, spaceId, roleId: role } });
        }
      });
    }, SLOW_MS);

    // The role of the API was made by the owner: it goes first.
    afterAll(async () => {
      await owned?.drop();
      await dropTestRoles([APP, OWNER]);
    }, SLOW_MS);

    it('counts the other spaces of a user and writes the audit of the installation: the functions that run as it', async () => {
      await withClient(urlWithContext(appUrl, { spaceId: 1 }), async (client) => {
        const { id } = await client.user.findFirstOrThrow({ where: { username: 'usuario-base-1' } });
        expect(await client.$queryRaw`SELECT app_user_other_spaces(${id}::int, 1) AS "from1", app_user_other_spaces(${id}::int, 2) AS "from2"`).toEqual([{ from1: 0, from2: 1 }]);
        for (let times = 0; times < 2; times++) {
          await client.$queryRaw`SELECT audit_insert_global(NULL, NULL, 'prueba', false, 'prueba.global', NULL, NULL, NULL, NULL, NULL, 'una-vez')::text`;
        }
        expect(await client.auditLog.count()).toBe(0);
      });
      expect(await withClient(owned!.url, (admin) => admin.auditLog.count({ where: { action: 'prueba.global' } }))).toBe(1);
    });

    // CONTRIBUTING.md, "API": a migration that changes the data of a space lifts FORCE while it does.
    it('reaches the data of the spaces in a migration that lifts FORCE, and none without it', async () => {
      const undone = new Error('se deshace');
      await withClient(ownerUrl, async (owning) => {
        await expect(
          owning.$transaction(async (tx) => {
            expect(await tx.$executeRaw`UPDATE "Company" SET "name" = "name"`).toBe(0);
            await tx.$executeRaw`ALTER TABLE "Company" NO FORCE ROW LEVEL SECURITY`;
            expect(await tx.$executeRaw`UPDATE "Company" SET "name" = "name"`).toBe(2);
            throw undone;
          }),
        ).rejects.toBe(undone);
      });
    });

    // README.md, "Usuarios y roles".
    it('changes the marks of a user by hand with app.console', async () => {
      const mark = (db: PrismaClient) => db.$executeRaw`UPDATE "User" SET "isSuperadmin" = true WHERE username = 'usuario-base-1'`;

      expect(await withClient(ownerUrl, mark)).toBe(0);
      expect(await withClient(urlWithContext(ownerUrl, { console: true }), mark)).toBe(1);
    });
  });
});
