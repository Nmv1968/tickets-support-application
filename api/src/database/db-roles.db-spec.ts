import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, Get, Inject } from '@nestjs/common';
import type { INestApplication, LoggerService } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { NO_RECORD_MESSAGE, PrismaExceptionFilter } from '../common/prisma-exception.filter';
import { APP_ROLE_TIMEOUTS, appDatabaseUrl, derivedPassword, ensureDbRoles } from '../db-roles';
import { IMPORT_STATEMENT_TIMEOUT, IMPORT_TRANSACTION } from '../transfer/sheet-import';
import { SCHEMA, createTestDatabase, describeDatabase, dropTestRoles, pgDump, pgRestore, prismaCli, testName, testServerUrl, urlAs, urlWithContext, withClient, withSettings } from './testing';
import type { CommandRun, TestDatabase } from './testing';

// The role the API connects as, prepared by db-roles.ts as the start of the container does it
// (api/docker-entrypoint.sh, after the migrations), on a real PostgreSQL: the cases of the spike S6
// (docs/multi-tenant-spikes.md) and the tests of phase 1A (docs/multi-tenant.md). Every connection as
// a role goes through the URL of the server, the port the tests reach it on, where PostgreSQL checks
// passwords: inside the container of the official image, 127.0.0.1 is trusted without one. The roles
// belong to the whole server, so each has a name of this spec ending in _test (testName), and they
// are dropped at the end. The start of the container itself, with each set of variables, is checked
// by `node scripts/stack.mjs entrypoint-check` of e2e/, on the image. Run with `npm run test:db`.

/** The backup of a v1 installation, restored as the README restores one taken before an update. */
const FIXTURE_DIR = join(__dirname, '..', '..', '..', 'e2e', 'fixtures', 'v1');

/** Creating databases, migrating them and the restore can take a while on a first run (the image of pg_restore). */
const SLOW_MS = 300_000;
const COMMAND_MS = 120_000;

/** A secret as an installation has one, only for these tests. */
const APP_SECRET = 'secreto-de-prueba-de-db-roles-'.padEnd(48, 'x');

/** The command ended with exit code 0; on a failure, all it printed shows. */
function expectSucceeded(run: CommandRun): void {
  expect(`exit code ${run.status}\n${run.output}`).toMatch(/^exit code 0\n/);
}

/** `migrate deploy` on the database of `url`, connected as the user of that URL, as the start of the container does it. */
const deploy = (url: string): CommandRun => prismaCli(['migrate', 'deploy', '--schema', SCHEMA], url);

/** What the user of the server (a superuser, the owner of the tables) is called: the user of DATABASE_URL or DIRECT_DATABASE_URL. */
const serverUser = (): string => decodeURIComponent(testServerUrl().username);

/** The grants of `role` on the schema public of the database of `url`, read as the superuser. */
async function grantsOf(url: string, role: string) {
  return withClient(url, async (db) => {
    const tables = await db.$queryRaw<{ name: string; granted: string[] }[]>`
      SELECT c.relname AS name,
             ARRAY(SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] ||
                                       CASE WHEN current_setting('server_version_num')::int >= 170000 THEN ARRAY['MAINTAIN'] ELSE ARRAY[]::text[] END) AS p
                   WHERE has_table_privilege(${role}::name, c.oid, p)) AS granted
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`;
    const sequences = await db.$queryRaw<{ name: string; granted: string[] }[]>`
      SELECT c.relname AS name,
             ARRAY(SELECT p FROM unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) AS p WHERE has_sequence_privilege(${role}::name, c.oid, p)) AS granted
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'S' ORDER BY c.relname`;
    // The functions it may call, and the ones any role of the server may.
    const functions = await db.$queryRaw<{ name: string; granted: boolean; everyone: boolean }[]>`
      SELECT p.proname AS name, has_function_privilege(${role}::name, p.oid, 'EXECUTE') AS granted, has_function_privilege('public', p.oid, 'EXECUTE') AS everyone
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' ORDER BY p.proname`;
    const [schema] = await db.$queryRaw<{ usage: boolean; create: boolean }[]>`
      SELECT has_schema_privilege(${role}::name, 'public', 'USAGE') AS usage, has_schema_privilege(${role}::name, 'public', 'CREATE') AS create`;
    // CONNECT and TEMPORARY come from PUBLIC; CREATE would let it make schemas of its own.
    const [database] = await db.$queryRaw<{ create: boolean }[]>`
      SELECT has_database_privilege(${role}::name, current_database()::text, 'CREATE') AS create`;
    // The default privileges of the owner, as PostgreSQL writes them (role=rights/grantor): those of
    // the schema, and those for every schema (without IN SCHEMA), marked (global).
    const defaults = await db.$queryRaw<{ kind: string; global: boolean; item: string }[]>`
      SELECT d.defaclobjtype::text AS kind, d.defaclnamespace = 0 AS global, item::text AS item
      FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace, unnest(d.defaclacl) AS item
      WHERE (n.nspname = 'public' OR d.defaclnamespace = 0) AND item::text LIKE ${`${role}=%`}`;
    return {
      tables: Object.fromEntries(tables.map((row) => [row.name, row.granted])),
      sequences: Object.fromEntries(sequences.map((row) => [row.name, row.granted])),
      functions: functions.filter((row) => row.granted).map((row) => row.name),
      publicFunctions: functions.filter((row) => row.everyone).map((row) => row.name),
      schema,
      database,
      // Sorted here, not by the collation of the database: S (sequences) before r (tables).
      defaults: defaults.map((row) => `${row.kind} ${row.item}${row.global ? ' (global)' : ''}`).sort(),
    };
  });
}

/**
 * Every row of pg_default_acl of the database of `url`, as text: whose default privileges, in which
 * schema (or for every one), for what, and which. Read as the superuser.
 */
async function defaultAcls(url: string): Promise<string[]> {
  return withClient(url, async (db) => {
    const rows = await db.$queryRaw<{ row: string }[]>`
      SELECT format('%s %s %s %s', pg_get_userbyid(d.defaclrole), coalesce(n.nspname::text, '(global)'), d.defaclobjtype, d.defaclacl::text) AS row
      FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace`;
    return rows.map(({ row }) => row).sort();
  });
}

/** What PostgreSQL keeps of `role`: its attributes, the kind of its password and its settings per database. */
async function roleOf(role: string) {
  return withClient(testServerUrl().href, async (db) => {
    const [found] = await db.$queryRaw<
      { superuser: boolean; bypassRls: boolean; createDb: boolean; createRole: boolean; replication: boolean; login: boolean; scram: boolean }[]
    >`
      SELECT rolsuper AS superuser, rolbypassrls AS "bypassRls", rolcreatedb AS "createDb", rolcreaterole AS "createRole", rolreplication AS replication,
             rolcanlogin AS login, coalesce(rolpassword LIKE 'SCRAM-SHA-256$%', false) AS scram
      FROM pg_authid WHERE rolname = ${role}`;
    const settings = await db.$queryRaw<{ database: string | null; config: string[] }[]>`
      SELECT d.datname AS database, s.setconfig AS config
      FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase
      WHERE r.rolname = ${role} ORDER BY 1`;
    return { found, settings };
  });
}

/** Who the URL logs in as, and what its session has: answers the error when it cannot log in. */
async function sessionOf(url: string) {
  return withClient(url, async (db) => {
    const [session] = await db.$queryRaw<{ user: string; superuser: boolean; bypassRls: boolean; statementTimeout: string; idleTimeout: string }[]>`
      SELECT current_user::text AS "user", r.rolsuper AS superuser, r.rolbypassrls AS "bypassRls",
             current_setting('statement_timeout') AS "statementTimeout", current_setting('idle_in_transaction_session_timeout') AS "idleTimeout"
      FROM pg_roles r WHERE r.rolname = current_user`;
    return session;
  });
}

/**
 * One responsible written, changed and deleted through `url`, in the space 1: the writes of the app, the
 * sequence of the table included. Its connections name the space: the policies refuse a role that names
 * none (rls.db-spec.ts).
 */
async function writeThrough(url: string, name: string): Promise<void> {
  await withClient(urlWithContext(url, { spaceId: 1 }), async (db) => {
    const added = await db.assignee.create({ data: { spaceId: 1, name, nameKey: name.toLowerCase() } });
    await db.assignee.update({ where: { id: added.id }, data: { active: false } });
    await db.assignee.delete({ where: { id: added.id } });
  });
}

/** The last line of a start that went well. */
const verified = (role: string): string =>
  `Verificado: la API se conecta como «${role}», sin SUPERUSER ni BYPASSRLS, sin ser dueño de nada y con exactamente esos permisos.`;

/**
 * What the README asks to run, as the user of DIRECT_DATABASE_URL, in the database an installation
 * left: everything the role `test.role` has on the schema public goes, its default privileges too.
 */
const readmeRevokes = (db: PrismaClient) => db.$executeRaw`DO $$ BEGIN
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', current_setting('test.role'));
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', current_setting('test.role'));
  EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', current_setting('test.role'));
  EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', current_setting('test.role'));
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', current_setting('test.role'));
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', current_setting('test.role'));
END $$`;

/** Where the client of the app reaches the routes of DeniedController. */
const APP_CLIENT = Symbol('APP_CLIENT');

/**
 * Each way the API sends a statement, on what the role of the app was granted nothing: raw SQL on the
 * history of the migrations, a query of a model, a batch of `$transaction([…])` and an interactive
 * transaction on a table without grants. Prisma reports each refusal (42501) in its own way.
 */
@Controller('denied')
class DeniedController {
  constructor(@Inject(APP_CLIENT) private readonly app: PrismaClient) {}

  @Get('raw')
  raw(): Promise<unknown> {
    return this.app.$queryRaw`SELECT count(*)::int AS migrations FROM "_prisma_migrations"`;
  }

  @Get('model')
  model(): Promise<unknown> {
    return this.app.company.findMany();
  }

  @Get('batch')
  batch(): Promise<unknown> {
    return this.app.$transaction([this.app.assignee.findMany(), this.app.company.findMany()]);
  }

  @Get('interactive')
  interactive(): Promise<unknown> {
    return this.app.$transaction((tx) => tx.company.findMany());
  }
}

describeDatabase(__filename, 'the role of the database of the API (db-roles.ts)', () => {
  // The roles this spec makes, the ones made by others first: a role that made another cannot go
  // before it. Named here and not at the top of the file: the names come from DATABASE_URL, and plain
  // `npm test` loads this file too, without one (see describeDatabase).
  const APP = testName('rolesapp');
  const CUSTOM = testName('rolescustom');
  const PARALLEL = testName('rolesparallel');
  const SUPER = testName('rolessuper');
  const OWNED_APP = testName('rolesownedapp');
  const MISSING = testName('rolesmissing');
  const DBA = testName('rolesdba');
  const OWNER_CREATEROLE = testName('rolesowner');
  const OWNER_PLAIN = testName('rolesplainowner');
  const NOT_OWNER = testName('rolesnotowner');
  const MIGRATOR = testName('rolesmigrator');
  const TARGET = testName('rolestarget');
  const MEMBER = testName('rolesmember');
  const ABOVE = testName('rolesabove');
  const REPLICATOR = testName('rolesreplicator');
  const MANAGER = testName('rolesmanager');
  // A name APP_DB_USER may give, with a capital: PostgreSQL keeps it as it is only between quotes.
  const CAPITALS = testName('rolescapitals').replace(/^[a-z]/, (first) => first.toUpperCase());
  const ROLES = [
    APP,
    CUSTOM,
    PARALLEL,
    SUPER,
    OWNED_APP,
    MISSING,
    DBA,
    OWNER_CREATEROLE,
    OWNER_PLAIN,
    NOT_OWNER,
    MIGRATOR,
    TARGET,
    MEMBER,
    ABOVE,
    REPLICATOR,
    MANAGER,
    CAPITALS,
  ];

  // Every connection to PostgreSQL opens a client of its own, and a test makes several.
  jest.setTimeout(COMMAND_MS);

  let db: TestDatabase | undefined;
  let logs: string[] = [];
  const run = (env: NodeJS.ProcessEnv): Promise<string> => ensureDbRoles(env, (line) => logs.push(line));
  const managed = (): NodeJS.ProcessEnv => ({ DIRECT_DATABASE_URL: db!.url, APP_DB_USER: APP, APP_SECRET });
  let appUrl: string;

  beforeAll(async () => {
    db = await createTestDatabase('roles');
    // What an interrupted run left: its databases are gone (createTestDatabase drops them first, and
    // the others are made below the same way), so its roles can go.
    await (await createTestDatabase('rolesowner')).drop();
    await (await createTestDatabase('rolesplain')).drop();
    await (await createTestDatabase('rolesrestored')).drop();
    await dropTestRoles(ROLES);
    expectSucceeded(deploy(db.url));
  }, SLOW_MS);

  afterAll(async () => {
    await db?.drop();
    await dropTestRoles(ROLES);
  }, COMMAND_MS);

  beforeEach(() => {
    logs = [];
  });

  describe('on the first start of a new installation', () => {
    /** The lines of that start: beforeEach gives every test an empty list of its own. */
    let started: string[] = [];

    beforeAll(async () => {
      appUrl = await run(managed());
      started = logs;
    }, COMMAND_MS);

    it('logs what it did, without the password', () => {
      expect(started).toEqual([
        `Rol «${APP}»: creado, contraseña aplicada (derivada de APP_SECRET).`,
        `Tiempos límite de «${APP}» en la base «${db!.name}»: statement_timeout 30s, idle_in_transaction_session_timeout 60s.`,
        expect.stringMatching(/^Permisos aplicados en el esquema «public»: /),
        verified(APP),
      ]);
      expect(started.join('\n')).not.toContain(derivedPassword(APP_SECRET));
    });

    it('creates the role without SUPERUSER, BYPASSRLS, CREATEDB, CREATEROLE nor REPLICATION, with a SCRAM password derived from APP_SECRET', async () => {
      expect(appUrl).toBe(appDatabaseUrl(db!.url, APP, derivedPassword(APP_SECRET)));
      expect((await roleOf(APP)).found).toEqual({
        superuser: false,
        bypassRls: false,
        createDb: false,
        createRole: false,
        replication: false,
        login: true,
        scram: true,
      });
    });

    // Over the port of the server, where PostgreSQL asks for the password: a server that trusts every
    // connection would let a wrong one in, and the tests of passwords would prove nothing.
    it('logs in with that password, and not with another one', async () => {
      expect(await sessionOf(appUrl)).toMatchObject({ user: APP, superuser: false, bypassRls: false });
      const wrong = urlAs(db!.url, APP, 'no-es-la-contraseña');
      await expect(sessionOf(wrong)).rejects.toThrow(/Authentication failed|password authentication failed/);
    });

    it('sets its time limits, in this database only', async () => {
      const { settings } = await roleOf(APP);

      expect(settings).toEqual([
        {
          database: db!.name,
          config: [`statement_timeout=${APP_ROLE_TIMEOUTS.statementTimeout}`, `idle_in_transaction_session_timeout=${APP_ROLE_TIMEOUTS.idleInTransactionSessionTimeout}`],
        },
      ]);
      expect(await sessionOf(appUrl)).toMatchObject({ statementTimeout: '30s', idleTimeout: '1min' });
    });

    it('may read and write every table but _prisma_migrations, AuditLog and Alert, use the sequences, call its functions, and nothing else', async () => {
      const grants = await grantsOf(db!.url, APP);
      const { _prisma_migrations: migrations, AuditLog: audit, Alert: alerts, ...tables } = grants.tables;

      expect(Object.keys(tables).length).toBeGreaterThanOrEqual(15);
      expect(Object.entries(tables).filter(([, granted]) => granted.join() !== 'SELECT,INSERT,UPDATE,DELETE')).toEqual([]);
      expect(migrations).toEqual([]);
      // The audit and the alerts are read and added to, never changed (docs/multi-tenant.md, 1E and 10.9).
      expect(audit).toEqual(['SELECT', 'INSERT']);
      expect(alerts).toEqual(['SELECT', 'INSERT']);
      // Not the functions of the triggers, and none for every role of the server.
      expect(grants.functions.filter((name) => !/^(app_|audit_insert_global$)/.test(name))).toEqual([]);
      expect(grants.functions).toEqual(expect.arrayContaining(['audit_insert_global', 'app_alert_insert', 'app_alert_purge']));
      expect(grants.publicFunctions).toEqual([]);
      expect(Object.keys(grants.sequences).length).toBeGreaterThan(0);
      expect(Object.entries(grants.sequences).filter(([, granted]) => granted.join() !== 'USAGE,SELECT')).toEqual([]);
      expect(grants.schema).toEqual({ usage: true, create: false });
      expect(grants.database).toEqual({ create: false });
      expect(started).toContain(
        `Permisos aplicados en el esquema «public»: SELECT, INSERT, UPDATE y DELETE en ${Object.keys(tables).length} tablas, SELECT e INSERT en AuditLog ` +
          `(la auditoría) y en Alert (las alertas), USAGE en ${Object.keys(grants.sequences).length} secuencias y EXECUTE en ` +
          `${grants.functions.length} ${grants.functions.length === 1 ? 'función' : 'funciones'}; sin TRUNCATE, REFERENCES ni TRIGGER, y sin acceso a _prisma_migrations.`,
      );
    });

    // A temporary table it may make: PUBLIC keeps TEMPORARY on the database, as PostgreSQL gives it.
    it('as the app: writes, and is refused the history of the migrations, TRUNCATE and new tables in the schema', async () => {
      await writeThrough(appUrl, 'Responsable de db-roles');
      await withClient(appUrl, async (app) => {
        await expect(app.$queryRaw`SELECT count(*) FROM "_prisma_migrations"`).rejects.toThrow(/42501|permission denied/);
        await expect(app.$executeRaw`TRUNCATE "Assignee" CASCADE`).rejects.toThrow(/42501|permission denied/);
        await expect(app.$executeRaw`CREATE TABLE "Intrusa" (id int)`).rejects.toThrow(/42501|permission denied/);
      });
    });

    it('gives the tables of the next migrations the same grants as they are made (default privileges of the owner)', async () => {
      const owner = serverUser();
      expect((await grantsOf(db!.url, APP)).defaults).toEqual([`S ${APP}=rU/${owner}`, `r ${APP}=arwd/${owner}`]);

      await withClient(db!.url, (owning) => owning.$executeRaw`CREATE TABLE "DeUnaMigracionNueva" (id serial PRIMARY KEY, name text)`);
      try {
        await withClient(appUrl, async (app) => {
          await app.$executeRaw`INSERT INTO "DeUnaMigracionNueva" (name) VALUES ('fila')`;
          expect(await app.$queryRaw`SELECT name FROM "DeUnaMigracionNueva"`).toEqual([{ name: 'fila' }]);
        });
      } finally {
        await withClient(db!.url, (owning) => owning.$executeRaw`DROP TABLE "DeUnaMigracionNueva"`);
      }
    });

    // PostgreSQL lets every role call a new function, until the next start: not here.
    it('gives nobody the functions of the next migrations as they are made', async () => {
      await withClient(db!.url, (owning) => owning.$executeRaw`CREATE FUNCTION "de_una_migracion_nueva"() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
      try {
        expect((await grantsOf(db!.url, APP)).publicFunctions).toEqual([]);
        await expect(withClient(appUrl, (app) => app.$queryRaw`SELECT "de_una_migracion_nueva"()`)).rejects.toThrow(/permission denied for function/);
      } finally {
        await withClient(db!.url, (owning) => owning.$executeRaw`DROP FUNCTION "de_una_migracion_nueva"()`);
      }
    });
  });

  describe('on the next start', () => {
    // pg_default_acl whole: a REVOKE of default privileges with nothing to take away adds no row,
    // for every schema (without IN SCHEMA) as for one.
    it('changes nothing: the same URL, the same grants, no default privilege twice, and the API still logs in', async () => {
      const before = { grants: await grantsOf(db!.url, APP), role: await roleOf(APP), defaultAcls: await defaultAcls(db!.url) };
      expect(before.defaultAcls).toEqual([
        // What every role may do with a new function, taken away: only the owner calls it.
        expect.stringMatching(new RegExp(`^${serverUser()} \\(global\\) f \\{${serverUser()}=X/${serverUser()}\\}$`)),
        expect.stringMatching(new RegExp(`^${serverUser()} public S \\{${APP}=rU/${serverUser()}\\}$`)),
        expect.stringMatching(new RegExp(`^${serverUser()} public r \\{${APP}=arwd/${serverUser()}\\}$`)),
      ]);

      expect(await run(managed())).toBe(appUrl);

      expect({ grants: await grantsOf(db!.url, APP), role: await roleOf(APP), defaultAcls: await defaultAcls(db!.url) }).toEqual(before);
      expect(await sessionOf(appUrl)).toMatchObject({ user: APP });
      expect(logs[0]).toBe(`Rol «${APP}»: ya existía, contraseña aplicada (derivada de APP_SECRET).`);
      expect(logs.at(-1)).toBe(verified(APP));
      expect(logs.join('\n')).not.toContain(derivedPassword(APP_SECRET));
    });

    // The REVOKEs of db-roles.ts: a role made by hand, or by an older start, may have had more.
    it('takes away what the role had beyond the grants of the app: TRUNCATE, REFERENCES, TRIGGER, MAINTAIN, EXECUTE, CREATE on the schema and on the database, and broader default privileges', async () => {
      const clean = await grantsOf(db!.url, APP);
      await withSettings(
        db!.url,
        { role: APP },
        (owning) => owning.$executeRaw`DO $$ BEGIN
          EXECUTE format('GRANT ALL ON ALL TABLES IN SCHEMA public TO %I', current_setting('test.role'));
          EXECUTE format('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO %I', current_setting('test.role'));
          EXECUTE format('GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO PUBLIC, %I', current_setting('test.role'));
          EXECUTE format('GRANT ALL ON SCHEMA public TO %I', current_setting('test.role'));
          EXECUTE format('GRANT CREATE ON DATABASE %I TO %I', current_database(), current_setting('test.role'));
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO %I', current_setting('test.role'));
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO %I', current_setting('test.role'));
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO PUBLIC, %I', current_setting('test.role'));
        END $$`,
      );
      const widened = await grantsOf(db!.url, APP);
      expect(widened.tables.Ticket).toEqual(expect.arrayContaining(['TRUNCATE', 'REFERENCES', 'TRIGGER']));
      expect(widened.tables.AuditLog).toEqual(expect.arrayContaining(['UPDATE', 'DELETE', 'TRUNCATE']));
      expect(widened.tables.Alert).toEqual(expect.arrayContaining(['UPDATE', 'DELETE', 'TRUNCATE']));
      expect(widened.publicFunctions).toEqual(expect.arrayContaining(['audit_insert_global', 'audit_log_immutable']));
      expect(widened.tables._prisma_migrations).toContain('SELECT');
      expect(widened.schema.create).toBe(true);
      expect(widened.database.create).toBe(true);

      expect(await run(managed())).toBe(appUrl);

      expect(await grantsOf(db!.url, APP)).toEqual(clean);
      expect(logs.at(-1)).toBe(verified(APP));
      await withClient(appUrl, async (app) => {
        await expect(app.$executeRaw`CREATE SCHEMA "Intruso"`).rejects.toThrow(/42501|permission denied/);
      });
    });

    // ALTER DEFAULT PRIVILEGES without IN SCHEMA: a default for every schema, which a new table gets
    // on top of the one of its schema, and which a REVOKE … IN SCHEMA does not reach.
    it('takes away the default privileges the owner gave the role for every schema, and the next tables get only the grants of the app', async () => {
      const clean = await grantsOf(db!.url, APP);
      const acls = await defaultAcls(db!.url);
      await withSettings(
        db!.url,
        { role: APP },
        (owning) => owning.$executeRaw`DO $$ BEGIN
          EXECUTE format('ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO %I', current_setting('test.role'));
          EXECUTE format('ALTER DEFAULT PRIVILEGES GRANT ALL ON SEQUENCES TO %I', current_setting('test.role'));
          EXECUTE format('ALTER DEFAULT PRIVILEGES GRANT ALL ON FUNCTIONS TO %I', current_setting('test.role'));
        END $$`,
      );
      expect((await grantsOf(db!.url, APP)).defaults).toEqual([
        `S ${APP}=rU/${serverUser()}`,
        `S ${APP}=rwU/${serverUser()} (global)`,
        `f ${APP}=X/${serverUser()} (global)`,
        `r ${APP}=arwd/${serverUser()}`,
        expect.stringMatching(new RegExp(`^r ${APP}=arwdDxt(m)?/${serverUser()} \\(global\\)$`)),
      ]);

      expect(await run(managed())).toBe(appUrl);

      expect(await grantsOf(db!.url, APP)).toEqual(clean);
      expect(await defaultAcls(db!.url)).toEqual(acls);
      await withClient(db!.url, (owning) => owning.$executeRaw`CREATE TABLE "TrasUnPrivilegioGlobal" (id serial PRIMARY KEY)`);
      try {
        const { tables, sequences } = await grantsOf(db!.url, APP);
        expect({ table: tables.TrasUnPrivilegioGlobal, sequence: sequences.TrasUnPrivilegioGlobal_id_seq }).toEqual({
          table: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
          sequence: ['USAGE', 'SELECT'],
        });
      } finally {
        await withClient(db!.url, (owning) => owning.$executeRaw`DROP TABLE "TrasUnPrivilegioGlobal"`);
      }
    });

    // Any character SASLprep leaves as it is, over the network: SCRAM, and a URL percent-encoded whole.
    it('sets the password of APP_DB_PASSWORD, with characters of every kind, and the derived one again once it is emptied', async () => {
      const special = await run({ ...managed(), APP_DB_PASSWORD: 'p@ss:w/rd#%25x?&= ñ\u{1f642}' });

      expect(special).toBe(urlAs(db!.url, APP, 'p@ss:w/rd#%25x?&= ñ\u{1f642}'));
      expect(await sessionOf(special)).toMatchObject({ user: APP });
      await expect(sessionOf(appUrl)).rejects.toThrow(/Authentication failed|password authentication failed/);

      expect(await run({ ...managed(), APP_DB_PASSWORD: '' })).toBe(appUrl);
      expect(await sessionOf(appUrl)).toMatchObject({ user: APP });
      await expect(sessionOf(special)).rejects.toThrow(/Authentication failed|password authentication failed/);
    });

    // What the URL of the owner sets for its own session (options) comes before what ALTER ROLE … IN
    // DATABASE gives the role: carried over, the API would run without its time limit while the log
    // says it has one.
    it('leaves the options of the URL of the owner out of the URL of the API, and its time limits hold', async () => {
      const owning = new URL(db!.url);
      owning.searchParams.set('options', '-c statement_timeout=0');
      expect(await sessionOf(owning.href)).toMatchObject({ statementTimeout: '0' });

      const url = await run({ ...managed(), DIRECT_DATABASE_URL: owning.href });

      expect(new URL(url).searchParams.has('options')).toBe(false);
      expect(await sessionOf(url)).toMatchObject({ user: APP, statementTimeout: '30s' });
      expect(logs[0]).toMatch(/^AVISO: la URL de la API no lleva este parámetro de DIRECT_DATABASE_URL: options\. /);
      expect(logs.at(-1)).toBe(verified(APP));
    });
  });

  // docs/multi-tenant.md, 1A: "Un 42501 real (sobre _prisma_migrations) responde 404". Real errors of
  // Prisma, through the filter as the API has it: the text the filter reads the SQLSTATE from is
  // Prisma's, and a version of Prisma that wrote it otherwise would fail here, not in production.
  describe('a statement the database refuses to the API (42501)', () => {
    let app: PrismaClient | undefined;
    let api: INestApplication<App> | undefined;
    const logged = { log: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(), verbose: jest.fn(), fatal: jest.fn() } satisfies LoggerService;

    /** A Nest application with the filter registered as in AppModule, its routes on a client of the app. */
    async function startApi(client: PrismaClient): Promise<INestApplication<App>> {
      const moduleRef = await Test.createTestingModule({
        controllers: [DeniedController],
        providers: [
          { provide: APP_CLIENT, useValue: client },
          { provide: APP_FILTER, useClass: PrismaExceptionFilter },
        ],
      }).compile();
      const nest: INestApplication<App> = moduleRef.createNestApplication({ logger: logged });
      await nest.init();
      return nest;
    }

    beforeAll(async () => {
      app = new PrismaClient({ datasourceUrl: appUrl });
      api = await startApi(app);
      // A table the role of the app is granted nothing on, as one a migration made without the
      // grants of the start; the next start gives them back.
      await withSettings(
        db!.url,
        { role: APP },
        (owning) => owning.$executeRaw`DO $$ BEGIN EXECUTE format('REVOKE ALL ON "Company" FROM %I', current_setting('test.role')); END $$`,
      );
    }, COMMAND_MS);

    afterAll(async () => {
      await api?.close();
      await app?.$disconnect();
    }, COMMAND_MS);

    it.each(['raw', 'model', 'batch', 'interactive'])(
      'answers the refusal of a %s query with the 404 of a record that is not there, and logs it as an error',
      async (route) => {
        logged.error.mockClear();

        const response = await request(api!.getHttpServer()).get(`/denied/${route}`);

        expect({ status: response.status, body: response.body as unknown }).toEqual({
          status: 404,
          body: { message: NO_RECORD_MESSAGE, error: 'Not Found', statusCode: 404 },
        });
        expect(logged.error).toHaveBeenCalledTimes(1);
        expect(logged.error).toHaveBeenCalledWith(
          expect.stringMatching(new RegExp(`^La base de datos le negó un permiso a la API en GET /denied/${route} \\(SQLSTATE 42501\\): permission denied for table \\w+; se respondió 404\\.$`)),
          expect.stringMatching(/permission denied for table/),
          'PrismaExceptionFilter',
        );
      },
    );

    it('gives the table back on the next start', async () => {
      expect(await run(managed())).toBe(appUrl);

      expect((await request(api!.getHttpServer()).get('/denied/model')).status).toBe(200);
      expect((await grantsOf(db!.url, APP)).tables.Company).toEqual(['SELECT', 'INSERT', 'UPDATE', 'DELETE']);
    });
  });

  // README, "Restaurar un respaldo anterior a una actualización": DROP SCHEMA public CASCADE; CREATE
  // SCHEMA public; pg_restore --no-owner --no-privileges. The new schema has no grants at all.
  describe('after restoring a backup over a schema made again', () => {
    const fixture = JSON.parse(readFileSync(join(FIXTURE_DIR, 'fixture.json'), 'utf8')) as {
      postgres: { image: string };
      dump: { file: string };
      counts: Record<string, number>;
    };

    beforeAll(async () => {
      await withClient(db!.url, async (owning) => {
        await owning.$executeRaw`DROP SCHEMA public CASCADE`;
        await owning.$executeRaw`CREATE SCHEMA public`;
      });
      const restored = pgRestore(join(FIXTURE_DIR, fixture.dump.file), db!, fixture.postgres.image);
      if (restored.status !== 0) throw new Error(`pg_restore no pudo restaurar el respaldo de la v1 (código de salida ${restored.status}):\n${restored.output}`);
      expectSucceeded(deploy(db!.url));
    }, SLOW_MS);

    it('leaves the role without access until the next start, which gives it back without a manual step', async () => {
      await expect(withClient(appUrl, (app) => app.$queryRaw`SELECT count(*) FROM public."Ticket"`)).rejects.toThrow(/permission denied for schema public/);
      expect((await grantsOf(db!.url, APP)).defaults).toEqual([]);

      expect(await run(managed())).toBe(appUrl);

      const [{ tickets }] = await withClient(urlWithContext(appUrl, { spaceId: 1 }), (app) => app.$queryRaw<{ tickets: number }[]>`SELECT count(*)::int AS tickets FROM "Ticket"`);
      expect(tickets).toBe(fixture.counts.Ticket);
      await writeThrough(appUrl, 'Responsable después de restaurar');
      expect((await grantsOf(db!.url, APP)).defaults).toHaveLength(2);
      expect(logs.some((line) => line.startsWith('Permisos aplicados en el esquema «public»'))).toBe(true);
    });
  });

  describe('an installation from before the two URLs, with only DATABASE_URL, of the owner', () => {
    it('prepares no role, connects the API as the owner and warns that row-level security does not protect it', async () => {
      const before = { roles: await withClient(db!.url, (owning) => owning.$queryRaw`SELECT rolname FROM pg_roles ORDER BY 1`), grants: await grantsOf(db!.url, APP) };

      expect(await run({ DATABASE_URL: db!.url, APP_SECRET })).toBe(db!.url);
      expect(await run({ DATABASE_URL: db!.url, DIRECT_DATABASE_URL: db!.url, APP_SECRET })).toBe(db!.url);

      expect({ roles: await withClient(db!.url, (owning) => owning.$queryRaw`SELECT rolname FROM pg_roles ORDER BY 1`), grants: await grantsOf(db!.url, APP) }).toEqual(
        before,
      );
      expect(logs).toHaveLength(2);
      for (const line of logs)
        expect(line).toMatch(
          new RegExp(`^AVISO: DATABASE_URL usa el usuario dueño de las tablas \\(«${serverUser()}»\\): .*la seguridad por filas \\(RLS\\) no la protege`),
        );
    });

    // A backup does not keep who may call a function (--no-privileges), and PostgreSQL lets every role of
    // the server call a new one. There is no role of the API to prepare here, but that has to be mended too.
    it('takes the functions of a restored backup away from every other role of the server', async () => {
      const { image } = (JSON.parse(readFileSync(join(FIXTURE_DIR, 'fixture.json'), 'utf8')) as { postgres: { image: string } }).postgres;
      const dump = pgDump(db!, image);
      const restored = await createTestDatabase('rolesrestored');
      try {
        await withClient(restored.url, async (owning) => {
          await owning.$executeRaw`DROP SCHEMA public CASCADE`;
          await owning.$executeRaw`CREATE SCHEMA public`;
        });
        expectSucceeded(pgRestore(dump, restored, image));
        const open = async () => (await grantsOf(restored.url, serverUser())).publicFunctions;
        expect(await open()).toEqual(expect.arrayContaining(['app_user_other_spaces', 'audit_insert_global']));

        expect(await run({ DATABASE_URL: restored.url, APP_SECRET })).toBe(restored.url);

        expect(await open()).toEqual([]);
        expect(logs).toHaveLength(1);
        // Nor the ones a later migration makes, until the next start.
        await withClient(restored.url, (owning) => owning.$executeRaw`CREATE FUNCTION "siguiente"() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
        expect(await open()).toEqual([]);
        const defaults = await defaultAcls(restored.url);
        expect(await run({ DATABASE_URL: restored.url, DIRECT_DATABASE_URL: restored.url, APP_SECRET })).toBe(restored.url);
        expect(await defaultAcls(restored.url)).toEqual(defaults);
      } finally {
        await restored.drop();
      }
    }, SLOW_MS);
  });

  describe('DATABASE_URL with a role of its own', () => {
    const password = 'Otra:clave/#%ñ';
    const own = (): string => urlAs(db!.url, CUSTOM, password);

    it('takes the role and its password from it: creates the role with that password, gives it its grants and answers that URL', async () => {
      expect(await run({ DIRECT_DATABASE_URL: db!.url, DATABASE_URL: own(), APP_SECRET, APP_DB_USER: APP })).toBe(own());

      expect(await sessionOf(own())).toMatchObject({ user: CUSTOM, superuser: false, bypassRls: false, statementTimeout: '30s' });
      await writeThrough(own(), 'Responsable de un rol propio');
      expect(logs[0]).toBe(`Rol «${CUSTOM}»: creado, contraseña aplicada (la de DATABASE_URL).`);
    });

    // The password of a role of DATABASE_URL is the operator's: the start sets it only when it
    // creates the role, so a change of the URL alone does not replace the one in PostgreSQL.
    it('never replaces its password: a URL with another one is refused, with what to do', async () => {
      const other = urlAs(db!.url, CUSTOM, 'una-distinta');

      await expect(run({ DIRECT_DATABASE_URL: db!.url, DATABASE_URL: other })).rejects.toThrow(
        new RegExp(`^La API no podría conectarse como «${CUSTOM}»: .* Si cambiaste la contraseña en DATABASE_URL, cámbiala también en PostgreSQL`),
      );
      expect(logs[0]).toBe(`Rol «${CUSTOM}»: ya existía, su contraseña no se toca: es la de DATABASE_URL.`);
      expect(await sessionOf(own())).toMatchObject({ user: CUSTOM });
    });
  });

  describe('several starts at once', () => {
    // Without the lock of the transaction, most of them fail with a duplicate key in pg_authid.
    it('all succeed, and only one creates the role', async () => {
      const env = { DIRECT_DATABASE_URL: db!.url, APP_DB_USER: PARALLEL, APP_SECRET };

      const urls = await Promise.all(Array.from({ length: 6 }, () => run(env)));

      expect(new Set(urls)).toEqual(new Set([appDatabaseUrl(db!.url, PARALLEL, derivedPassword(APP_SECRET))]));
      expect(logs.filter((line) => line.startsWith(`Rol «${PARALLEL}»: creado`))).toHaveLength(1);
      expect(logs.filter((line) => line.startsWith(`Rol «${PARALLEL}»: ya existía`))).toHaveLength(5);
      expect(await sessionOf(urls[0])).toMatchObject({ user: PARALLEL });
    });
  });

  // README, "Con un docker-compose.yml propio u otro servidor de PostgreSQL": the role an installation
  // used before (another APP_DB_USER, or that of a DATABASE_URL) keeps its grants on the tables and
  // the default privileges for the next ones; so does the role of another installation, if both used
  // the same name. Here, those of the two cases above.
  describe('other roles with grants in the schema', () => {
    it('are named in a warning on every start, until the REVOKEs of the README take everything away from them', async () => {
      expect(await run(managed())).toBe(appUrl);
      expect(logs).toContainEqual(
        expect.stringMatching(
          new RegExp(`^AVISO: además de «${APP}», «${CUSTOM}», «${PARALLEL}» tienen permisos sobre tablas o secuencias del esquema «public», o privilegios por defecto`),
        ),
      );

      for (const role of [CUSTOM, PARALLEL]) await withSettings(db!.url, { role }, readmeRevokes);
      logs = [];
      expect(await run(managed())).toBe(appUrl);

      expect(logs.filter((line) => line.startsWith('AVISO'))).toEqual([]);
      for (const role of [CUSTOM, PARALLEL]) {
        const left = await grantsOf(db!.url, role);
        expect({
          tables: Object.values(left.tables).flat(),
          sequences: Object.values(left.sequences).flat(),
          functions: left.functions,
          schema: left.schema,
          defaults: left.defaults,
        }).toEqual({
          tables: [],
          sequences: [],
          functions: [],
          schema: { usage: false, create: false },
          defaults: [],
        });
      }
      await expect(withClient(urlAs(db!.url, CUSTOM, 'Otra:clave/#%ñ'), (custom) => custom.$queryRaw`SELECT count(*) FROM public."Ticket"`)).rejects.toThrow(
        /permission denied/,
      );
    });
  });

  // What the REVOKEs of the start cannot take away, the check as the app finds, and the start stops
  // before the API: docs/multi-tenant.md, 3.6, wants the role with exactly the grants of the app.
  describe('privileges the start cannot set', () => {
    it('stops the start when the role has a privilege given to PUBLIC, and says which', async () => {
      await withClient(db!.url, (owning) => owning.$executeRaw`GRANT TRUNCATE ON "Ticket" TO PUBLIC`);
      try {
        await expect(run(managed())).rejects.toThrow(
          new RegExp(`^Los permisos de «${APP}» en la base de datos y en su esquema «public» no son los de la API\\. Le sobran: TRUNCATE en «Ticket»\\. .*REVOKE`),
        );
        expect(logs).not.toContain(verified(APP));
      } finally {
        await withClient(db!.url, (owning) => owning.$executeRaw`REVOKE TRUNCATE ON "Ticket" FROM PUBLIC`);
      }
      expect(await run(managed())).toBe(appUrl);
    });

    // An owner that is not a superuser cannot take a grant of another user away, and PostgreSQL only
    // warns: a function of someone else, which PostgreSQL gave to every role. One of an extension is
    // not of the application, and is let be.
    it('stops the start when every role of the server may call a function of the schema it cannot revoke, and says which', async () => {
      const problem = new RegExp(
        `^Los permisos de «${APP}» en la base de datos y en su esquema «public» no son los de la API\\. Le sobran: EXECUTE para PUBLIC en la función «ajena»\\. `,
      );
      await withSettings(
        db!.url,
        { role: MIGRATOR },
        (owning) => owning.$executeRaw`DO $$ BEGIN
          EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER PASSWORD %L', current_setting('test.role'), 'clave-del-migrador');
          EXECUTE format('GRANT ALL ON ALL TABLES IN SCHEMA public TO %I WITH GRANT OPTION', current_setting('test.role'));
          EXECUTE format('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO %I WITH GRANT OPTION', current_setting('test.role'));
          EXECUTE format('GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO %I WITH GRANT OPTION', current_setting('test.role'));
          EXECUTE format('GRANT USAGE ON SCHEMA public TO %I WITH GRANT OPTION', current_setting('test.role'));
          CREATE FUNCTION "ajena"() RETURNS int LANGUAGE sql AS 'SELECT 1';
          GRANT EXECUTE ON FUNCTION "ajena"() TO PUBLIC;
        END $$`,
      );
      const env = { DIRECT_DATABASE_URL: urlAs(db!.url, MIGRATOR, 'clave-del-migrador'), DATABASE_URL: appUrl };
      try {
        await expect(run(env)).rejects.toThrow(problem);
        expect(logs).not.toContain(verified(APP));
      } finally {
        await withSettings(
          db!.url,
          { role: MIGRATOR },
          (owning) => owning.$executeRaw`DO $$ BEGIN
          DROP FUNCTION "ajena"();
          EXECUTE format('DROP OWNED BY %I', current_setting('test.role'));
        END $$`,
        );
      }
      // The superuser takes it all back, and an extension in the schema does not stop the start.
      await withClient(db!.url, (owning) => owning.$executeRaw`CREATE EXTENSION "pg_trgm" SCHEMA public`);
      try {
        await withClient(db!.url, (owning) => owning.$executeRaw`GRANT EXECUTE ON FUNCTION "similarity"(text, text) TO PUBLIC`);
        expect(await run(managed())).toBe(appUrl);
        expect((await grantsOf(db!.url, APP)).publicFunctions).toEqual(['similarity']);
      } finally {
        await withClient(db!.url, (owning) => owning.$executeRaw`DROP EXTENSION "pg_trgm"`);
      }
    });

    // With CREATE on the database the role makes schemas of its own, and tables in them that none of
    // the grants of the start reach.
    it('stops the start when PUBLIC may create schemas in the database, and says how to take that away', async () => {
      await withClient(db!.url, (owning) => owning.$executeRaw`DO $$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO PUBLIC', current_database()); END $$`);
      try {
        await expect(run(managed())).rejects.toThrow(
          new RegExp(
            `^Los permisos de «${APP}» en la base de datos y en su esquema «public» no son los de la API\\. Le sobran: CREATE en la base de datos\\. .*` +
              `Si CREATE en la base de datos le llega de PUBLIC, quítalo como dueño de la base de datos o como superusuario: REVOKE CREATE ON DATABASE ${db!.name} FROM PUBLIC\\.$`,
          ),
        );
        expect(logs).not.toContain(verified(APP));
      } finally {
        await withClient(db!.url, (owning) => owning.$executeRaw`DO $$ BEGIN EXECUTE format('REVOKE CREATE ON DATABASE %I FROM PUBLIC', current_database()); END $$`);
      }
      expect(await run(managed())).toBe(appUrl);
    });

    // A DIRECT_DATABASE_URL whose user only reads the tables: its GRANTs give nothing, and PostgreSQL
    // says so only with a WARNING, which Prisma drops.
    it('stops the start when the user of DIRECT_DATABASE_URL does not own the tables and its GRANTs give nothing', async () => {
      await withSettings(
        db!.url,
        { reader: NOT_OWNER, target: TARGET },
        (server) => server.$executeRaw`DO $$ BEGIN
          EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', current_setting('test.reader'), 'clave-del-lector');
          EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', current_setting('test.reader'));
          EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA public TO %I', current_setting('test.reader'));
          EXECUTE format('GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', current_setting('test.reader'));
          EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', current_setting('test.target'), 'clave-del-destino');
        END $$`,
      );

      await expect(
        run({ DIRECT_DATABASE_URL: urlAs(db!.url, NOT_OWNER, 'clave-del-lector'), DATABASE_URL: urlAs(db!.url, TARGET, 'clave-del-destino') }),
      ).rejects.toThrow(
        new RegExp(
          `^Los permisos de «${TARGET}» en la base de datos y en su esquema «public» no son los de la API\\. Le faltan: .* Si el usuario de DIRECT_DATABASE_URL no es el dueño de las tablas`,
        ),
      );
      expect(Object.values((await grantsOf(db!.url, TARGET)).tables).flat()).toEqual([]);
    });
  });

  describe('a role above row-level security', () => {
    it('refuses the owner as APP_DB_USER, before touching it', async () => {
      await expect(run({ ...managed(), APP_DB_USER: serverUser() })).rejects.toThrow(`APP_DB_USER es «${serverUser()}», el usuario dueño de las tablas`);
    });

    // docs/multi-tenant.md, 3.6: the role owns nothing and has neither CREATEDB, CREATEROLE nor
    // REPLICATION. A member of the owner does all the owner does (here the owner is the user of the
    // server), a member of a role with BYPASSRLS, REPLICATION or CREATEROLE gets it with SET ROLE (REPLICATION
    // reads every change of every table through logical decoding), pg_write_all_data writes every
    // table whatever the grants, and pg_execute_server_program runs a program on the server as its
    // user (COPY … TO PROGRAM). Each change is undone after.
    type Change = (server: PrismaClient) => Prisma.PrismaPromise<number>;
    const unfit: [string, Change, Change, string][] = [
      [
        'with CREATEDB',
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('ALTER ROLE %I CREATEDB', current_setting('test.role')); END $$`,
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('ALTER ROLE %I NOCREATEDB', current_setting('test.role')); END $$`,
        'tiene CREATEDB',
      ],
      [
        'with CREATEROLE',
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('ALTER ROLE %I CREATEROLE', current_setting('test.role')); END $$`,
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('ALTER ROLE %I NOCREATEROLE', current_setting('test.role')); END $$`,
        'tiene CREATEROLE',
      ],
      [
        'with REPLICATION',
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('ALTER ROLE %I REPLICATION', current_setting('test.role')); END $$`,
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('ALTER ROLE %I NOREPLICATION', current_setting('test.role')); END $$`,
        'tiene REPLICATION, con lo que lee por decodificación lógica todos los cambios de todas las tablas',
      ],
      [
        'a member of a role with REPLICATION',
        (server) => server.$executeRaw`DO $$ BEGIN
          EXECUTE format('CREATE ROLE %I NOLOGIN REPLICATION', current_setting('test.replicator'));
          EXECUTE format('GRANT %I TO %I', current_setting('test.replicator'), current_setting('test.role'));
        END $$`,
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('DROP ROLE %I', current_setting('test.replicator')); END $$`,
        `es miembro de «${REPLICATOR}», con REPLICATION, así que con SET ROLE leería por decodificación lógica todos los cambios de todas las tablas`,
      ],
      [
        'a member of a role with CREATEROLE',
        (server) => server.$executeRaw`DO $$ BEGIN
          EXECUTE format('CREATE ROLE %I NOLOGIN CREATEROLE', current_setting('test.manager'));
          EXECUTE format('GRANT %I TO %I', current_setting('test.manager'), current_setting('test.role'));
        END $$`,
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('DROP ROLE %I', current_setting('test.manager')); END $$`,
        `es miembro de «${MANAGER}», con CREATEROLE o CREATEDB, así que con SET ROLE crearía roles o bases de datos`,
      ],
      [
        'a member of pg_write_all_data',
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('GRANT pg_write_all_data TO %I', current_setting('test.role')); END $$`,
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('REVOKE pg_write_all_data FROM %I', current_setting('test.role')); END $$`,
        'es miembro de pg_write_all_data',
      ],
      [
        'a member of the owner of the tables',
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('GRANT %I TO %I', current_setting('test.owner'), current_setting('test.role')); END $$`,
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('REVOKE %I FROM %I', current_setting('test.owner'), current_setting('test.role')); END $$`,
        'es dueño de la base de datos, del esquema «public» o de tablas suyas, o miembro del rol que lo es',
      ],
      [
        'a member of a role with BYPASSRLS',
        (server) => server.$executeRaw`DO $$ BEGIN
          EXECUTE format('CREATE ROLE %I NOLOGIN BYPASSRLS', current_setting('test.above'));
          EXECUTE format('GRANT %I TO %I', current_setting('test.above'), current_setting('test.role'));
        END $$`,
        // DROP ROLE takes its memberships away with it.
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('DROP ROLE %I', current_setting('test.above')); END $$`,
        `es miembro de «${ABOVE}», superusuario o con BYPASSRLS, así que con SET ROLE pasaría por encima de la seguridad por filas (RLS)`,
      ],
      [
        'a member of pg_execute_server_program',
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('GRANT pg_execute_server_program TO %I', current_setting('test.role')); END $$`,
        (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('REVOKE pg_execute_server_program FROM %I', current_setting('test.role')); END $$`,
        'es miembro de pg_execute_server_program, que lee o escribe archivos del servidor o ejecuta programas en él',
      ],
    ];

    it.each(unfit)('refuses a role %s, before touching its password', async (_case, change, undo, reason) => {
      const settings = { role: APP, owner: serverUser(), above: ABOVE, replicator: REPLICATOR, manager: MANAGER };
      await withSettings(testServerUrl().href, settings, change);
      try {
        await expect(run({ ...managed(), APP_DB_PASSWORD: 'otra-contraseña-que-no-debe-quedar' })).rejects.toThrow(`El rol «${APP}» no sirve para la API: ${reason}`);
        expect(await sessionOf(appUrl)).toMatchObject({ user: APP });
      } finally {
        await withSettings(testServerUrl().href, settings, undo);
      }
      expect(await run(managed())).toBe(appUrl);
    });

    it('refuses a superuser as APP_DB_USER, and leaves its password as it was', async () => {
      await withSettings(
        testServerUrl().href,
        { role: SUPER },
        (server) =>
          server.$executeRaw`DO $$ BEGIN EXECUTE format('CREATE ROLE %I LOGIN SUPERUSER PASSWORD %L', current_setting('test.role'), 'clave-del-superusuario'); END $$`,
      );

      await expect(run({ ...managed(), APP_DB_USER: SUPER })).rejects.toThrow(`El rol «${SUPER}» es superusuario o tiene BYPASSRLS`);
      expect(await sessionOf(urlAs(db!.url, SUPER, 'clave-del-superusuario'))).toMatchObject({ user: SUPER, superuser: true });
    });
  });

  describe('an owner of the tables that is not a superuser (a managed database)', () => {
    /** A database owned by a new role `owner` (with or without CREATEROLE), migrated by it: the URL of that owner. */
    async function ownedDatabase(label: string, owner: string, attributes: 'CREATEROLE' | 'NOCREATEROLE'): Promise<{ database: TestDatabase; url: string }> {
      const database = await createTestDatabase(label);
      await withSettings(
        testServerUrl().href,
        { owner, database: database.name, attributes },
        (server) =>
          server.$executeRaw`DO $$ BEGIN
          EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER %s PASSWORD %L', current_setting('test.owner'),
                         CASE current_setting('test.attributes') WHEN 'CREATEROLE' THEN 'CREATEROLE' ELSE 'NOCREATEROLE' END, 'clave-del-dueño');
          EXECUTE format('ALTER DATABASE %I OWNER TO %I', current_setting('test.database'), current_setting('test.owner'));
        END $$`,
      );
      const url = urlAs(database.url, owner, 'clave-del-dueño');
      expectSucceeded(deploy(url));
      return { database, url };
    }

    describe('with CREATEROLE', () => {
      let owned: { database: TestDatabase; url: string } | undefined;

      beforeAll(async () => {
        owned = await ownedDatabase('rolesowner', OWNER_CREATEROLE, 'CREATEROLE');
      }, SLOW_MS);

      afterAll(async () => {
        await owned?.database.drop();
      }, COMMAND_MS);

      it('creates the role and sets its password and time limits, on every start', async () => {
        const env = { DIRECT_DATABASE_URL: owned!.url, APP_DB_USER: OWNED_APP, APP_SECRET };

        const url = await run(env);
        expect(await run(env)).toBe(url);

        expect(logs.filter((line) => line.startsWith('AVISO'))).toEqual([]);
        expect(await sessionOf(url)).toEqual({ user: OWNED_APP, superuser: false, bypassRls: false, statementTimeout: '30s', idleTimeout: '1min' });
        const { tables, functions, publicFunctions } = await grantsOf(owned!.url, OWNED_APP);
        expect({ migrations: tables._prisma_migrations, tickets: tables.Ticket, audit: tables.AuditLog, alerts: tables.Alert }).toEqual({
          migrations: [],
          tickets: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
          audit: ['SELECT', 'INSERT'],
          alerts: ['SELECT', 'INSERT'],
        });
        expect(functions).toContain('audit_insert_global');
        expect(publicFunctions).toEqual([]);
        await writeThrough(url, 'Responsable de un dueño con CREATEROLE');
      });

      // The README describes DIRECT_DATABASE_URL and DATABASE_URL apart: with the superuser in the
      // first and this owner in the second, the users differ, yet the API would run as the owner.
      it('refuses the owner of the tables as the role of DATABASE_URL when DIRECT_DATABASE_URL is a superuser, and leaves its rights as they were', async () => {
        const superuserHere = owned!.database.url;

        await expect(run({ DIRECT_DATABASE_URL: superuserHere, DATABASE_URL: owned!.url })).rejects.toThrow(
          `El rol «${OWNER_CREATEROLE}» no sirve para la API: es dueño de la base de datos, del esquema «public» o de tablas suyas`,
        );

        expect((await grantsOf(superuserHere, OWNER_CREATEROLE)).tables.Ticket).toEqual(expect.arrayContaining(['TRUNCATE', 'REFERENCES', 'TRIGGER']));
        expect(await sessionOf(owned!.url)).toMatchObject({ user: OWNER_CREATEROLE });
      });

      // Made by the superuser: OWNED_APP, made by the owner, has the owner as a member (PostgreSQL 16
      // gives the role that creates another ADMIN on it), and a membership the other way round would
      // be a loop, which PostgreSQL refuses.
      it('refuses a member of the owner of the tables, before touching its password', async () => {
        await withSettings(
          testServerUrl().href,
          { owner: OWNER_CREATEROLE, role: MEMBER },
          (server) => server.$executeRaw`DO $$ BEGIN
            EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', current_setting('test.role'), 'clave-del-miembro');
            EXECUTE format('GRANT %I TO %I', current_setting('test.owner'), current_setting('test.role'));
          END $$`,
        );

        await expect(run({ DIRECT_DATABASE_URL: owned!.url, APP_DB_USER: MEMBER, APP_SECRET })).rejects.toThrow(
          `El rol «${MEMBER}» no sirve para la API: es dueño de la base de datos, del esquema «public» o de tablas suyas, o miembro del rol que lo es`,
        );
        expect(await sessionOf(urlAs(owned!.url, MEMBER, 'clave-del-miembro'))).toMatchObject({ user: MEMBER });
      });
    });

    describe('without CREATEROLE', () => {
      let owned: { database: TestDatabase; url: string } | undefined;

      beforeAll(async () => {
        owned = await ownedDatabase('rolesplain', OWNER_PLAIN, 'NOCREATEROLE');
      }, SLOW_MS);

      afterAll(async () => {
        await owned?.database.drop();
      }, COMMAND_MS);

      it('cannot create the role, and says what to do', async () => {
        await expect(run({ DIRECT_DATABASE_URL: owned!.url, APP_DB_USER: MISSING, APP_SECRET })).rejects.toThrow(
          `El usuario dueño de las tablas («${OWNER_PLAIN}») no puede crear el rol «${MISSING}»: le falta CREATEROLE.`,
        );
        expect((await roleOf(MISSING)).found).toBeUndefined();
      });

      // Unquoted, the CREATE ROLE it asks for would make the role in lower case, and the next start
      // would still not find it.
      it('asks for a CREATE ROLE that names that very role, quoted when it has capitals', async () => {
        await expect(run({ DIRECT_DATABASE_URL: owned!.url, APP_DB_USER: MISSING, APP_SECRET })).rejects.toThrow(`(CREATE ROLE ${MISSING} LOGIN PASSWORD '…')`);
        await expect(run({ DIRECT_DATABASE_URL: owned!.url, APP_DB_USER: CAPITALS, APP_SECRET })).rejects.toThrow(
          `El usuario dueño de las tablas («${OWNER_PLAIN}») no puede crear el rol «${CAPITALS}»: le falta CREATEROLE. Pide a quien administra el servidor ` +
            `de PostgreSQL que cree el rol (CREATE ROLE "${CAPITALS}" LOGIN PASSWORD '…'), y pon su URL en DATABASE_URL.`,
        );
      });

      // Without a role of its own for the API: DATABASE_URL names the owner.
      it('connects the API as the owner, takes its functions away from every role, and names the ones of another user', async () => {
        const env = { DATABASE_URL: owned!.url, APP_SECRET };
        const admin = owned!.database.url;
        await withClient(owned!.url, (owning) => owning.$executeRaw`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO PUBLIC`);
        expect((await grantsOf(admin, OWNER_PLAIN)).publicFunctions).toContain('audit_insert_global');

        expect(await run(env)).toBe(owned!.url);
        expect((await grantsOf(admin, OWNER_PLAIN)).publicFunctions).toEqual([]);
        expect(logs).toHaveLength(1);

        await withClient(admin, (server) => server.$executeRaw`CREATE FUNCTION public."ajena"() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
        try {
          logs = [];
          expect(await run(env)).toBe(owned!.url);
          expect(logs).toHaveLength(2);
          expect(logs[1]).toMatch(new RegExp(`^AVISO: «${OWNER_PLAIN}» no pudo quitarles .* en el esquema «public»: «ajena»\\.`));
        } finally {
          await withClient(admin, (server) => server.$executeRaw`DROP FUNCTION public."ajena"()`);
        }
      });

      // The administrator of the server made the role, and DATABASE_URL names it.
      it('gives its grants to a role made beforehand by the administrator of the server, and warns that the time limits are missing', async () => {
        await withSettings(
          testServerUrl().href,
          { role: DBA },
          (server) => server.$executeRaw`DO $$ BEGIN EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', current_setting('test.role'), 'clave-del-dba'); END $$`,
        );
        const url = urlAs(owned!.url, DBA, 'clave-del-dba');

        expect(await run({ DIRECT_DATABASE_URL: owned!.url, DATABASE_URL: url })).toBe(url);

        await writeThrough(url, 'Responsable de un rol del administrador');
        expect(logs).toContainEqual(
          expect.stringMatching(new RegExp(`^AVISO: el usuario dueño de las tablas \\(«${OWNER_PLAIN}»\\) no puede fijar los tiempos límite de «${DBA}»`)),
        );
        expect((await roleOf(DBA)).settings).toEqual([]);
      });
    });
  });

  // docs/multi-tenant.md, 1A: "Una consulta de más de 30 s como support_app se corta, y una importación
  // grande sigue funcionando". The import raises the limit for its own transaction, as
  // transfer/sheet-import.ts does it; both at once, so the run waits half a minute only once.
  it('cuts a statement of the app that runs for more than 30 s, but not one in the transaction of an import', async () => {
    await withClient(appUrl, async (app) => {
      const [plain, imported] = await Promise.allSettled([
        app.$queryRaw`SELECT pg_sleep(31)`,
        app.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('statement_timeout', ${IMPORT_STATEMENT_TIMEOUT}, true)`;
          return tx.$queryRaw<{ slept: boolean }[]>`SELECT true AS slept FROM pg_sleep(31)`;
        }, IMPORT_TRANSACTION),
      ]);

      expect(plain.status).toBe('rejected');
      expect(plain.status === 'rejected' && String(plain.reason)).toMatch(/57014|statement timeout/);
      expect(imported).toEqual({ status: 'fulfilled', value: [{ slept: true }] });
    });
  });
});
