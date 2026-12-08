import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';

// What the specs that run against a real PostgreSQL share: the `*.db-spec.ts` files, which only
// `npm run test:db` runs. Plain `npm test` needs no database and never runs them (its testRegex
// wants `.spec.ts`, and they end in `-spec.ts`). Each db-spec works in databases of its own, which it
// creates on the server of DATABASE_URL and drops when it ends; the database of DATABASE_URL itself
// is only where it connects to create and drop them. Only tests load this file: the build leaves
// it out (tsconfig.build.json).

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
 */
export function testServerUrl(env: NodeJS.ProcessEnv = process.env): URL {
  if (!env.DATABASE_URL) {
    throw new Error(
      'Falta definir DATABASE_URL. npm run test:db necesita un PostgreSQL 17 y una base cuyo nombre termine en _test, ' +
        'por ejemplo DATABASE_URL=postgresql://support:support@localhost:55430/support_test (ver CONTRIBUTING.md, "API").',
    );
  }
  for (const variable of ['DATABASE_URL', 'DIRECT_DATABASE_URL']) {
    const value = env[variable];
    if (!value) continue;
    const name = databaseName(new URL(value));
    if (!name.endsWith(TEST_SUFFIX)) {
      throw new Error(
        `${variable} apunta a la base "${name}". Las pruebas de npm run test:db crean y borran bases en ese servidor, ` +
          `así que solo corren si el nombre de la base termina en ${TEST_SUFFIX}.`,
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

/** A database a db-spec created for itself, on the server of `testServerUrl`. */
export interface TestDatabase {
  name: string;
  /** The URL of the server with this database, query string included (Prisma's `?schema=`). */
  url: string;
  /** Drops it, with whatever connection is still open to it. */
  drop(): Promise<void>;
}

/**
 * Creates the empty database `<name of DATABASE_URL without _test>_<label>_test` (support_empty_test
 * for the label "empty" and support_test), dropping first the one an interrupted run may have left.
 * The name is the same on every run, so that leftover is found; two db-specs need different labels.
 */
export async function createTestDatabase(label: string): Promise<TestDatabase> {
  const server = testServerUrl();
  if (!/^[a-z0-9]+$/.test(label)) throw new Error(`La etiqueta "${label}" solo admite minúsculas y dígitos.`);
  const name = `${databaseName(server).slice(0, -TEST_SUFFIX.length)}_${label}${TEST_SUFFIX}`;
  // The name goes into the SQL as an identifier, which a statement cannot take as a parameter. It
  // comes from the URL and the label, and only these characters get through, so the quotes around it
  // cannot be closed from inside.
  if (!/^[A-Za-z0-9_-]+$/.test(name) || Buffer.byteLength(name) > MAX_NAME_BYTES) {
    throw new Error(`"${name}" no sirve como nombre de una base de prueba: solo letras, dígitos, _ y -, ${MAX_NAME_BYTES} como máximo.`);
  }
  // eslint-disable-next-line no-restricted-properties -- an identifier, checked just above (see eslint.config.mjs)
  const identifier = Prisma.raw(`"${name}"`);
  const drop = async (): Promise<void> => {
    await withClient(server.href, (db) => db.$executeRaw`DROP DATABASE IF EXISTS ${identifier} WITH (FORCE)`);
  };

  await drop();
  await withClient(server.href, (db) => db.$executeRaw`CREATE DATABASE ${identifier}`);
  const url = new URL(server.href);
  url.pathname = `/${encodeURIComponent(name)}`;
  return { name, url: url.href, drop };
}

/** What a command printed, stdout and stderr together, and how it ended (null: killed, e.g. by the timeout). */
export interface CommandRun {
  status: number | null;
  output: string;
}

const finished = (run: SpawnSyncReturns<string>): CommandRun => ({
  status: run.status,
  output: `${run.stdout ?? ''}${run.stderr ?? ''}${run.error ? `\n${run.error.message}` : ''}`,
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
 * Restores a dump of pg_dump in custom format into `database`, with `pg_restore --no-owner
 * --exit-on-error`, as the README restores a backup.
 *
 * pg_restore runs inside the image `image` (the one fixture.json says made the dump), with Docker,
 * not from the machine: pg_restore refuses a dump of a newer pg_dump than itself, and neither the
 * GitHub runners (PostgreSQL 16) nor a Windows machine are sure to have a 17. The dump goes in by
 * stdin, so no folder of the machine is mounted (paths of Windows, of a remote Docker). The server
 * has to be reached from the container: on Linux the container shares the network of the machine
 * (`--network host`), so `localhost:5433` of the CI is the same there; Docker Desktop (Windows,
 * macOS) has no such network by default, and reaches the machine as host.docker.internal instead.
 */
export function pgRestore(dumpFile: string, database: TestDatabase, image: string): CommandRun {
  const url = new URL(database.url);
  const shareHostNetwork = process.platform === 'linux';
  const host = !shareHostNetwork && LOOPBACK.has(url.hostname) ? 'host.docker.internal' : url.hostname.replace(/^\[(.*)\]$/, '$1');
  const args = [
    'run',
    '--rm',
    '--interactive',
    ...(shareHostNetwork ? ['--network', 'host'] : []),
    // Without a value: Docker takes it from the environment given below, so it is not on the command line.
    '--env',
    'PGPASSWORD',
    image,
    'pg_restore',
    '--no-owner',
    '--exit-on-error',
    '--no-password',
    '--host',
    host,
    '--port',
    url.port || '5432',
    '--username',
    decodeURIComponent(url.username),
    '--dbname',
    database.name,
  ];
  return finished(
    spawnSync('docker', args, {
      input: readFileSync(dumpFile),
      env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) },
      encoding: 'utf8',
      timeout: COMMAND_TIMEOUT_MS,
    }),
  );
}
