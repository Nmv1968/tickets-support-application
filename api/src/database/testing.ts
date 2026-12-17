import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams, SpawnSyncReturns } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { ensureDbRoles } from '../db-roles';
import { PgRestore } from '../spaces/import/pg-restore';

// What the specs that run against a real PostgreSQL share: the `*.db-spec.ts` files, which only
// `npm run test:db` runs. Plain `npm test` needs no database and never runs them (its testRegex
// wants `.spec.ts`, and they end in `-spec.ts`). Each db-spec works in databases of its own, which it
// creates on the server of DATABASE_URL and drops when it ends, and so with the roles it makes
// (testName); the database of DATABASE_URL itself is only where it connects to create and drop
// them. Only tests load this file: the build leaves it out (tsconfig.build.json).

/** Folder of the API: where the Prisma CLI runs. */
const API_DIR = join(__dirname, '..', '..');

/** The schema of the API, for the `--schema` of the Prisma CLI. */
export const SCHEMA = join(API_DIR, 'prisma', 'schema.prisma');

/** The folder of the migrations of this checkout. */
export const MIGRATIONS = join(API_DIR, 'prisma', 'migrations');

/**
 * The end of the name of every database a db-spec touches, the one of DATABASE_URL included. They
 * create and drop databases with the rights of that connection: a URL left over from development,
 * or worse, from an installation, would lose a real database.
 */
const TEST_SUFFIX = '_test';

/** Longest name PostgreSQL keeps whole (NAMEDATALEN - 1); a longer one is cut, and two specs could end up sharing it. */
const MAX_NAME_BYTES = 63;

/** A secret as an installation has one: the password of the role of `apiUrl` is derived from it. */
const APP_SECRET = 'secreto-de-prueba-de-la-api-'.padEnd(48, 'x');

/** How long one run of a command (Prisma CLI, docker) may take before it counts as hung. */
const COMMAND_TIMEOUT_MS = 240_000;

/**
 * `describe`, only when Jest runs `file` itself. dto-messages.spec.ts loads every source file that
 * does not end in `.spec.ts` to find the DTOs, and a db-spec ends in `.db-spec.ts`: loaded that way,
 * its suites would land inside that spec's and run under plain `npm test`, which has no database.
 * Each db-spec passes its own `__filename`.
 */
export function describeDatabase(file: string, name: string, suite: () => void): void {
  const running = expect.getState().testPath;
  // path.relative compares the way the file system does: without case on Windows.
  if (running && relative(running, file) === '') describe(name, suite);
}

/** The database a URL of PostgreSQL names: its path, without the slash. */
const databaseName = (url: URL): string => decodeURIComponent(url.pathname.slice(1));

/**
 * The server the db-specs use: DIRECT_DATABASE_URL when it is set (the owner's connection, the one
 * that may create databases once the API connects with a role of its own), else DATABASE_URL.
 * Refuses to give one unless every one of those URLs that is set names a database ending in _test.
 *
 * Either may come from api/.env without the command line naming it: when api/.env existed as
 * `prisma generate` ran (`npm install` runs it), the client of Prisma loads it into process.env as it
 * is imported, every variable the process does not have. So CONTRIBUTING.md gives both.
 */
export function testServerUrl(env: NodeJS.ProcessEnv = process.env): URL {
  if (!env.DATABASE_URL) {
    throw new Error(
      'Falta definir DATABASE_URL. npm run test:db necesita un PostgreSQL 17 y una base cuyo nombre termine en _test, por ejemplo ' +
        'DIRECT_DATABASE_URL=postgresql://support:support@127.0.0.1:55430/support_test y la misma en DATABASE_URL (ver CONTRIBUTING.md, "API").',
    );
  }
  for (const variable of ['DATABASE_URL', 'DIRECT_DATABASE_URL']) {
    const value = env[variable];
    if (!value) continue;
    const name = databaseName(new URL(value));
    if (!name.endsWith(TEST_SUFFIX)) {
      throw new Error(
        `${variable} apunta a la base "${name}". Las pruebas de npm run test:db crean y borran bases en ese servidor, ` +
          `así que solo corren si el nombre de la base termina en ${TEST_SUFFIX}. Si no la definiste tú, viene de api/.env, que el cliente de ` +
          'Prisma carga al importarse: define DIRECT_DATABASE_URL y DATABASE_URL, las dos, con la URL de prueba.',
      );
    }
  }
  return new URL(env.DIRECT_DATABASE_URL || env.DATABASE_URL);
}

/** Runs `work` with a client of `url`, and closes it after: a connection left open would keep the database from being dropped. */
export async function withClient<T>(url: string, work: (db: PrismaClient) => Promise<T>): Promise<T> {
  const db = new PrismaClient({ datasourceUrl: url });
  try {
    return await work(db);
  } finally {
    await db.$disconnect();
  }
}

/** What Prisma says of a rejected statement: its code and what it names, or the message of an error it does not know. */
export async function failureOf(work: Promise<unknown>): Promise<Record<string, unknown>> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (error === undefined) return { failed: false };
  if (error instanceof Prisma.PrismaClientKnownRequestError) return { code: error.code, meta: error.meta ?? {} };
  if (error instanceof Error) return { message: error.message };
  return { thrown: error };
}

/**
 * The write fails on a trigger that raises `message` as a check_violation. A query of a model reports
 * it as an error Prisma does not know, with the SQLSTATE and the message of PostgreSQL only in its text.
 */
export async function expectTriggerRefusal(work: Promise<unknown>, message: string): Promise<void> {
  const failure = await failureOf(work);
  const text = typeof failure.message === 'string' ? failure.message.replace(/\\/g, '') : JSON.stringify(failure);
  expect(text).toContain(`code: "23514", message: "${message}"`);
}

/** A database a db-spec created for itself, on the server of `testServerUrl`. */
export interface TestDatabase {
  name: string;
  /** The URL of the server with this database, query string included (Prisma's `?schema=`). Of the owner of its tables, a superuser: no policy holds it. */
  url: string;
  /**
   * The URL the API connects with, once the migrations are applied: of the role its start makes
   * (`ensureDbRoles`), `testName(label + 'app')`, which the policies of row-level security hold. What a
   * db-spec does as the API goes through it; the data it prepares, and what it looks at afterwards, through
   * `url`.
   */
  apiUrl(): Promise<string>;
  /** Drops it, with whatever connection is still open to it, and the role of `apiUrl`. */
  drop(): Promise<void>;
}

/**
 * `<name of the database of DATABASE_URL without _test>_<label>_test`: support_empty_test for the
 * label "empty" and support_test. The name of what a db-spec makes on the server, databases and roles
 * alike, so it ends in _test too, and is the same on every run: what an interrupted run left is found.
 * Two db-specs need different labels.
 */
export function testName(label: string): string {
  if (!/^[a-z0-9]+$/.test(label)) throw new Error(`La etiqueta "${label}" solo admite minúsculas y dígitos.`);
  const name = `${databaseName(testServerUrl()).slice(0, -TEST_SUFFIX.length)}_${label}${TEST_SUFFIX}`;
  // The name goes into the SQL as an identifier, which a statement cannot take as a parameter. It
  // comes from the URL and the label, and only these characters get through, so the quotes around it
  // cannot be closed from inside.
  if (!/^[A-Za-z0-9_-]+$/.test(name) || Buffer.byteLength(name) > MAX_NAME_BYTES) {
    throw new Error(`"${name}" no sirve como nombre de prueba: solo letras, dígitos, _ y -, ${MAX_NAME_BYTES} como máximo.`);
  }
  return name;
}

/**
 * Runs the DO block of `block` on the database of `url`, with `settings` set for its transaction:
 * the block reads each with `current_setting('test.<key>')` and builds its statements with format(%I,
 * %L). That is how a db-spec names a role, a database or a password in a statement that takes no
 * parameters (CREATE ROLE, GRANT, ALTER DATABASE…), without joining a value into the SQL
 * (docs/multi-tenant.md, 10.6). One batch, so the settings and the block share their connection.
 */
export async function withSettings(url: string, settings: Record<string, string>, block: (db: PrismaClient) => Prisma.PrismaPromise<number>): Promise<void> {
  await withClient(url, async (db) => {
    await db.$transaction([...Object.entries(settings).map(([key, value]) => db.$executeRaw`SELECT set_config(${`test.${key}`}, ${value}, true)`), block(db)]);
  });
}

/**
 * Drops the roles `names` of the server of `testServerUrl`, if they exist. Roles belong to the whole
 * server: a db-spec drops the ones it made, its databases first (a role with grants in a database
 * cannot be dropped while it exists).
 */
export async function dropTestRoles(names: string[]): Promise<void> {
  for (const name of names) {
    if (!name.endsWith(TEST_SUFFIX)) throw new Error(`"${name}" no es un rol de prueba: su nombre no termina en ${TEST_SUFFIX}.`);
    await withSettings(
      testServerUrl().href,
      { role: name },
      (db) => db.$executeRaw`DO $$ BEGIN EXECUTE format('DROP ROLE IF EXISTS %I', current_setting('test.role')); END $$`,
    );
  }
}

/**
 * Creates the empty database `testName(label)`, dropping first the one an interrupted run may have
 * left.
 */
export async function createTestDatabase(label: string): Promise<TestDatabase> {
  const server = testServerUrl();
  const name = testName(label);
  // eslint-disable-next-line no-restricted-properties -- an identifier, checked by testName (see eslint.config.mjs)
  const identifier = Prisma.raw(`"${name}"`);
  const drop = async (): Promise<void> => {
    await withClient(server.href, (db) => db.$executeRaw`DROP DATABASE IF EXISTS ${identifier} WITH (FORCE)`);
  };

  await drop();
  await withClient(server.href, (db) => db.$executeRaw`CREATE DATABASE ${identifier}`);
  const url = new URL(server.href);
  url.pathname = `/${encodeURIComponent(name)}`;
  const roles: string[] = [];
  return {
    name,
    url: url.href,
    apiUrl: () => {
      const role = testName(`${label}app`);
      roles.push(role);
      return ensureDbRoles({ DIRECT_DATABASE_URL: url.href, APP_DB_USER: role, APP_SECRET }, () => undefined);
    },
    // The database first: a role with grants in one cannot be dropped while it exists.
    drop: async () => {
      await drop();
      await dropTestRoles(roles);
    },
  };
}

/** The context of a connection, as TenantPrisma gives each query its own (docs/multi-tenant.md 3.2). */
export interface ConnectionContext {
  spaceId?: number;
  userId?: number;
  allSpaces?: true;
  console?: true;
}

/**
 * `url` with the settings of `context` on every connection made with it, for a client of its own that
 * writes without TenantPrisma: what the database lets through by itself is seen, with no filter before it.
 */
export function urlWithContext(url: string, { spaceId, userId, allSpaces, console }: ConnectionContext): string {
  const settings = { space_id: spaceId, user_id: userId, all_spaces: allSpaces && 'on', console: console && 'on' };
  const given = Object.entries(settings).filter(([, value]) => value !== undefined);
  const other = new URL(url);
  other.searchParams.set('options', given.map(([name, value]) => `-c app.${name}=${value}`).join(' '));
  // Prisma takes the + a URL writes for a space as a +.
  other.search = other.search.replace(/\+/g, '%20');
  return other.href;
}

// The rows of a space, for the db-specs that go over every table.

/** The 17 tables of a space (docs/multi-tenant.md 2): the 15 of a team's data, its roles and its memberships. */
export const SPACE_TABLES = [
  'AiProviderConfig',
  'Assignee',
  'Attachment',
  'Company',
  'Membership',
  'Notice',
  'Setting',
  'SlaPolicy',
  'SpaceRole',
  'SupportType',
  'SystemModule',
  'Ticket',
  'TicketAssignee',
  'TicketHistory',
  'TicketNote',
  'TicketSupportType',
  'UserPreference',
] as const;

export type SpaceTable = (typeof SPACE_TABLES)[number];

/** Rows of one space that the ones of `NEW_ROWS` point at. */
export interface BaseRows {
  user: number;
  role: number;
  company: number;
  assignee: number;
  supportType: number;
  ticket: number;
}

/** A new case of the company of `rows`, with the number `number`, without its space. */
export const newCase = (rows: Pick<BaseRows, 'company'>, number: number) => ({
  number,
  date: new Date('2026-12-01T00:00:00Z'),
  companyId: rows.company,
  description: 'Caso de prueba del espacio de la transacción',
  searchText: 'caso de prueba del espacio de la transaccion',
});

/** One new row of a table of a space, written without `spaceId`: it takes the one of its transaction (`setSpace`). */
type NewRow = (db: PrismaClient, rows: BaseRows) => Prisma.PrismaPromise<{ spaceId: number }>;

const spaceOnly = { select: { spaceId: true } } as const;

/** A row of each table of a space, without its space. Each goes in once in a space: a second one would repeat a key unique in it. */
export const NEW_ROWS: Record<SpaceTable, NewRow> = {
  AiProviderConfig: (db) => db.aiProviderConfig.create({ data: { provider: 'falso-guc', model: 'modelo-falso' }, ...spaceOnly }),
  Assignee: (db) => db.assignee.create({ data: { name: 'Responsable Guc', nameKey: 'responsable guc' }, ...spaceOnly }),
  Attachment: (db, rows) =>
    db.attachment.create({
      data: { ticketId: rows.ticket, filename: 'nota.txt', storedName: `${randomUUID()}.txt`, mime: 'text/plain', size: 1 },
      ...spaceOnly,
    }),
  Company: (db) => db.company.create({ data: { name: 'Empresa Guc', sortKey: 'empresa guc' }, ...spaceOnly }),
  Membership: (db, rows) => db.membership.create({ data: { userId: rows.user, roleId: rows.role }, ...spaceOnly }),
  Notice: (db, rows) => db.notice.create({ data: { userId: rows.user, ticketId: rows.ticket }, ...spaceOnly }),
  Setting: (db) => db.setting.create({ data: { key: 'guc', value: 'valor' }, ...spaceOnly }),
  SlaPolicy: (db) => db.slaPolicy.create({ data: { priority: 'LOW', hours: 72 }, ...spaceOnly }),
  SpaceRole: (db) => db.spaceRole.create({ data: { name: 'Rol Guc', nameKey: 'rol guc' }, ...spaceOnly }),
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
export const setSpace = (db: PrismaClient, space: string): Prisma.PrismaPromise<number> => db.$executeRaw`SELECT set_config('app.space_id', ${space}, true)`;

/** Writes the base rows of the space `spaceId`, with their space, and answers their ids. `db` is the owner of the tables. */
export async function baseRows(db: PrismaClient, spaceId: number): Promise<BaseRows> {
  const user = await db.user.create({ data: { username: `usuario-base-${spaceId}`, name: 'Usuario Base' } });
  const company = await db.company.create({ data: { spaceId, name: 'Empresa Base', sortKey: 'empresa base' } });
  const assignee = await db.assignee.create({ data: { spaceId, name: 'Responsable Base', nameKey: 'responsable base' } });
  const supportType = await db.supportType.create({ data: { spaceId, name: 'Falla Base', nameKey: 'falla base', color: '#aa0000' } });
  const role = await db.spaceRole.create({ data: { spaceId, name: 'Rol Base', nameKey: 'rol base' } });
  const ticket = await db.ticket.create({ data: { ...newCase({ company: company.id }, 1), spaceId } });
  return { user: user.id, role: role.id, company: company.id, assignee: assignee.id, supportType: supportType.id, ticket: ticket.id };
}

/** `url` with another user and password, percent-encoded whole (as db-roles.ts makes the URL of the app). */
export function urlAs(url: string, user: string, password: string): string {
  const other = new URL(url);
  other.username = encodeURIComponent(user);
  other.password = encodeURIComponent(password);
  return other.href;
}

/** What a command printed, stdout and stderr together, and how it ended (null: killed, e.g. by the timeout). */
export interface CommandRun {
  status: number | null;
  output: string;
}

const finished = (run: SpawnSyncReturns<string | Buffer>): CommandRun => ({
  status: run.status,
  output: `${run.stdout?.toString() ?? ''}${run.stderr?.toString() ?? ''}${run.error ? `\n${run.error.message}` : ''}`,
});

/**
 * The Prisma CLI of the API (`args` as after `npx prisma`), against the database of `databaseUrl`.
 * Both URLs of the schema get it: DATABASE_URL and DIRECT_DATABASE_URL (`directUrl`, which
 * `migrate` uses once the schema has it). Run with Node directly, without npx or a shell: the same on
 * Windows and on Linux. The variables the process already has win over any api/.env.
 */
export function prismaCli(args: string[], databaseUrl: string): CommandRun {
  return finished(
    spawnSync(process.execPath, [require.resolve('prisma/build/index.js'), ...args], {
      cwd: API_DIR,
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        DIRECT_DATABASE_URL: databaseUrl,
        // No look for a newer version, over the network, after each command.
        CHECKPOINT_DISABLE: '1',
        PRISMA_HIDE_UPDATE_MESSAGE: '1',
      },
      encoding: 'utf8',
      timeout: COMMAND_TIMEOUT_MS,
    }),
  );
}

/** Names that reach the server from the machine that runs the tests, but not from inside a container. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Runs a tool of PostgreSQL (`pg_restore`, `pg_dump`) on `database`, inside the image `image`, with Docker,
 * not from the machine: each refuses what is newer than itself, and neither the GitHub runners
 * (PostgreSQL 16) nor a Windows machine are sure to have a 17. What it reads goes in by stdin and what
 * it writes comes out by stdout, so no folder of the machine is mounted (paths of Windows, of a
 * remote Docker). The server has to be reached from the container: on Linux the container shares the
 * network of the machine (`--network host`), so `localhost:5433` of the CI is the same there; Docker
 * Desktop (Windows, macOS) has no such network by default, and reaches the machine as
 * host.docker.internal instead.
 */
function pgTool(tool: string[], database: TestDatabase, image: string, input?: Buffer): SpawnSyncReturns<Buffer> {
  const url = new URL(database.url);
  const shareHostNetwork = process.platform === 'linux';
  const host = !shareHostNetwork && LOOPBACK.has(url.hostname) ? 'host.docker.internal' : url.hostname.replace(/^\[(.*)\]$/, '$1');
  const network = shareHostNetwork ? ['--network', 'host'] : [];
  const connection = ['--no-password', '--host', host, '--port', url.port || '5432', '--username', decodeURIComponent(url.username), '--dbname', database.name];
  // PGPASSWORD without a value: Docker takes it from the environment given below, so it is not on the command line.
  return spawnSync('docker', ['run', '--rm', '--interactive', ...network, '--env', 'PGPASSWORD', image, ...tool, ...connection], {
    input,
    env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) },
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** A dump of `database` in custom format, as the container `backup` makes it (backup/backup.sh), for `pgRestore`. */
export function pgDump(database: TestDatabase, image: string): Buffer {
  const run = pgTool(['pg_dump', '--format=custom', '--no-owner', '--no-privileges'], database, image);
  if (run.status !== 0) throw new Error(`pg_dump falló (código de salida ${run.status}):\n${run.stderr?.toString()}${run.error?.message ?? ''}`);
  return run.stdout;
}

/** The `pg_restore` that the image of the API has, taken from the one of the database for the reason of `pgTool`: the dump goes in by stdin. */
class ContainerPgRestore extends PgRestore {
  protected override start(args: readonly string[], path: string): ChildProcessWithoutNullStreams {
    const child = spawn('docker', ['run', '--rm', '--interactive', 'postgres:17-alpine', 'pg_restore', ...args], { windowsHide: true });
    // It may end before it read all of it.
    child.stdin.on('error', () => undefined);
    createReadStream(path).pipe(child.stdin);
    return child;
  }
}

/** Reads a backup of v1 as the API does (`V1Source`), on a machine without `pg_restore`. */
export const containerPgRestore = (): PgRestore => new ContainerPgRestore();

/**
 * Restores a dump of pg_dump in custom format (the file, or what `pgDump` answered) into `database`, with `pg_restore --no-owner
 * --no-privileges --exit-on-error`, as the README restores a backup. Without the grants of the dump:
 * a backup made with them names the role of the app, and restored on a server without that role it
 * fails; the start of the API gives the grants again (db-roles.ts). `image` is the one that made the
 * dump: for the fixture, the one fixture.json says.
 */
export function pgRestore(dump: string | Buffer, database: TestDatabase, image: string): CommandRun {
  const input = typeof dump === 'string' ? readFileSync(dump) : dump;
  return finished(pgTool(['pg_restore', '--no-owner', '--no-privileges', '--exit-on-error'], database, image, input));
}
