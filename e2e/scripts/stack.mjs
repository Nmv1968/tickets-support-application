// The throwaway stacks the end-to-end tests run against: db, api and web of this repository, built
// by Docker Compose under a project of their own (E2E_PROJECT, by default support-e2e), with their
// own volumes and their own port (E2E_PORT, by default 4321).
//
//   node scripts/stack.mjs up [--mcp]     builds and starts it, and waits until the API and its database answer.
//                                         --mcp: with the assistant user of the MCP server (MCP_PASSWORD), as an
//                                         installation that uses it
//   node scripts/stack.mjs down           removes it: containers, volumes, network and the images it built
//   node scripts/stack.mjs logs           shows what its services wrote
//   node scripts/stack.mjs upgrade --dump <file> --uploads <dir> [--app-secret-file <file>] [--admin-username <name>] [--variant <name>]
//                                         a new stack that starts from a backup of an older version (a dump and
//                                         the folder of the attachments, as backup/backup.sh leaves them) and is
//                                         updated by the API of this checkout, as an installation is updated.
//                                         --admin-username: the ADMIN_USERNAME of the installation a copy comes from
//   node scripts/stack.mjs psql [args]    psql in its database; `-f <file>` reads a file of this machine
//   node scripts/stack.mjs backup-check   runs the backup service of the stack once, over copies left as v1 left them,
//                                         checks what it left, and that as it starts it waits for the API; then
//                                         the same folder with a key of age, and what that backup restores
//   node scripts/stack.mjs entrypoint-check
//                                         starts containers of its api image with other variables (a command of
//                                         its own, the migrations of the README with either URL, no URL, a pool
//                                         Prisma cannot read, only the owner's URL, a role of its own, APP_DB_USER
//                                         and APP_DB_PASSWORD) and checks each start
//
// `up`, `upgrade` and `entrypoint-check` also check the role the API of the stack connects as: its
// process has the URL of that role and nothing of the owner of the tables, and every connection to
// the database but the healthcheck of the db service is of that role, which is neither SUPERUSER nor
// BYPASSRLS (checkApiRole).
//
// Each project has files of its own in e2e/, all of them git-ignored: .stack.<project>.env (its
// secrets and its port, written by `up` and `upgrade`), .auth-<project>/ (the session the tests start
// with, written by the setup project of playwright.config.ts) and .upgrade-<project>.json (what the
// database held before the upgrade, written by `upgrade`) and .importar-<project>/ (the import folder of
// its API, where the tests put what a person would put in importar/). `down` removes them with the stack.
// .backup-check-<project>/ holds the backup `backup-check` makes, and .backup-check-<project>-clear/ what
// it decrypts of it; both are gone when that command ends.
//
// `down` and `up` act only on a project this script made. Without its .stack.<project>.env, `down`
// removes it only if every container and volume of it carries the label of docker-compose.e2e.yml,
// and `up` makes a new stack only where Docker has no container or volume under that name. Anything
// else under that name (another application, an installation) is refused.
//
// In Node and not in a shell script: it runs the same in PowerShell, Git Bash and Linux.
import { spawnSync } from 'node:child_process';
import { createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const e2eDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = resolve(e2eDir, '..');

const DEFAULT_PROJECT = 'support-e2e';
const DEFAULT_PORT = 4321;
/** The real installation. Nothing here may ever touch it. */
const REAL_PROJECT = 'support-tickets';
const REAL_PORT = 4300;
/**
 * What `up` starts. The api brings one more along, `webhook`, which only docker-compose.e2e.yml has: the
 * server the alerts are sent to. Never `backup`: that file points its folder at
 * e2e/.backup-check-<project>, and only `backup-check` runs it, once.
 */
const SERVICES = ['db', 'api', 'web'];
/** The services of docker-compose.yml that Compose builds: their images are named `<project>-<service>`. */
const BUILT_SERVICES = ['api', 'web', 'backup'];
/** The label docker-compose.e2e.yml puts, with the value "true", on every container and named volume of a stack. */
const E2E_LABEL = 'soporte.e2e';
const READY_TIMEOUT_MS = Number(process.env.E2E_STACK_TIMEOUT_MS) || 180_000;
/** User and database of the db service in docker-compose.yml. */
const DB_USER = 'support';
const DB_NAME = 'support';
/** What an upgrade must keep, read before and after it (see the file). */
const INVARIANTS_SQL = join(e2eDir, 'scripts', 'upgrade-invariants.sql');

const project = process.env.E2E_PROJECT?.trim() || DEFAULT_PROJECT;
/** Secrets and port of the stack. Written by `up` and `upgrade`, removed by `down`. */
const envFile = join(e2eDir, `.stack.${project}.env`);
/** The session of the admin the tests start with, saved by the setup project of playwright.config.ts. */
const authDir = join(e2eDir, `.auth-${project}`);
/** What the database of an upgraded stack held before the API of this checkout started on it. */
const snapshotFile = join(e2eDir, `.upgrade-${project}.json`);
/**
 * Where the backup service of the stack writes (E2E_BACKUP_CHECK_DIR of docker-compose.e2e.yml):
 * one folder per project, so two runs of `backup-check` at once do not empty or mix each other's.
 */
const BACKUP_CHECK_DIR = join(e2eDir, `.backup-check-${project}`);
/** Where `backup.sh decrypt` leaves the encrypted backup of `backup-check` in clear. */
const CLEAR_CHECK_DIR = `${BACKUP_CHECK_DIR}-clear`;
/** The import folder of the stack (E2E_IMPORT_DIR of docker-compose.e2e.yml), in place of IMPORT_DIR: the one of an installation holds real backups. */
const importDir = join(e2eDir, `.importar-${project}`);

class StackError extends Error {}

/** Ends the command with this message, once the steps that clean up after it (`finally`) have run. */
function fail(message) {
  throw new StackError(message);
}

/** On stderr: the output of `psql` is what that command prints, and nothing else. */
function log(message) {
  console.error(`[stack] ${message}`);
}

/**
 * A value as the env file must hold it for Docker Compose to read it back unchanged. Compose expands
 * `$` in a value without quotes or between double quotes; between single quotes it keeps the value as
 * written, with `\'` for a quote. A value that needs neither goes as it is: the ones of the stack
 * (hexadecimal, names, numbers) read the same here, in e2e/support/env.ts and to whoever opens the
 * file. A `\` before a quote or at the end would escape the closing quote: such a value goes without
 * quotes, where a `\` is itself and `$$` is a `$`, unless it starts with a quote or has blank space
 * at an end or before a `#` (Compose would read it as quoted, trim it or cut it as a comment).
 */
function envFileValue(key, value) {
  if (/[\r\n]/.test(value)) fail(`El valor de ${key} tiene un salto de línea: no cabe en un archivo .env.`);
  if (/^(?:[^\s$'"\\#]+(?: [^\s$'"\\#]+)*)?$/.test(value)) return value;
  if (!/\\(?:'|$)/.test(value)) return `'${value.replaceAll("'", "\\'")}'`;
  if (!/^['"]|^\s|\s$|\s#/.test(value)) return value.replaceAll('$', () => '$$');
  fail(`El valor de ${key} no se puede escribir en un archivo .env sin que Docker Compose lo lea distinto.`);
}

/** A value of the env file as envFileValue got it. */
function envFileRead(written) {
  const quoted = /^'(.*)'$/.exec(written);
  return quoted ? quoted[1].replaceAll("\\'", "'") : written.replaceAll('$$', () => '$');
}

function readEnvFile() {
  if (!existsSync(envFile)) return null;
  const values = {};
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values[match[1]] = envFileRead(match[2]);
  }
  return values;
}

function writeEnvFile(values) {
  const lines = [
    '# Written by e2e/scripts/stack.mjs for the throwaway stack of the end-to-end tests.',
    `# Docker Compose project: ${project}. Removed by "npm run stack:down". Not the .env of an installation.`,
    ...Object.entries(values).map(([key, value]) => `${key}=${envFileValue(key, value)}`),
    '',
  ];
  writeFileSync(envFile, lines.join('\n'), { mode: 0o600 });
}

/**
 * The files of the default project from before they carried its name (.stack.env and .auth/): the
 * env file takes the new name, so a stack made then is still the one `up` and `down` find, with the
 * password its database volume was created with. The session is made again by the next run.
 */
function adoptLegacyFiles() {
  if (project !== DEFAULT_PROJECT) return;
  const legacyEnv = join(e2eDir, '.stack.env');
  if (existsSync(legacyEnv) && !existsSync(envFile)) {
    renameSync(legacyEnv, envFile);
    log(`${basename(legacyEnv)} pasa a llamarse ${basename(envFile)}.`);
  }
  rmSync(join(e2eDir, '.auth'), { recursive: true, force: true });
}

const secret = (bytes) => randomBytes(bytes).toString('hex');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** The sha256 of a file read in pieces: the dump of a real installation can be large. */
function sha256File(path) {
  return new Promise((done, failed) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', failed)
      .on('end', () => done(hash.digest('hex')));
  });
}

/**
 * Every request of the tests reaches the API from one address, in parallel and as one of a few
 * users, failed logins among them: the limits of an installation (failed logins per address,
 * requests per user or address) would refuse some.
 */
const LIMITS = { LOGIN_RATE_LIMIT: '1000', API_RATE_LIMIT: '100000' };

/** The assistant user of the MCP server, made by the API at start-up when MCP_PASSWORD has a value. */
function assistantEnv() {
  return { MCP_USERNAME: 'claude', MCP_NAME: 'Asistente E2E', MCP_PASSWORD: secret(16) };
}

function newEnv(port, withAssistant) {
  return {
    // Hexadecimal: the database password goes inside a connection URL.
    POSTGRES_PASSWORD: secret(24),
    JWT_SECRET: secret(32),
    APP_SECRET: secret(32),
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: secret(16),
    ADMIN_NAME: 'Administrador E2E',
    // No assistant user unless asked for: most tests do not go through the MCP server.
    ...(withAssistant ? assistantEnv() : { MCP_PASSWORD: '' }),
    ...LIMITS,
    WEB_PORT: String(port),
    TZ: 'America/Guayaquil',
  };
}

function requestedPort() {
  return process.env.E2E_PORT ? Number(process.env.E2E_PORT) : undefined;
}

function checkProject() {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) fail(`Nombre de proyecto no válido: "${project}".`);
  if (project === REAL_PROJECT) fail(`"${REAL_PROJECT}" es el proyecto de la instalación real. Las pruebas usan otro (por defecto "${DEFAULT_PROJECT}").`);
}

function checkTarget(port) {
  checkProject();
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`Puerto no válido: "${port}".`);
  if (port === REAL_PORT) fail(`El puerto ${REAL_PORT} es el de la instalación real. Las pruebas usan otro (por defecto ${DEFAULT_PORT}).`);
}

/** The env file of a stack that exists, checked as `up` checks a new one. */
function existingStack() {
  checkProject();
  const values = readEnvFile();
  if (!values) fail(`La pila de pruebas "${project}" no está levantada (no existe ${basename(envFile)}).`);
  checkTarget(Number(values.WEB_PORT));
  return values;
}

/**
 * The variables of the shell would win over the env file in Compose: the ones the file sets,
 * and the ones that choose another project or other files, are left out of what Compose sees.
 */
function composeEnv(fileValues) {
  const env = { ...process.env };
  for (const key of [...Object.keys(fileValues), 'COMPOSE_PROJECT_NAME', 'COMPOSE_FILE', 'COMPOSE_PROFILES', 'BACKUP_DIR', 'BACKUP_KEEP_DAYS', 'BACKUP_AGE_RECIPIENT', 'IMPORT_DIR']) delete env[key];
  // The folders of this project, from the root of the repository as in docker-compose.e2e.yml.
  env.E2E_BACKUP_CHECK_DIR = `./e2e/${basename(BACKUP_CHECK_DIR)}`;
  env.E2E_IMPORT_DIR = `./e2e/${basename(importDir)}`;
  return env;
}

/**
 * Docker Compose on the files of this checkout, always with `-p`: the docker-compose.yml of the
 * repository names the project of the real installation, and only `-p` takes its place. What it
 * prints goes to the terminal unless `capture` asks for it; `input` goes to its standard input.
 * `env` adds variables to its environment: the values an `-e NAME` without a value takes, so a secret
 * of a `run` is not on a command line.
 */
function compose(args, fileValues, { capture = false, input, binary = false, env = {} } = {}) {
  const fullArgs = ['compose', '-p', project, '--env-file', envFile, '-f', join(repoDir, 'docker-compose.yml'), '-f', join(e2eDir, 'docker-compose.e2e.yml'), ...args];
  const result = spawnSync('docker', fullArgs, {
    cwd: repoDir,
    env: { ...composeEnv(fileValues), ...env },
    input,
    stdio: [input !== undefined ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
    encoding: binary ? 'buffer' : 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) fail(`No se pudo ejecutar docker: ${result.error.message}`);
  return result;
}

/** Docker Compose that must work: a failure ends the script with what the command said. */
function composeOk(args, fileValues, options = {}) {
  const result = compose(args, fileValues, { capture: true, ...options });
  if (result.status !== 0) fail(`docker compose ${args.slice(0, 3).join(' ')}… falló:\n${String(result.stderr).trim()}`);
  return result;
}

/** Docker that must work: an empty answer of a command that failed would read as "nothing there". */
function docker(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  if (result.error) fail(`No se pudo ejecutar docker: ${result.error.message}`);
  if (result.status !== 0) fail(`docker ${args.slice(0, 2).join(' ')}… falló:\n${result.stderr.trim()}`);
  return result.stdout.trim();
}

/**
 * Runs SQL in the database of the stack, from stdin; answers what psql printed (unaligned, without
 * headers or command tags). `variables` are psql variables: the SQL reads one as `:'name'`, which psql
 * writes as a quoted literal, so no value is ever joined into the SQL here.
 */
function psqlQuery(values, sql, { singleTransaction = false, variables = {}, database = DB_NAME } = {}) {
  const settings = Object.entries(variables).flatMap(([name, value]) => ['-v', `${name}=${value}`]);
  const args = ['exec', '-T', 'db', 'psql', '-U', DB_USER, '-d', database, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', ...settings, ...(singleTransaction ? ['-1'] : []), '-f', '-'];
  const result = compose(args, values, { capture: true, input: sql });
  if (result.status !== 0) fail(`psql falló:\n${result.stderr.trim()}`);
  return result.stdout.trim();
}

/** What `GET /api/health` answers while the API is up and reaches its database. */
const HEALTHY = JSON.stringify({ status: 'ok', database: 'ok' });

async function waitForApi(port) {
  // The health check of the API, through nginx: it answers once the web, the API and its database
  // are up. Compose has already waited for the healthcheck of the api service before starting the
  // web; this also goes through nginx, as the tests will.
  const url = `http://localhost:${port}/api/health`;
  const started = Date.now();
  let last = '';
  while (Date.now() - started < READY_TIMEOUT_MS) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (response.ok && (await response.text()) === HEALTHY) {
        log(`Listo en http://localhost:${port} (${Math.round((Date.now() - started) / 1000)} s esperando al API).`);
        return true;
      }
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((done) => setTimeout(done, 1000));
  }
  console.error(`[stack] El API no respondió en ${READY_TIMEOUT_MS / 1000} s (último intento: ${last}).`);
  return false;
}

// ---------------------------------------------------------------------------------------------
// The role the API connects as: api/docker-entrypoint.sh and api/src/db-roles.ts.
// ---------------------------------------------------------------------------------------------

/** The role the start of the API prepares when neither APP_DB_USER nor DATABASE_URL names another. */
const APP_ROLE = 'support_app';

/** The environment of a process as /proc/<pid>/environ holds it, as name → value. Never printed: it holds secrets. */
function processEnv(environ) {
  return Object.fromEntries(
    environ
      .split('\0')
      .filter(Boolean)
      .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]),
  );
}

/** The user of a URL of PostgreSQL, or '' when it has none or is no URL. */
function urlUser(url) {
  try {
    return decodeURIComponent(new URL(url).username);
  } catch {
    return '';
  }
}

/**
 * What is wrong with the environment of the API process for a role `role`: the start hands it the URL
 * of that role in DATABASE_URL and DIRECT_DATABASE_URL alike, without APP_DB_PASSWORD, and, unless it
 * is the owner itself, nothing that holds the password of the owner of the tables. Says what, never a value.
 */
function apiEnvProblems(env, role, ownerPassword) {
  const problems = [];
  if (urlUser(env.DATABASE_URL) !== role) problems.push(`su DATABASE_URL no es del rol «${role}» (es de «${urlUser(env.DATABASE_URL) || '?'}»)`);
  if (env.DIRECT_DATABASE_URL !== env.DATABASE_URL) problems.push('su DIRECT_DATABASE_URL no es la URL de su rol');
  if ('APP_DB_PASSWORD' in env) problems.push('tiene APP_DB_PASSWORD');
  if (role !== DB_USER && Object.values(env).some((value) => value.includes(ownerPassword))) problems.push('tiene la contraseña del dueño de las tablas');
  return problems;
}

/**
 * The processes of the api container that ended and that nobody waited for (zombies), as "pid (name)".
 * Node, process 1 there, does not wait for the children of others: a child a command of the start left
 * behind stays as a zombie until the container stops.
 */
function zombies(values) {
  const stats = composeOk(['exec', '-T', 'api', 'sh', '-c', 'cat /proc/[0-9]*/stat 2>/dev/null; true'], values).stdout;
  // /proc/<pid>/stat is "pid (name) state …"; the name may hold spaces and parentheses, so the state
  // is the field after the last ")".
  return stats
    .split('\n')
    .filter((line) => line.slice(line.lastIndexOf(')') + 2, line.lastIndexOf(')') + 3) === 'Z')
    .map((line) => line.slice(0, line.lastIndexOf(')') + 1));
}

/** How many times checkApiRole reads the connections to the database before it fails, a second apart. */
const CONNECTION_READS = 3;

/**
 * Checks the API of the stack as it runs: its process (the process 1 of the api container, which the
 * start became with exec) has the URL of support_app and nothing of the owner of the tables, every
 * connection to the database of the stack but this check's own is of support_app, which is neither
 * SUPERUSER nor BYPASSRLS, and the start left no zombie process in the container. A request to the API
 * first, so it has a connection open. Prints no value.
 *
 * The healthcheck of the db service (pg_isready, every 5 s, through the socket, where the official
 * image trusts every connection) logs in as support for a moment: its session is left out by its
 * application_name, which pg_isready sets to its own name. Anything else as brief is read again, up to
 * CONNECTION_READS times: a connection the API keeps does not go away.
 */
async function checkApiRole(values) {
  await fetch(`http://localhost:${values.WEB_PORT}/api/health`, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
  const env = processEnv(composeOk(['exec', '-T', 'api', 'cat', '/proc/1/environ'], values).stdout);
  const problems = apiEnvProblems(env, APP_ROLE, values.POSTGRES_PASSWORD);
  const left = zombies(values);
  if (left.length) problems.push(`el arranque dejó procesos zombi en el contenedor: ${left.join(', ')}`);
  let seen;
  for (let read = 1; read <= CONNECTION_READS; read++) {
    if (read > 1) await new Promise((done) => setTimeout(done, 1000));
    seen = JSON.parse(
      psqlQuery(
        values,
        `SELECT json_build_object(
           'users', (SELECT coalesce(json_agg(DISTINCT usename::text), '[]') FROM pg_stat_activity
                     WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
                       AND application_name IS DISTINCT FROM 'pg_isready'),
           'role', (SELECT json_build_object('superuser', rolsuper, 'bypassRls', rolbypassrls) FROM pg_roles WHERE rolname = :'role'));`,
        { variables: { role: APP_ROLE } },
      ),
    );
    if (seen.users.join() === APP_ROLE) break;
  }
  if (seen.users.join() !== APP_ROLE) problems.push(`las conexiones a la base son de: ${seen.users.join(', ') || 'nadie'} (se esperaba solo «${APP_ROLE}»)`);
  if (!seen.role) problems.push(`no existe el rol «${APP_ROLE}»`);
  else if (seen.role.superuser || seen.role.bypassRls) problems.push(`«${APP_ROLE}» es SUPERUSER o tiene BYPASSRLS`);
  if (problems.length) fail(`El API de la pila no corre como debe: ${problems.join('; ')}.`);
  log(`El API corre como «${APP_ROLE}», sin SUPERUSER ni BYPASSRLS, su proceso no tiene la URL del dueño de las tablas ni APP_DB_PASSWORD, y el arranque no dejó procesos zombi.`);
}

async function up(argv) {
  const { mcp: withAssistant } = parseOptions(argv, { mcp: 'flag' });
  const requested = requestedPort();
  let values = readEnvFile();
  const port = requested ?? (values?.WEB_PORT ? Number(values.WEB_PORT) : DEFAULT_PORT);
  checkTarget(port);

  if (!values) {
    // A project Docker already has, without the env file of this script, is not taken over: it may be
    // another application, and a stack that lost the file has a database with a password nobody has.
    const existing = leftovers();
    if (existing.containers || existing.volumes) {
      fail(
        `El proyecto "${project}" ya tiene contenedores o volúmenes en Docker y no existe ${basename(envFile)}: no es una pila de pruebas ` +
          `de este script, o perdió sus secretos. Usa otro E2E_PROJECT; si es una pila de pruebas, "npm run stack:down" (con E2E_PROJECT=${project}) la borra.`,
      );
    }
    // New secrets only for a new stack: the database volume keeps the password it was created with.
    values = newEnv(port, withAssistant);
    writeEnvFile(values);
    log(`Configuración nueva con secretos aleatorios en ${envFile}.`);
  } else if (values.WEB_PORT !== String(port) || Object.keys(LIMITS).some((key) => !(key in values)) || (withAssistant && !values.MCP_PASSWORD)) {
    // A file of a stack made before the limits existed gets them; its secrets stay as they are.
    values = { ...LIMITS, ...values, ...(withAssistant && !values.MCP_PASSWORD ? assistantEnv() : {}), WEB_PORT: String(port) };
    writeEnvFile(values);
  }

  // On a stack made before its volumes carried the label E2E_LABEL, Compose asks whether to make them
  // again. Its standard input is closed (below): with no answer it keeps them, and their data.
  if (unlabelled().volumes.length) {
    log(`Los volúmenes de "${project}" son de antes de la etiqueta ${E2E_LABEL}: Docker Compose preguntará si rehacerlos; queda sin respuesta, así que se quedan como están, con sus datos.`);
  }
  makeImportDir();
  log(`Construyendo y levantando ${SERVICES.join(', ')} del proyecto "${project}" en el puerto ${port}…`);
  // Compose starts the web once the healthcheck of the api service passes, and fails if it never does.
  const result = compose(['up', '-d', '--build', ...SERVICES], values, { input: '' });
  if (result.status !== 0) {
    compose(['logs', '--tail', '80', 'api', 'web'], values);
    fail('docker compose up falló.');
  }

  if (!(await waitForApi(port))) {
    compose(['logs', '--tail', '80', 'api', 'web'], values);
    fail('La pila de pruebas no quedó lista.');
  }
  await checkApiRole(values);
}

/** Before Compose: the folder Docker makes when it is missing is of root on Linux, and the tests could not write in it. */
function makeImportDir() {
  mkdirSync(importDir, { recursive: true });
}

function leftovers() {
  const label = `label=com.docker.compose.project=${project}`;
  // The images Compose built carry the label of the project; by their exact names too. Never a
  // pattern such as `<project>-*`: it takes the images of every project whose name starts the same.
  const byName = BUILT_SERVICES.flatMap((service) => ['--filter', `reference=${project}-${service}`]);
  const images = [docker(['images', '--filter', label, '--format', '{{.Repository}}:{{.Tag}}']), docker(['images', ...byName, '--format', '{{.Repository}}:{{.Tag}}'])];
  return {
    containers: docker(['ps', '-a', '--filter', label, '--format', '{{.Names}}']),
    volumes: docker(['volume', 'ls', '--filter', label, '--format', '{{.Name}}']),
    networks: docker(['network', 'ls', '--filter', label, '--format', '{{.Name}}']),
    images: [...new Set(images.join('\n').split('\n').filter(Boolean))].join('\n'),
  };
}

/**
 * The containers and volumes of the project without the label E2E_LABEL: this script did not make
 * them, or made them before docker-compose.e2e.yml put that label.
 */
function unlabelled() {
  const label = `label=com.docker.compose.project=${project}`;
  const missing = (output) =>
    output
      .split('\n')
      .filter(Boolean)
      .map((row) => row.split('\t'))
      .filter(([, value]) => value !== 'true')
      .map(([name]) => name);
  return {
    containers: missing(docker(['ps', '-a', '--filter', label, '--format', `{{.Names}}\t{{.Label "${E2E_LABEL}"}}`])),
    volumes: missing(docker(['volume', 'ls', '--filter', label, '--format', `{{.Name}}\t{{.Label "${E2E_LABEL}"}}`])),
  };
}

function down() {
  const existing = readEnvFile();
  const port = Number(existing?.WEB_PORT ?? DEFAULT_PORT);
  checkTarget(port);
  if (!existing) {
    // Without its env file only the label of docker-compose.e2e.yml shows that this script made the
    // project: `down -v --remove-orphans` would otherwise take the containers and the volumes, data
    // included, of whatever Docker has under that name.
    const { containers, volumes } = unlabelled();
    const foreign = [...containers.map((name) => `contenedor ${name}`), ...volumes.map((name) => `volumen ${name}`)];
    if (foreign.length) {
      fail(
        `No existe ${basename(envFile)} y el proyecto "${project}" tiene contenedores o volúmenes sin la etiqueta ${E2E_LABEL}=true de las pilas de pruebas:\n` +
          `  ${foreign.join('\n  ')}\n` +
          'No se borra nada: puede ser otra aplicación o una instalación. Revisa E2E_PROJECT; si de verdad es una pila de pruebas de antes de esa etiqueta, bórrala a mano con docker.',
      );
    }
  }
  // Compose reads the file to know the services; without it (already removed), a stand-in with no secrets.
  const values = existing ?? { WEB_PORT: String(port), POSTGRES_PASSWORD: 'x', JWT_SECRET: 'x', APP_SECRET: 'x', ADMIN_PASSWORD: 'x' };
  if (!existing) writeEnvFile(values);

  log(`Eliminando el proyecto "${project}": contenedores, volúmenes, red e imágenes construidas…`);
  // With the profile of the backup service, so the image `backup-check` built goes too.
  const result = compose(['--profile', 'never', 'down', '-v', '--rmi', 'local', '--remove-orphans'], values);
  if (result.status !== 0) fail('docker compose down falló.');
  rmSync(envFile, { force: true });
  rmSync(authDir, { recursive: true, force: true });
  rmSync(snapshotFile, { force: true });
  rmSync(importDir, { recursive: true, force: true });

  const left = Object.entries(leftovers()).filter(([, names]) => names);
  if (left.length) fail(`Quedó algo del proyecto "${project}":\n${left.map(([kind, names]) => `  ${kind}: ${names.replace(/\n/g, ', ')}`).join('\n')}`);
  log(`No queda ningún contenedor, volumen, red ni imagen del proyecto "${project}".`);
}

function logs() {
  compose(['logs', '--tail', '200', ...SERVICES], existingStack());
}

// ---------------------------------------------------------------------------------------------
// upgrade: a stack that starts from a backup of an older version.
// ---------------------------------------------------------------------------------------------

/**
 * `--name value` and `--name=value` for the options of `spec` ('value'), `--name` alone for its
 * flags ('flag'). Anything else is refused: a mistyped option must not be ignored.
 */
function parseOptions(argv, spec) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    const kind = match && spec[match[1]];
    if (!kind) fail(`Opción no reconocida: "${argv[i]}". Las de este comando: ${Object.keys(spec).map((name) => `--${name}`).join(', ') || 'ninguna'}.`);
    if (kind === 'flag') {
      if (match[2] !== undefined) fail(`--${match[1]} no lleva valor.`);
      options[match[1]] = true;
      continue;
    }
    const value = match[2] ?? argv[++i];
    if (value === undefined || value === '') fail(`Falta el valor de --${match[1]}.`);
    options[match[1]] = value;
  }
  return options;
}

/**
 * The fixture.json that e2e/scripts/fixture-v1.mjs writes next to its dump, or null for any other
 * dump (a copy of a real installation): it brings the variants and the .env the backup was made with.
 */
function fixtureNextTo(dump) {
  const file = join(dirname(dump), 'fixture.json');
  if (!existsSync(file)) return null;
  const fixture = JSON.parse(readFileSync(file, 'utf8'));
  if (fixture.format !== 1) fail(`${file} tiene un formato que este script no conoce (${fixture.format}).`);
  if (fixture.dump?.file !== basename(dump)) fail(`${file} describe otro dump (${fixture.dump?.file}), no ${basename(dump)}.`);
  return { file, ...fixture };
}

/**
 * The APP_SECRET in the file: its only line, or the line `APP_SECRET=…` of a file in the format of
 * .env. It decrypts the AI keys stored by the installation: with another one they are lost.
 */
function readAppSecret(file) {
  if (!existsSync(file) || !statSync(file).isFile()) fail(`No existe el archivo del APP_SECRET: ${file}`);
  const lines = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const assigned = lines.map((line) => /^APP_SECRET=(.*)$/.exec(line)?.[1]).find((value) => value !== undefined);
  const value = assigned !== undefined ? installedValue(assigned, file) : lines.length === 1 && !lines[0].includes('=') ? lines[0].replace(/^(["'])(.*)\1$/, '$2') : '';
  if (!value || /\s/.test(value)) fail(`${file} no tiene un APP_SECRET: debe tener una sola línea con el valor, o una línea APP_SECRET=… como el .env.`);
  return value;
}

/**
 * The value of `APP_SECRET=…` as Docker Compose hands it to the API of the installation: between
 * single quotes as written (`\'` is a quote); without quotes, with `$$` as a `$`. Any other `$`, and a
 * `$` or a `\` between double quotes, Compose expands or unescapes: the API does not run with what
 * the line says, and the AI keys would be read with another secret.
 */
function installedValue(written, file) {
  const single = /^'(.*)'$/.exec(written);
  if (single) return single[1].replaceAll("\\'", "'");
  const double = /^"(.*)"$/.exec(written);
  if (double ? /[$\\]/.test(double[1]) : written.replaceAll('$$', '').includes('$')) {
    fail(
      `El APP_SECRET de ${file} tiene ${double ? 'un "$" o un "\\" entre comillas dobles' : 'un "$" sin comillas simples'}, que Docker Compose ` +
        'cambia al leer el .env: el API de la instalación no corre con lo que dice esa línea. Pasa en --app-secret-file un archivo con solo ' +
        'el valor que muestra "docker compose exec api printenv APP_SECRET" en esa instalación.',
    );
  }
  return double ? double[1] : written.replaceAll('$$', () => '$');
}

/**
 * Refuses a file or folder of a real installation (its dump, its attachments, its APP_SECRET) that
 * sits inside the repository where Git would take it: the next `git add .` would put it in a commit,
 * and the history does not forget (CONTRIBUTING.md, "Datos de prueba"). Outside the repository it
 * passes, and inside only when .gitignore excludes it. `git check-ignore` says no for a file Git
 * already tracks, and fails for a checkout without Git: both are refused, since nothing proves the
 * copy stays out of a commit.
 */
function checkKeptOutOfGit(path, what) {
  const inside = relative(repoDir, path);
  if (isAbsolute(inside) || inside.split(/[\\/]/)[0] === '..') return;
  const shown = inside.split('\\').join('/') || '.';
  const rule = 'Una copia real, sus adjuntos y su APP_SECRET van fuera del repositorio (CONTRIBUTING.md, "Datos de prueba").';
  const checked = spawnSync('git', ['check-ignore', '-q', '--', path], { cwd: repoDir, encoding: 'utf8' });
  if (checked.status === 0) return;
  if (checked.status === 1) fail(`${what} (${shown}) está dentro del repositorio y .gitignore no excluye esa ruta: podría terminar en un commit. ${rule}`);
  const reason = checked.error ? checked.error.message : String(checked.stderr).trim();
  fail(`${what} (${shown}) está dentro del repositorio y git no pudo comprobar que .gitignore excluya esa ruta: ${reason}\n${rule}`);
}

/** What the .env of the upgraded stack repeats of the one the backup was made with. */
const FIXTURE_ENV_KEYS = ['ADMIN_USERNAME', 'ADMIN_PASSWORD', 'ADMIN_NAME', 'MCP_USERNAME', 'MCP_NAME', 'MCP_PASSWORD', 'TZ'];

/**
 * The .env of an upgraded stack. Database password and JWT secret are new, as on any stack; the
 * APP_SECRET is the one of the backup. With a fixture, the users of the .env too, so the start-up
 * finds them as it found them on the v1. Without one (a real copy), the assistant is left alone (no
 * MCP_PASSWORD), and the start-up looks for the superadmin under `adminUsername`, or "admin" when it
 * is null: an active administrator of the copy with that name becomes it, and a copy without that user
 * gets a new one, with ADMIN_PASSWORD (docs/multi-tenant.md 6.1). Given the one of the installation, the
 * start does there what it will do on the installation.
 */
function upgradeEnv(port, appSecret, fixture, adminUsername) {
  const fromFixture = fixture ? Object.fromEntries(FIXTURE_ENV_KEYS.filter((key) => key in fixture.env).map((key) => [key, String(fixture.env[key])])) : {};
  return {
    POSTGRES_PASSWORD: secret(24),
    JWT_SECRET: secret(32),
    APP_SECRET: appSecret,
    ADMIN_USERNAME: adminUsername ?? 'admin',
    ADMIN_PASSWORD: secret(16),
    ADMIN_NAME: 'Administrador E2E',
    MCP_PASSWORD: '',
    TZ: 'America/Guayaquil',
    ...fromFixture,
    ...LIMITS,
    WEB_PORT: String(port),
  };
}

/**
 * The AI key as the API decrypts it (api/src/common/crypto.ts), or null when this APP_SECRET does not open
 * it. `place` is the space and the provider it is of, which a key of the v1 (without `v2.`) does not say.
 */
function decryptSecret(appSecret, stored, place) {
  try {
    const key = scryptSync(appSecret, 'support-tickets-ai-keys', 32);
    const tied = stored.startsWith('v2.');
    const [iv, tag, data] = (tied ? stored.slice(3) : stored).split('.').map((part) => Buffer.from(part, 'base64'));
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    if (tied) decipher.setAAD(Buffer.from(place, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** How long the API of the v1 signs a login token for when JWT_EXPIRES_IN is not set, as here (12h). */
const V1_TOKEN_SECONDS = 12 * 3600;

/**
 * The login token the API of the v1 gives this user (api/src/common/session-token.ts of v1.0.0): HS256
 * with the JWT_SECRET of the stack, and the claims `sub`, `role` and `ver`, the version of the sessions
 * of the user. Signed here, so that the suite has sessions from before the update without building
 * and starting the v1.
 */
function v1Token(jwtSecret, { id, role, tokenVersion }) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const signed = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: id, role, ver: tokenVersion, iat: now, exp: now + V1_TOKEN_SECONDS })}`;
  return `${signed}.${createHmac('sha256', jwtSecret).update(signed).digest('base64url')}`;
}

/** Shell, in a container: the sha256 of each file of the folder %s itself, as `sha256sum` prints them. */
const SHA256_OF_FILES = 'cd %s && find . -maxdepth 1 -type f -exec sha256sum {} +';

/** The output of SHA256_OF_FILES, as file name → sha256. */
function sha256sumList(output) {
  const files = {};
  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    const match = /^([0-9a-f]{64}) [ *]\.\/(.+)$/.exec(line);
    if (!match) fail(`Una línea de sha256sum que no se entiende: "${line}".`);
    files[match[2]] = match[1];
  }
  return files;
}

/** A path as the snapshot records it: from e2e/ when it is inside the repository, whole when not. */
function shownPath(path) {
  const inside = relative(e2eDir, path);
  return inside.startsWith('..') || isAbsolute(inside) ? path : inside.split('\\').join('/');
}

/**
 * Waits for the server of the database, by TCP: during its first start the image runs a server of
 * its own for initdb that answers on the socket only, and that one stops before the real one starts.
 */
async function waitForDatabase(values) {
  const started = Date.now();
  while (Date.now() - started < READY_TIMEOUT_MS) {
    if (compose(['exec', '-T', 'db', 'pg_isready', '-q', '-h', '127.0.0.1', '-U', DB_USER, '-d', DB_NAME], values, { capture: true }).status === 0) return;
    await new Promise((done) => setTimeout(done, 1000));
  }
  fail(`La base de datos no respondió en ${READY_TIMEOUT_MS / 1000} s.`);
}

/**
 * The steps of an update of an installation, on a stack of its own:
 *   1. builds api and web of this checkout, and starts only db, empty;
 *   2. restores the dump with pg_restore inside the db container, on the empty database, as the
 *      README restores a backup taken before an update, and applies the variant of fixture.json if
 *      one was asked for;
 *   3. saves the snapshot (.upgrade-<project>.json): what scripts/upgrade-invariants.sql reads, the
 *      sha256 of each attachment, the AI keys as the APP_SECRET opens them and a login token of each
 *      user, before any code of this checkout touches the database;
 *   4. copies the attachments into the uploads volume, owned by the user the API runs as;
 *   5. starts api and web: the start of the API applies its pending migrations and gives the role it
 *      connects as its grants on the restored tables (api/docker-entrypoint.sh), and the wait for it
 *      is measured against its healthcheck.
 */
async function upgrade(argv) {
  const options = parseOptions(argv, { dump: 'value', uploads: 'value', 'app-secret-file': 'value', 'admin-username': 'value', variant: 'value' });
  if (!options.dump || !options.uploads) {
    fail('Uso: node scripts/stack.mjs upgrade --dump <archivo> --uploads <carpeta> [--app-secret-file <archivo>] [--admin-username <usuario>] [--variant <nombre>]');
  }
  checkProject();
  const dump = resolve(options.dump);
  const uploads = resolve(options.uploads);
  if (!existsSync(dump) || !statSync(dump).isFile()) fail(`No existe el dump: ${dump}`);
  if (!existsSync(uploads) || !statSync(uploads).isDirectory()) fail(`No existe la carpeta de adjuntos: ${uploads}`);

  const fixture = fixtureNextTo(dump);
  const variant = options.variant ?? null;
  if (variant && !fixture) fail(`--variant solo existe para un fixture: no hay un fixture.json junto a ${basename(dump)}.`);
  if (variant && !Object.hasOwn(fixture.variants ?? {}, variant)) fail(`El fixture no tiene la variante "${variant}". Tiene: ${Object.keys(fixture.variants ?? {}).join(', ')}.`);
  const adminUsername = options['admin-username'] ?? null;
  if (adminUsername && fixture) fail('--admin-username es para la copia de una instalación: un fixture trae el ADMIN_USERNAME con el que se hizo.');
  let appSecret;
  if (options['app-secret-file']) appSecret = readAppSecret(resolve(options['app-secret-file']));
  else if (fixture?.appSecret) appSecret = fixture.appSecret;
  else fail('Falta --app-secret-file: el APP_SECRET de la instalación de la que viene el dump. Sin él no se pueden leer sus claves de IA.');
  // A dump without the fixture.json of fixture-v1.mjs next to it is a copy of a real installation.
  if (options['app-secret-file']) checkKeptOutOfGit(resolve(options['app-secret-file']), 'El archivo del APP_SECRET');
  if (!fixture) {
    checkKeptOutOfGit(dump, 'El dump');
    checkKeptOutOfGit(uploads, 'La carpeta de adjuntos');
  }

  const port = requestedPort() ?? DEFAULT_PORT;
  checkTarget(port);
  // The database must start empty, so that the dump is all it holds: a project of its own, new.
  const existing = leftovers();
  if (existsSync(envFile) || existing.containers || existing.volumes) {
    fail(`El proyecto "${project}" ya existe. Bórralo antes con "npm run stack:down" (con E2E_PROJECT=${project}), o usa otro proyecto.`);
  }

  const values = upgradeEnv(port, appSecret, fixture, adminUsername);
  writeEnvFile(values);
  makeImportDir();
  rmSync(snapshotFile, { force: true });
  rmSync(authDir, { recursive: true, force: true });
  const left = `La pila quedó a medias: "npm run stack:down" (con E2E_PROJECT=${project}) la borra.`;
  log(`Actualización desde ${shownPath(dump)}${variant ? `, variante "${variant}"` : ''}, proyecto "${project}", puerto ${port}.`);
  log(`APP_SECRET de ${options['app-secret-file'] ? shownPath(resolve(options['app-secret-file'])) : shownPath(fixture.file)}.`);
  if (!fixture && !adminUsername) {
    log('AVISO: sin --admin-username, el arranque busca al superadministrador con el usuario "admin", y lo crea si la copia no lo tiene. Da el ADMIN_USERNAME de la instalación para ver lo que hará ahí.');
  }

  // 1. The images first: a build that fails ends the run before anything else is made.
  log('Construyendo api y web de este checkout…');
  if (compose(['build', 'api', 'web'], values).status !== 0) fail(`docker compose build falló. ${left}`);
  log('Levantando solo db, vacía…');
  if (compose(['up', '-d', '--wait', 'db'], values).status !== 0) fail(`No arrancó la base de datos. ${left}`);
  await waitForDatabase(values);

  // 2. pg_restore reads the dump inside the container: `docker cp` takes a path of this machine on
  // any system (a drive letter included), and the file is removed once restored. Without owners or
  // grants, as the README restores: a dump with grants names the role of the API, which a new server
  // does not have yet, and the start of the API gives them again.
  log(`Restaurando ${basename(dump)} con pg_restore…`);
  const db = composeOk(['ps', '-q', 'db'], values).stdout.trim();
  const inContainer = '/tmp/upgrade.dump';
  const copied = spawnSync('docker', ['cp', dump, `${db}:${inContainer}`], { encoding: 'utf8' });
  if (copied.status !== 0) fail(`No se pudo copiar el dump al contenedor:\n${copied.stderr.trim()}\n${left}`);
  const restored = compose(['exec', '-T', 'db', 'pg_restore', '-U', DB_USER, '--no-owner', '--no-privileges', '--exit-on-error', '-d', DB_NAME, inContainer], values, {
    capture: true,
  });
  if (restored.status !== 0) fail(`pg_restore falló:\n${restored.stderr.trim()}\n${left}`);
  composeOk(['exec', '-T', 'db', 'rm', '-f', inContainer], values);
  if (variant) {
    // The first line of each variant says what it leaves: it goes to the log.
    log(`Variante "${variant}": ${fixture.variants[variant].split('\n')[0].replace(/^--\s*/, '')}`);
    psqlQuery(values, fixture.variants[variant], { singleTransaction: true });
  }

  // 3. The snapshot, before the API of this checkout starts on the database.
  const invariants = JSON.parse(psqlQuery(values, readFileSync(INVARIANTS_SQL, 'utf8')));
  const files = {};
  for (const entry of readdirSync(uploads, { withFileTypes: true }).filter((item) => item.isFile()).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    files[entry.name] = await sha256File(join(uploads, entry.name));
  }
  const missing = invariants.attachments.filter((attachment) => !(attachment.storedName in files));
  // A backup keeps the files of the attachments deleted after it copied them; a row without its file is another matter.
  if (missing.length) log(`AVISO: ${missing.length} adjunto(s) de la base sin su archivo en ${shownPath(uploads)}: ${missing.map((a) => a.storedName).join(', ')}.`);
  // The space through to_jsonb, as the role below: the backup of a version without spaces gives a null.
  const keys = JSON.parse(
    psqlQuery(
      values,
      `SELECT coalesce(json_agg(json_build_object('provider', c.provider, 'spaceId', to_jsonb(c) ->> 'spaceId', 'apiKeyEnc', c."apiKeyEnc") ORDER BY c.provider), '[]') FROM "AiProviderConfig" c;`,
    ),
  );
  const ai = keys.map(({ provider, spaceId, apiKeyEnc }) => {
    const key = apiKeyEnc ? decryptSecret(appSecret, apiKeyEnc, `ai-key:${spaceId}:${provider}`) : null;
    // What Configuración > IA shows of a stored key (AiService.config): the API is read the same way after the upgrade.
    return { provider, keyHint: key === null ? null : `…${key.slice(-4)}` };
  });
  const unreadable = keys.filter(({ apiKeyEnc }, index) => apiKeyEnc && ai[index].keyHint === null).map(({ provider }) => provider);
  if (unreadable.length) log(`AVISO: el APP_SECRET dado no descifra la clave de IA de: ${unreadable.join(', ')}.`);
  // A session of each user who had a password to log in with, inactive ones included: the suite checks
  // which ones go on after the update. The role through to_jsonb, as upgrade-invariants.sql reads it:
  // the backup of a version without that column gives a null, which the API never looks at.
  const people = JSON.parse(
    psqlQuery(values, `SELECT coalesce(json_agg(json_build_object('id', u.id, 'username', u.username, 'role', to_jsonb(u) ->> 'role', 'tokenVersion', u."tokenVersion") ORDER BY u.id), '[]') FROM "User" u WHERE u."passwordHash" IS NOT NULL;`),
  );
  const sessions = Object.fromEntries(people.map((user) => [user.username, v1Token(values.JWT_SECRET, user)]));
  const snapshot = {
    format: 1,
    about: 'Lo que tenía la base de datos antes de que el API de este checkout arrancara sobre ella. Lo escribe e2e/scripts/stack.mjs upgrade; lo leen las pruebas del proyecto "upgrade".',
    project,
    takenAt: new Date().toISOString(),
    dump: { path: shownPath(dump), sha256: await sha256File(dump) },
    uploads: shownPath(uploads),
    fixture: fixture ? shownPath(fixture.file) : null,
    variant,
    invariants,
    files,
    ai,
    sessions,
  };
  writeFileSync(snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
  log(
    `Snapshot en ${basename(snapshotFile)}: ${invariants.tickets.length} casos, ${invariants.attachments.length} adjuntos, ` +
      `${invariants.migrations.length} migraciones aplicadas (la última, ${invariants.migrations.at(-1) ?? 'ninguna'}).`,
  );

  // 4. The attachments, into the volume the API reads them from, owned by the user its image runs as.
  // A one-off container of the api image, as root, with the folder mounted read-only: only the
  // files of the folder itself, as backup.sh copies them (never a subfolder such as .incoming).
  const owner = docker(['image', 'inspect', '--format', '{{.Config.User}}', `${project}-api`]);
  if (!/^[a-z_][a-z0-9_-]*$/.test(owner)) fail(`La imagen ${project}-api no dice con qué usuario corre (Config.User: "${owner}"). ${left}`);
  const copy = [
    'set -e',
    'find /restore -maxdepth 1 -type f -exec cp {} /data/uploads/ \\;',
    `chown "${owner}:$(id -g ${owner})" /data/uploads`,
    `find /data/uploads -maxdepth 1 -type f -exec chown "${owner}:$(id -g ${owner})" {} +`,
    SHA256_OF_FILES.replace('%s', '/data/uploads'),
  ].join('\n');
  log(`Copiando ${Object.keys(files).length} archivo(s) de adjuntos al volumen, con dueño "${owner}"…`);
  const copiedFiles = compose(['run', '--rm', '--no-deps', '-T', '--user', 'root', '--entrypoint', 'sh', '-v', `${uploads}:/restore:ro`, 'api', '-c', copy], values, { capture: true });
  if (copiedFiles.status !== 0) fail(`No se pudieron copiar los adjuntos:\n${copiedFiles.stderr.trim()}\n${left}`);
  const inVolume = sha256sumList(copiedFiles.stdout);
  const wrong = Object.keys(files).filter((name) => inVolume[name] !== files[name]);
  if (wrong.length || Object.keys(inVolume).length !== Object.keys(files).length) fail(`Los adjuntos del volumen no son los de ${shownPath(uploads)}: ${wrong.join(', ') || 'hay archivos de más'}. ${left}`);

  // 5. The API of this checkout on the restored database: `prisma migrate deploy`, then the API.
  // Compose starts the web once the api is healthy, and gives up when its healthcheck says it never
  // will be: the update has to fit in what that healthcheck allows (docs/multi-tenant.md, 6.4).
  log('Levantando api y web: el API aplica sus migraciones pendientes al arrancar…');
  const started = Date.now();
  const result = compose(['up', '-d', 'api', 'web'], values);
  if (result.status !== 0 || !(await waitForApi(port))) {
    compose(['logs', '--tail', '80', 'api', 'web'], values);
    const budget = healthBudget(values);
    const over = budget?.status === 'unhealthy' && (Date.now() - started) / 1000 >= budget.seconds;
    fail(
      `El API no arrancó sobre la base restaurada. ${
        over
          ? `Se pasó del presupuesto del healthcheck del api (${budget.text}, unos ${budget.seconds} s) sin quedar healthy: si en los registros la migración seguía corriendo, la actualización no cabe en él (docs/multi-tenant.md, 6.4). `
          : ''
      }${left}`,
    );
  }
  const applied = JSON.parse(psqlQuery(values, `SELECT coalesce(json_agg(migration_name ORDER BY migration_name), '[]') FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;`));
  const seconds = Math.round((Date.now() - started) / 1000);
  const budget = healthBudget(values);
  const allowed = budget ? `de unos ${budget.seconds} s que da el healthcheck del api (${budget.text})` : 'sin poder leer el healthcheck del api';
  log(`Actualización lista en ${seconds} s, ${allowed}. Migraciones nuevas: ${applied.length - invariants.migrations.length}; aplicadas en total: ${applied.length}.`);
  if (budget && seconds > budget.seconds * HEALTH_MARGIN) {
    log(
      `AVISO: la actualización usó más del ${Math.round(HEALTH_MARGIN * 100)} % del presupuesto del healthcheck del api: con algo más de datos no cabría. ` +
        'Hay que subir start_period en docker-compose.yml (docs/multi-tenant.md, 6.4).',
    );
  }
  await checkApiRole(values);
}

/** The share of the budget of the healthcheck of the api over which `upgrade` warns that an update is close to not fitting. */
const HEALTH_MARGIN = 2 / 3;

/**
 * What the healthcheck of the api service of the stack allows its start before Compose takes it as
 * unhealthy (docker-compose.yml): its start_period, then `retries` failures `interval` apart. Read
 * from the container, with its health now; null when it cannot be read.
 */
function healthBudget(values) {
  const id = compose(['ps', '-a', '-q', 'api'], values, { capture: true }).stdout.trim();
  if (!id) return null;
  // One JSON a line: JSON writes no line break of its own (the output of the checks in Health.Log included).
  const inspected = spawnSync('docker', ['inspect', '--format', '{{json .Config.Healthcheck}}\n{{json .State.Health}}', id], { encoding: 'utf8' });
  if (inspected.status !== 0) return null;
  try {
    const [config, health] = inspected.stdout.trim().split(/\r?\n/).map((part) => JSON.parse(part));
    const [start, interval] = [config?.StartPeriod, config?.Interval].map((nanoseconds) => nanoseconds / 1e9);
    if (!Number.isFinite(start) || !Number.isFinite(interval) || !Number.isInteger(config.Retries)) return null;
    return { seconds: start + interval * config.Retries, text: `start_period de ${start} s más ${config.Retries}×${interval} s`, status: health?.Status ?? null };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// psql and backup-check: for the suite "upgrade" and for whoever checks a stack by hand.
// ---------------------------------------------------------------------------------------------

/**
 * psql in the database of the stack, with the arguments given. A file of `-f`/`--file` is read here
 * and handed to psql on its standard input: psql runs in the container, which does not see the
 * files of this machine. Without arguments in a terminal, an interactive psql.
 */
function psql(argv) {
  const values = existingStack();
  const args = [];
  let input;
  for (let i = 0; i < argv.length; i++) {
    const match = /^(?:-f|--file)(?:=(.*))?$/.exec(argv[i]);
    if (!match) {
      args.push(argv[i]);
      continue;
    }
    const file = match[1] ?? argv[++i];
    if (!file) fail('Falta el archivo de -f.');
    if (input !== undefined) fail('Solo un -f por vez.');
    input = readFileSync(resolve(file));
  }
  const interactive = input === undefined && process.stdin.isTTY && !args.some((arg) => /^(-c|--command)/.test(arg));
  const execArgs = ['exec', ...(interactive ? [] : ['-T']), 'db', 'psql', '-U', DB_USER, '-d', DB_NAME, '-X', '-v', 'ON_ERROR_STOP=1', ...args, ...(input !== undefined ? ['-f', '-'] : [])];
  process.exit(compose(execArgs, values, { input }).status ?? 1);
}

/** The files under a folder a backup left, by path from it with "/" (`1/<name>`), and their sha256, read on this machine. */
function folderHashes(folder) {
  if (!existsSync(folder)) return {};
  return Object.fromEntries(
    readdirSync(folder, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [relative(folder, path).split('\\').join('/'), sha256(readFileSync(path))]),
  );
}

/** Shell, in a container: the sha256 of each file under the folder %s, its subfolders but .incoming included, as `sha256sum` prints them (`./1/<name>`). */
const SHA256_OF_TREE = 'cd %s && find . -path ./.incoming -prune -o -type f -exec sha256sum {} +';

/** Shell, in a container: the inode, the number of links and the path of each file under /backups/adjuntos (`./1/<name>`). */
const LINKS_OF_BACKUP = 'cd /backups/adjuntos && find . -type f -exec stat -c "%i %h %n" {} +';

/**
 * The space whose folder of the backups (adjuntos/<id>/) gets the copies of v1 as links
 * (backup/backup.sh, link_v1_copies): the one the update makes (docs/multi-tenant.md 3.8 and 6.3).
 */
const V1_SPACE = '1';

/**
 * `docker compose run` of the backup service of the stack. Its standard input is `input`, closed
 * without one: on a stack made before the e2e labels, Compose asks whether to recreate its volumes, and
 * a closed input answers no, as in up().
 */
function inBackup(values, args, { env = {}, input = '', volumes = [] } = {}) {
  const flags = [...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]), ...volumes.flatMap((volume) => ['-v', volume])];
  return compose(['run', '--rm', '--no-deps', '-T', ...flags, 'backup', ...args], values, { capture: true, input });
}

/** The same, for a run that must end well. Answers what it wrote. */
function inBackupOk(values, args, what, options) {
  const run = inBackup(values, args, options);
  if (run.status !== 0) fail(`${what}:\n${`${run.stdout}${run.stderr}`.trim()}`);
  return run.stdout;
}

/** The folder of this machine `dir`, empty. The container writes as root: on Linux, only it can empty it. */
function emptyFolder(values, dir) {
  if (existsSync(dir)) inBackup(values, ['find', '/vaciar', '-mindepth', '1', '-delete'], { volumes: [`${dir}:/vaciar`] });
  rmSync(dir, { recursive: true, force: true });
}

/** The inode and the number of links of each file of adjuntos/, as the container sees them: `1/<name>` → { inode, links }. */
function backupLinks(values) {
  const listed = inBackupOk(values, ['sh', '-c', LINKS_OF_BACKUP], 'No se pudieron leer los enlaces de la carpeta del respaldo');
  return Object.fromEntries(
    listed
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const match = /^(\d+) (\d+) \.\/(.+)$/.exec(line);
        if (!match) fail(`Una línea de stat que no se entiende: "${line}".`);
        return [match[3], { inode: match[1], links: Number(match[2]) }];
      }),
  );
}

/**
 * The backup service of docker-compose.yml on this stack: the folder it writes to is
 * e2e/.backup-check-<project> (docker-compose.e2e.yml), never the BACKUP_DIR of an installation.
 *
 * Before it runs, the folder gets at its root what the backups of v1 left in adjuntos/: a copy of
 * each attachment of space 1 of the volume but one, as on the day of an update (the API moved the
 * files of v1 into the folder of space 1 as it started). Then `backup.sh once`, and the check of
 * what it left, as someone who needs it would:
 *   - one dump, soporte-YYYY-MM-DD.dump, that pg_restore --list reads, with the data of the tables
 *     and without grants;
 *   - in adjuntos/<space>/, every file of the folder of that space in the volume, with the same
 *     bytes, and at the root of adjuntos/ the files still at the root of the volume (never .incoming);
 *   - each copy of v1 kept at the root, and under its name in adjuntos/1/ as a link of the same file:
 *     nothing copied twice (docs/multi-tenant.md 6.3); the attachment left out, copied from the volume;
 *   - no copy cut short (.tmp, .adjunto-en-copia).
 * Last, the service as it starts (`backup.sh` without `once`): its first backup waits until the API
 * of the stack answers at the address of docker-compose.yml, and an API that does not answer holds
 * it back. Then the same folder with a key (encryptedBackupCheck). Removes it in the end.
 */
function backupCheck() {
  const values = existingStack();
  // Its image first, with the profile that holds the service: what the build prints goes to the terminal.
  if (compose(['--profile', 'never', 'build', 'backup'], values).status !== 0) fail('No se pudo construir la imagen del servicio backup.');
  emptyFolder(values, BACKUP_CHECK_DIR);
  // Made here, and not by the container: on Linux, a folder of root could not be removed here in the end.
  mkdirSync(join(BACKUP_CHECK_DIR, 'adjuntos'), { recursive: true });
  try {
    // The copies of v1: every file of the folder of space 1 of the volume but the first, at the root of adjuntos/.
    const seed = `set -e; first=1; for file in /data/uploads/${V1_SPACE}/*; do [ -f "$file" ] || continue; if [ $first = 1 ]; then first=0; continue; fi; cp "$file" /backups/adjuntos/; done`;
    inBackupOk(values, ['sh', '-c', seed], 'No se pudieron dejar las copias de la v1 en la carpeta del respaldo');
    const v1Copies = Object.keys(folderHashes(join(BACKUP_CHECK_DIR, 'adjuntos')));

    log(`Un respaldo con el servicio backup del proyecto "${project}", en ${shownPath(BACKUP_CHECK_DIR)}, con ${v1Copies.length} copia(s) de la v1 en adjuntos/…`);
    const once = inBackupOk(values, ['backup.sh', 'once'], 'backup.sh once falló');
    log(`backup.sh: ${once.trim()}`);
    if (!once.includes('AVISO: los respaldos van sin cifrar')) fail('Sin BACKUP_AGE_RECIPIENT, el respaldo no avisó que va sin cifrar.');

    const names = readdirSync(BACKUP_CHECK_DIR);
    const dumps = names.filter((name) => /^soporte-\d{4}-\d{2}-\d{2}\.dump$/.test(name));
    if (dumps.length !== 1) fail(`Se esperaba un dump soporte-AAAA-MM-DD.dump; la carpeta tiene: ${names.join(', ') || 'nada'}.`);
    if (names.some((name) => name.endsWith('.tmp'))) fail('Quedó un dump a medio escribir (.tmp).');
    if (names.includes('.adjunto-en-copia')) fail('Quedó un adjunto a medio copiar (.adjunto-en-copia).');
    if (statSync(join(BACKUP_CHECK_DIR, dumps[0])).size === 0) fail(`${dumps[0]} está vacío.`);

    const list = inBackupOk(values, ['pg_restore', '--list', `/backups/${dumps[0]}`], `pg_restore --list no lee ${dumps[0]}`);
    // The memberships and their roles with the users: without them, nobody logs in to what it restores.
    // With the audit too, whose rows are nowhere else.
    const tables = ['Ticket', 'Attachment', 'User', 'Membership', 'SpaceRole', 'AuditLog', '_prisma_migrations'];
    const withoutData = tables.filter((table) => !new RegExp(`TABLE DATA public "?${table}"?(\\s|$)`, 'm').test(list));
    if (withoutData.length) fail(`${dumps[0]} no tiene los datos de: ${withoutData.join(', ')}.`);
    // Without grants (pg_dump --no-privileges): they name the role of the API, and a dump with them
    // fails to restore on a server that does not have that role yet.
    const grants = list.split('\n').filter((line) => /^\d+; \d+ \d+ (?:DEFAULT )?ACL /.test(line));
    if (grants.length) fail(`${dumps[0]} trae permisos (GRANT) que pg_restore intentaría aplicar: ${grants.length} entrada(s) ACL.`);

    // The volume, and on top of it the copies of v1 at the root. Each file at the root of adjuntos/
    // (a copy of v1, or a file still at the root of the volume) also takes its name in adjuntos/1/.
    const inVolume = sha256sumList(inBackupOk(values, ['sh', '-c', SHA256_OF_TREE.replace('%s', '/data/uploads')], 'No se pudo leer el volumen de adjuntos'));
    const expected = { ...inVolume };
    for (const name of v1Copies) expected[name] = inVolume[`${V1_SPACE}/${name}`];
    for (const name of Object.keys(expected).filter((path) => !path.includes('/'))) expected[`${V1_SPACE}/${name}`] = expected[name];
    const copied = folderHashes(join(BACKUP_CHECK_DIR, 'adjuntos'));
    const differ = [...new Set([...Object.keys(expected), ...Object.keys(copied)])].filter((name) => expected[name] !== copied[name]);
    if (differ.length) fail(`La copia de los adjuntos no es la del volumen: ${differ.join(', ')}.`);

    // Without taking the disk twice: each copy of v1 and its name in adjuntos/1/ are one file.
    const inodes = backupLinks(values);
    const twice = v1Copies.filter((name) => inodes[name]?.inode !== inodes[`${V1_SPACE}/${name}`]?.inode);
    if (twice.length) fail(`Copias de la v1 duplicadas en adjuntos/${V1_SPACE}/ en lugar de enlazadas: ${twice.join(', ')}.`);
    const notCopied = Object.keys(inVolume).filter((path) => path.startsWith(`${V1_SPACE}/`) && !v1Copies.includes(path.slice(V1_SPACE.length + 1)));
    const linkedNew = notCopied.filter((path) => inodes[path]?.links !== 1);
    if (linkedNew.length) fail(`Adjuntos que no tenían copia de la v1 aparecen enlazados a otro archivo: ${linkedNew.join(', ')}.`);
    log(
      `Respaldo correcto: ${dumps[0]} (${statSync(join(BACKUP_CHECK_DIR, dumps[0])).size} bytes) se lista con pg_restore, ` +
        `${Object.keys(inVolume).length} adjunto(s) del volumen copiados con sus mismos bytes, y ${v1Copies.length} copia(s) de la v1 enlazadas en adjuntos/${V1_SPACE}/ sin duplicar disco.`,
    );

    // The service as it starts: its first backup waits for the API of the stack, at the address of
    // docker-compose.yml. Stopped once it said what it did, or after `seconds`.
    const started = (seconds, env = {}) =>
      inBackup(
        values,
        [
          'sh',
          '-c',
          `backup.sh > /tmp/registro 2>&1 & i=0; until grep -q "Respaldo listo" /tmp/registro || [ $i -ge ${seconds} ]; do sleep 1; i=$((i + 1)); done; kill $!; cat /tmp/registro`,
        ],
        { env },
      );
    const waited = started(120);
    if (!waited.stdout.includes('Respaldo listo')) fail(`Al arrancar, el servicio backup no hizo su primer respaldo con el API respondiendo:\n${waited.stdout.trim()}`);
    const held = started(8, { BACKUP_API_HEALTH_URL: 'http://api:3000/api/no-existe' });
    if (held.stdout.includes('Respaldo listo') || !held.stdout.includes('Esperando a que el API responda')) {
      fail(`Al arrancar, el servicio backup no esperó a un API que no responde:\n${held.stdout.trim()}`);
    }
    log('Al arrancar, el servicio backup espera a que el API responda antes de su primer respaldo, y respalda en cuanto responde.');

    encryptedBackupCheck(values, { dump: dumps[0], attachments: expected, v1Copies, onlyInVolume: notCopied });
  } finally {
    // This one last: every run of the service mounts it, and Docker would make it again.
    emptyFolder(values, CLEAR_CHECK_DIR);
    emptyFolder(values, BACKUP_CHECK_DIR);
  }
}

/** The database a backup is restored to, next to the one of the stack, and dropped after. */
const RESTORED_DB = 'respaldo_restaurado';

/** SQL: each table of the schema public, with its rows and the md5 of all of them, as one JSON. */
const TABLES_SQL = `SELECT json_object_agg(tablename, (xpath('/row/found/text()', query_to_xml(
  format('SELECT count(*) || '' '' || coalesce(md5(string_agg(t::text, E''\\n'' ORDER BY t::text)), '''') AS found FROM public.%I t', tablename),
  false, true, '')))[1]::text ORDER BY tablename) FROM pg_tables WHERE schemaname = 'public';`;

/** What every file age encrypted begins with. */
const AGE_HEADER = 'age-encryption.org/v1\n';

/**
 * The same folder, once its installation gives BACKUP_AGE_RECIPIENT a key (docs/multi-tenant.md 10.7):
 *   - with one that is no public key, or the private one, no backup is made, the folder stays as it was
 *     and the log says so, without the private key;
 *   - with a good one, the dump and the attachment the folder did not have are written encrypted, and
 *     nothing in clear; what was there stays, and the log names it, with the command that replaces it;
 *   - BACKUP_KEEP_DAYS counts for the dumps of both names, and not for the copy made before an update;
 *   - `backup.sh encrypt` leaves nothing in clear, not even an attachment whose own name ends in .age, and
 *     the copies of v1 as one file with two names;
 *   - `backup.sh decrypt` refuses another key, and with its own gives back every attachment with its bytes
 *     and a dump that, restored as the README says, has the same rows as the stack in every table;
 *   - with another key, the folder names the one in use, for a new machine, and the log the one before,
 *     until adjuntos/ starts again;
 *   - without the key again, the next dump is in clear, and no attachment is copied twice.
 */
function encryptedBackupCheck(values, { dump, attachments, v1Copies, onlyInVolume }) {
  const keyPair = (kind) => {
    const written = inBackupOk(values, ['age-keygen', kind], 'age-keygen falló');
    return { recipient: /age1[0-9a-z]+/.exec(written)[0], identity: /AGE-SECRET-KEY-[0-9A-Z-]+/.exec(written)[0] };
  };
  // As the README makes them: post-quantum, with a public key of about 2,000 characters.
  const { recipient, identity } = keyPair('-pq');
  const withKey = { env: { BACKUP_AGE_RECIPIENT: recipient } };
  const inFolder = (name) => join(BACKUP_CHECK_DIR, name);
  const isEncrypted = (path) => readFileSync(path).subarray(0, AGE_HEADER.length).toString('latin1') === AGE_HEADER;
  /** What the folder has in clear, by its name. A dot begins the note of the key, which is public. */
  const inClear = () => Object.keys(folderHashes(BACKUP_CHECK_DIR)).filter((name) => !basename(name).startsWith('.') && !isEncrypted(inFolder(name)));
  const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

  // Dumps of other days, with the date BACKUP_KEEP_DAYS (14) looks at. One attachment the folder no
  // longer has, so the next backup has one to copy.
  const DAY_MS = 24 * 3600 * 1000;
  const oldDump = (name, days) => {
    const when = new Date(Date.now() - days * DAY_MS);
    const path = inFolder(`${name}-${when.toISOString().slice(0, 10)}`);
    return (extension) => {
      writeFileSync(`${path}${extension}`, extension.endsWith('.age') ? `${AGE_HEADER}de otro día` : 'de otro día');
      utimesSync(`${path}${extension}`, when, when);
      return basename(`${path}${extension}`);
    };
  };
  const expired = ['.dump', '.dump.age'].map(oldDump('soporte', 20));
  const recent = oldDump('soporte', 3)('.dump.age');
  const beforeUpdate = oldDump('antes-de-actualizar', 20)('.dump');
  const [newAttachment] = onlyInVolume;
  if (newAttachment) inBackupOk(values, ['rm', `/backups/adjuntos/${newAttachment}`], 'No se pudo quitar un adjunto de la carpeta del respaldo');

  // A file called notas.age, which is no file of age: the API keeps its extension, and the backup of v1 copied it.
  const ownAge = `${randomUUID()}.age`;
  const attach = `cd /backups/adjuntos && mkdir -p ${V1_SPACE} && echo "notas sin cifrar" > ${ownAge} && cp -l ${ownAge} ${V1_SPACE}/`;
  inBackupOk(values, ['sh', '-c', attach], 'No se pudo dejar un adjunto que se llama .age');
  v1Copies = [...v1Copies, ownAge];
  const ownAgeHash = folderHashes(inFolder('adjuntos'))[ownAge];
  attachments = { ...attachments, [ownAge]: ownAgeHash, [`${V1_SPACE}/${ownAge}`]: ownAgeHash };

  const before = JSON.stringify(folderHashes(BACKUP_CHECK_DIR));
  for (const [what, value] of Object.entries({ 'una clave que no existe': 'age1noesunaclave', 'la clave privada': identity })) {
    const refused = inBackup(values, ['backup.sh', 'once'], { env: { BACKUP_AGE_RECIPIENT: value } });
    const said = `${refused.stdout}${refused.stderr}`;
    if (said.includes(identity)) fail('Con la clave privada en BACKUP_AGE_RECIPIENT, el log del respaldo la muestra.');
    if (refused.status === 0 || !said.includes('ERROR: ') || !said.includes('BACKUP_AGE_RECIPIENT')) fail(`Con ${what} en BACKUP_AGE_RECIPIENT, el respaldo no se detuvo con un error claro:\n${said.trim()}`);
    if (JSON.stringify(folderHashes(BACKUP_CHECK_DIR)) !== before) fail(`Con ${what} en BACKUP_AGE_RECIPIENT, el respaldo cambió la carpeta.`);
  }
  log('Con un BACKUP_AGE_RECIPIENT que no sirve, el respaldo se detiene y la carpeta queda como estaba.');

  const clearBefore = inClear().filter((name) => !expired.includes(name));
  const first = inBackupOk(values, ['backup.sh', 'once'], 'El respaldo cifrado falló', withKey);
  if (!existsSync(inFolder(`${dump}.age`)) || !isEncrypted(inFolder(`${dump}.age`))) fail(`El respaldo con clave no dejó ${dump}.age cifrado.`);
  if (newAttachment && !existsSync(inFolder(`adjuntos/${newAttachment}.age`))) fail(`El adjunto nuevo no quedó en adjuntos/${newAttachment}.age.`);
  if (!same(inClear(), clearBefore)) fail(`Con clave, lo que está sin cifrar en la carpeta ya no es lo de antes: ${inClear().join(', ')}.`);
  if (!first.includes(`quedan ${clearBefore.length} archivo(s) sin cifrar: `) || !first.includes('backup.sh encrypt')) fail(`El respaldo no dijo lo que queda sin cifrar ni cómo reemplazarlo:\n${first.trim()}`);
  const left = expired.filter((name) => existsSync(inFolder(name)));
  if (left.length) fail(`Siguen en la carpeta respaldos de más de 14 días: ${left.join(', ')}.`);
  const lost = [recent, beforeUpdate].filter((name) => !existsSync(inFolder(name)));
  if (lost.length) fail(`El respaldo borró lo que no debía: ${lost.join(', ')}.`);

  inBackupOk(values, ['backup.sh', 'encrypt'], 'backup.sh encrypt falló', withKey);
  if (inClear().length) fail(`Después de backup.sh encrypt siguen sin cifrar: ${inClear().join(', ')}.`);
  const dated = statSync(inFolder(`${beforeUpdate}.age`)).mtimeMs;
  if (Math.abs(Date.now() - 20 * DAY_MS - dated) > DAY_MS) fail(`${beforeUpdate}.age no conservó la fecha del original.`);
  const links = backupLinks(values);
  const apart = v1Copies.filter((name) => links[`${name}.age`]?.inode !== links[`${V1_SPACE}/${name}.age`]?.inode || !links[`${name}.age`]);
  if (apart.length) fail(`Al cifrarlas, estas copias de la v1 dejaron de ser un solo archivo: ${apart.join(', ')}.`);
  log(`Con la clave, el respaldo va cifrado; lo de antes lo nombra el log y lo reemplaza backup.sh encrypt. Los de más de 14 días se borran con los dos nombres.`);

  const decrypt = (key) => {
    emptyFolder(values, CLEAR_CHECK_DIR);
    mkdirSync(CLEAR_CHECK_DIR);
    return inBackup(values, ['backup.sh', 'decrypt', `${dump}.age`], { input: `${key}\n`, volumes: [`${CLEAR_CHECK_DIR}:/descifrado`] });
  };
  const wrong = decrypt(keyPair('-pq=false').identity);
  if (wrong.status === 0 || !wrong.stdout.includes('esa clave privada no abre') || readdirSync(CLEAR_CHECK_DIR).length) fail(`Con otra clave privada, backup.sh decrypt no se detuvo sin dejar nada:\n${wrong.stdout.trim()}`);
  const opened = decrypt(identity);
  if (opened.status !== 0) fail(`backup.sh decrypt no abrió el respaldo:\n${`${opened.stdout}${opened.stderr}`.trim()}`);
  const clear = folderHashes(join(CLEAR_CHECK_DIR, 'adjuntos'));
  const differ = [...new Set([...Object.keys(attachments), ...Object.keys(clear)])].filter((name) => attachments[name] !== clear[name]);
  if (differ.length) fail(`Los adjuntos descifrados no son los del volumen: ${differ.join(', ')}.`);

  psqlQuery(values, `DROP DATABASE IF EXISTS ${RESTORED_DB};`);
  psqlQuery(values, `CREATE DATABASE ${RESTORED_DB};`);
  try {
    inBackupOk(
      values,
      ['pg_restore', `--dbname=${RESTORED_DB}`, '--clean', '--if-exists', '--no-owner', '--no-privileges', `/descifrado/${dump}`],
      'pg_restore no restauró el respaldo descifrado',
      { volumes: [`${CLEAR_CHECK_DIR}:/descifrado:ro`] },
    );
    const [live, restored] = [DB_NAME, RESTORED_DB].map((database) => JSON.parse(psqlQuery(values, TABLES_SQL, { database })));
    const tables = Object.keys(live);
    const changed = [...new Set([...tables, ...Object.keys(restored)])].filter((table) => live[table] !== restored[table]);
    if (!tables.length || changed.length) fail(`La base restaurada del respaldo cifrado no es la de la pila: ${changed.join(', ') || 'no tiene tablas'}.`);
    log(`Descifrado con su clave (otra no lo abre): ${Object.keys(clear).length} archivo(s) de adjuntos con sus bytes y, restauradas en otra base, ${tables.length} tablas con las mismas filas que la pila.`);
  } finally {
    psqlQuery(values, `DROP DATABASE IF EXISTS ${RESTORED_DB};`);
  }

  const other = keyPair('-pq=false').recipient;
  /** A backup with the key `key`: the one before it that its log names, and the one the folder says is in use. */
  const changed = (key) => {
    const said = inBackupOk(values, ['backup.sh', 'once'], 'El respaldo falló al cambiar de clave', { env: { BACKUP_AGE_RECIPIENT: key } });
    const before = /la clave pública cambió, .* con la anterior \((.+?)…\)/.exec(said)?.[1];
    return { before: [recipient, other].find((one) => before && one.startsWith(before)), inUse: readFileSync(inFolder('.clave-publica'), 'utf8').trim() };
  };
  const keys = [changed(other), changed(recipient)];
  if (newAttachment) {
    if (keys[0].before !== recipient || keys[1].before !== other) fail('Al cambiar de clave, el log del respaldo no dijo cuál era la anterior.');
  }
  if (keys[0].inUse !== other || keys[1].inUse !== recipient) fail('Al cambiar de clave, .clave-publica no quedó con la que se usa.');
  inBackupOk(values, ['mv', '/backups/adjuntos', '/backups/adjuntos-anteriores'], 'No se pudo apartar la carpeta de los adjuntos');
  const fresh = changed(other);
  if (fresh.before || fresh.inUse !== other) fail('Con adjuntos/ empezada de nuevo, el log del respaldo sigue nombrando la clave anterior.');
  inBackupOk(values, ['sh', '-c', 'rm -r /backups/adjuntos && mv /backups/adjuntos-anteriores /backups/adjuntos'], 'No se pudo devolver la carpeta de los adjuntos');
  log('Al cambiar de clave, la carpeta dice cuál se usa, y el log, cuál era la anterior mientras adjuntos/ tenga copias suyas.');

  const again = inBackupOk(values, ['backup.sh', 'once'], 'El respaldo sin clave, después de uno con clave, falló');
  if (!same(inClear(), [dump]) || !again.includes('AVISO: los respaldos van sin cifrar')) fail(`Al quitar la clave, se esperaba sin cifrar solo ${dump}: ${inClear().join(', ')}.\n${again.trim()}`);
  log('Al quitar la clave, el respaldo siguiente va sin cifrar, con su aviso, y los adjuntos no se copian otra vez.');
}

// ---------------------------------------------------------------------------------------------
// entrypoint-check: the start of the api image (api/docker-entrypoint.sh) with other variables.
// ---------------------------------------------------------------------------------------------

/** The roles the cases of entrypoint-check make on the server of the stack, dropped when it ends. */
const ENTRY_ROLES = { own: 'entrada_propia', managed: 'entrada_gestionada' };

/** The text a container of the api image prints when a command of its own runs in place of the start. */
const OWN_COMMAND_MARK = 'orden-propia-ejecutada';

/**
 * `docker compose run` of the api service, with the variables `env` over the ones of
 * docker-compose.yml: an empty one on the command line (`-e NAME=`, it holds nothing), any other by
 * name only, its value in the environment of docker, so no secret is on a command line. `name`
 * starts it in the background under that name and answers at once; without it, it waits for the end
 * and removes the container.
 */
function runApi(values, args, env = {}, name) {
  const flags = Object.entries(env).flatMap(([key, value]) => ['-e', value === '' ? `${key}=` : key]);
  const given = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const how = name ? ['-d', '--name', name] : ['--rm'];
  return compose(['run', ...how, '--no-deps', '-T', ...flags, 'api', ...args], values, { capture: true, input: '', env: given });
}

/** What a container wrote, stdout and stderr: what the start printed before it became the API. */
function containerLogs(name) {
  const result = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
}

/** Waits until the API of the container `name` answers its health check; false if it stops or the time runs out. */
async function waitForContainerApi(name) {
  const started = Date.now();
  while (Date.now() - started < READY_TIMEOUT_MS) {
    if (docker(['inspect', '--format', '{{.State.Running}}', name]) !== 'true') return false;
    const health = spawnSync('docker', ['exec', name, 'wget', '-q', '-O', '-', 'http://127.0.0.1:3000/api/health'], { encoding: 'utf8' });
    if (health.status === 0 && health.stdout.trim() === HEALTHY) return true;
    await new Promise((done) => setTimeout(done, 1000));
  }
  return false;
}

/**
 * A container of the api image that starts with `env` until its API answers, as a start of an
 * installation with those variables. Then checks its API process connects as `role` (apiEnvProblems)
 * and that the start printed `printed`. The container is removed in every case.
 */
async function startedApi(values, label, env, role, printed) {
  const name = `${project}-entrada-${label}`;
  spawnSync('docker', ['rm', '-f', '-v', name], { encoding: 'utf8' });
  try {
    const run = runApi(values, [], env, name);
    if (run.status !== 0) fail(`No se pudo arrancar el contenedor del caso "${label}":\n${String(run.stderr).trim()}`);
    if (!(await waitForContainerApi(name))) fail(`El API del caso "${label}" no arrancó. Lo que escribió:\n${containerLogs(name).trim().split('\n').slice(-40).join('\n')}`);
    const problems = apiEnvProblems(processEnv(docker(['exec', name, 'cat', '/proc/1/environ'])), role, values.POSTGRES_PASSWORD);
    if (!containerLogs(name).includes(printed)) problems.push(`el arranque no escribió «${printed}»`);
    if (problems.length) fail(`Caso "${label}": ${problems.join('; ')}.`);
  } finally {
    spawnSync('docker', ['rm', '-f', '-v', name], { encoding: 'utf8' });
  }
}

/**
 * A run of the api image that must end with `status`, having printed `printed` and, when given, not
 * `absent`, and never the password of the database.
 */
function expectRun(values, label, args, env, status, printed, absent) {
  const run = runApi(values, args, env);
  const output = `${run.stdout}${run.stderr}`;
  // Checked first, and without showing the output: it would show the password.
  if (output.includes(values.POSTGRES_PASSWORD)) fail(`Caso "${label}": el arranque escribió la contraseña de la base de datos.`);
  if (run.status !== status || !output.includes(printed) || (absent && output.includes(absent))) {
    fail(
      `Caso "${label}": se esperaba el código de salida ${status} y «${printed}»${absent ? `, sin «${absent}»` : ''}; ` +
        `terminó con ${run.status} y escribió:\n${output.trim().split('\n').slice(-30).join('\n')}`,
    );
  }
  log(`Caso "${label}": correcto.`);
}

/**
 * The start of the api image of the stack (api/docker-entrypoint.sh), each case in a container of its
 * own, on the database of the stack:
 *   - a command after the service name (`docker compose run --rm --no-deps api <command>`) runs in
 *     place of the start: neither migrations nor db-roles;
 *   - the migrations as the README runs them by hand (`sh docker-entrypoint.sh --migrate-only`), with
 *     the DIRECT_DATABASE_URL of docker-compose.yml and with only the DATABASE_URL of an older one:
 *     they run, and nothing else does; an option the start does not know stops it before anything;
 *   - with no URL at all, the start ends with what is missing and the API does not start;
 *   - a parameter of the pool that is not a whole number from 1 (connection_limit=diez in the URL, or
 *     a DB_POOL_TIMEOUT of -5 in the migrations by hand) stops the start before the migrations, with
 *     the parameter and its variable and without the password, and so does a DB_CONNECTION_LIMIT=diez
 *     with a DATABASE_URL of the owner besides it, and a connection_limit=diez in a DATABASE_URL of
 *     the owner, alone or besides the DIRECT_DATABASE_URL of docker-compose.yml;
 *   - only DATABASE_URL, of the owner of the tables (an installation from before the two URLs), with
 *     pool_timeout=0: the API starts as the owner, with the warning;
 *   - DATABASE_URL with a role of its own: the start creates it with that password and the API
 *     connects as it; with another password in the URL, the start refuses, through the network of
 *     the stack, where PostgreSQL checks passwords;
 *   - APP_DB_USER and an APP_DB_PASSWORD with characters of every kind SASLprep leaves as they are:
 *     the API connects as that role with that password, and its process does not keep APP_DB_PASSWORD;
 * and last, a restart of the api service of the stack, which finds its role made and connects as it.
 * Then drops the roles of the cases.
 */
async function entrypointCheck() {
  const values = existingStack();
  const ownerUrl = `postgresql://${DB_USER}:${values.POSTGRES_PASSWORD}@db:5432/${DB_NAME}?schema=public`;
  const ownPassword = secret(12);
  const ownUrl = (password) => `postgresql://${ENTRY_ROLES.own}:${password}@db:5432/${DB_NAME}?schema=public`;
  // At least 32 characters: the stack runs with NODE_ENV=production, where db-roles refuses a shorter one.
  const managedPassword = `p@ss:w/rd#%25?&= ñ ${secret(8)}`;
  try {
    const own = runApi(values, ['node', '-e', `console.log(${JSON.stringify(OWN_COMMAND_MARK)})`]);
    if (own.status !== 0 || own.stdout.trim() !== OWN_COMMAND_MARK) fail(`Caso "orden propia": no corrió la orden dada (código ${own.status}):\n${`${own.stdout}${own.stderr}`.trim()}`);
    log('Caso "orden propia": correcto.');

    // With the URL of docker-compose.yml, and with only the DATABASE_URL of the owner, as an older
    // docker-compose.yml of an installation gives it: neither prepares the role nor starts the API.
    const migrateOnly = ['sh', 'docker-entrypoint.sh', '--migrate-only'];
    expectRun(values, 'migraciones del README', migrateOnly, {}, 0, 'No pending migrations to apply', '[db-roles]');
    expectRun(values, 'migraciones del README con solo DATABASE_URL', migrateOnly, { DIRECT_DATABASE_URL: '', DATABASE_URL: ownerUrl }, 0, 'No pending migrations to apply', '[db-roles]');
    expectRun(values, 'opción desconocida', ['sh', 'docker-entrypoint.sh', '--migrar'], {}, 1, '[arranque] Opción no reconocida: --migrar.', 'Prisma schema loaded');
    expectRun(values, 'sin URL', [], { DIRECT_DATABASE_URL: '', DATABASE_URL: '' }, 1, '[arranque] Falta DIRECT_DATABASE_URL (o DATABASE_URL)');
    // A pool parameter Prisma cannot read stops the start before the migrations, which would stop with
    // a P1013 that names neither the parameter nor its variable. The second as an installation gets it:
    // DB_POOL_TIMEOUT, which Docker Compose writes into the DIRECT_DATABASE_URL of docker-compose.yml.
    expectRun(
      values,
      'connection_limit que no es un número',
      [],
      { DIRECT_DATABASE_URL: `${ownerUrl}&connection_limit=diez` },
      1,
      '[db-roles] ERROR: connection_limit de DIRECT_DATABASE_URL («diez») no sirve: tiene que ser un número entero desde 1. En docker-compose.yml sale de DB_CONNECTION_LIMIT.',
      'Prisma schema loaded',
    );
    expectRun(
      values,
      'DB_POOL_TIMEOUT negativo, en las migraciones del README',
      migrateOnly,
      { DB_POOL_TIMEOUT: '-5' },
      1,
      '[db-roles] ERROR: pool_timeout de DIRECT_DATABASE_URL («-5») no sirve: tiene que ser un número entero desde 1. En docker-compose.yml sale de DB_POOL_TIMEOUT.',
      'Prisma schema loaded',
    );
    // The same with a DATABASE_URL of the owner besides it, as a docker-compose.override.yml adds one:
    // `migrate deploy` still connects through the DIRECT_DATABASE_URL of docker-compose.yml.
    expectRun(
      values,
      'DB_CONNECTION_LIMIT que no es un número, con la DATABASE_URL del dueño',
      [],
      { DATABASE_URL: ownerUrl, DB_CONNECTION_LIMIT: 'diez' },
      1,
      '[db-roles] ERROR: connection_limit de DIRECT_DATABASE_URL («diez») no sirve: tiene que ser un número entero desde 1. En docker-compose.yml sale de DB_CONNECTION_LIMIT.',
      'Prisma schema loaded',
    );
    // In a DATABASE_URL of the owner, a value Prisma cannot read, with which that installation never
    // started, alone (the migrations by hand) and besides the DIRECT_DATABASE_URL of docker-compose.yml.
    const ownerNotANumber = '[db-roles] ERROR: connection_limit de DATABASE_URL («diez») no sirve: tiene que ser un número entero desde 1.';
    expectRun(
      values,
      'connection_limit que no es un número en la DATABASE_URL del dueño, en las migraciones del README',
      migrateOnly,
      { DIRECT_DATABASE_URL: '', DATABASE_URL: `${ownerUrl}&connection_limit=diez` },
      1,
      ownerNotANumber,
      'Prisma schema loaded',
    );
    expectRun(
      values,
      'connection_limit que no es un número en la DATABASE_URL del dueño, con DIRECT_DATABASE_URL',
      [],
      { DATABASE_URL: `${ownerUrl}&connection_limit=diez` },
      1,
      ownerNotANumber,
      'Prisma schema loaded',
    );

    // With pool_timeout=0, which Prisma takes (no limit) and db-roles refuses in a URL it makes: an
    // installation from before db-roles may have it, and must still start.
    await startedApi(
      values,
      'antigua',
      { DIRECT_DATABASE_URL: '', DATABASE_URL: `${ownerUrl}&pool_timeout=0` },
      DB_USER,
      `AVISO: DATABASE_URL usa el usuario dueño de las tablas («${DB_USER}»)`,
    );
    log('Caso "solo DATABASE_URL del dueño": correcto.');
    await startedApi(values, 'propia', { DATABASE_URL: ownUrl(ownPassword) }, ENTRY_ROLES.own, `Rol «${ENTRY_ROLES.own}»: creado, contraseña aplicada (la de DATABASE_URL).`);
    log('Caso "DATABASE_URL con un rol propio": correcto.');
    expectRun(values, 'otra contraseña en DATABASE_URL', [], { DATABASE_URL: ownUrl(secret(12)) }, 1, `La API no podría conectarse como «${ENTRY_ROLES.own}»`);
    await startedApi(
      values,
      'gestionada',
      { APP_DB_USER: ENTRY_ROLES.managed, APP_DB_PASSWORD: managedPassword },
      ENTRY_ROLES.managed,
      `Rol «${ENTRY_ROLES.managed}»: creado, contraseña aplicada (la de APP_DB_PASSWORD).`,
    );
    log('Caso "APP_DB_USER y APP_DB_PASSWORD": correcto.');

    log('Reiniciando el api de la pila…');
    composeOk(['restart', 'api'], values, { input: '' });
    if (!(await waitForApi(Number(values.WEB_PORT)))) fail('El API de la pila no volvió después de reiniciarlo.');
    await checkApiRole(values);
  } finally {
    psqlQuery(values, `SELECT format('DROP OWNED BY %I; DROP ROLE %I', rolname, rolname) FROM pg_roles WHERE rolname IN (:'own', :'managed') \\gexec`, { variables: ENTRY_ROLES });
  }
  log('El arranque del api se comporta como debe en todos los casos.');
}

const [command, ...rest] = process.argv.slice(2);
try {
  adoptLegacyFiles();
  if (command === 'up') await up(rest);
  else if (command === 'down') down();
  else if (command === 'logs') logs();
  else if (command === 'upgrade') await upgrade(rest);
  else if (command === 'psql') psql(rest);
  else if (command === 'backup-check') backupCheck();
  else if (command === 'entrypoint-check') await entrypointCheck();
  else fail('Uso: node scripts/stack.mjs up|down|logs|upgrade|psql|backup-check|entrypoint-check');
} catch (error) {
  if (!(error instanceof StackError)) throw error;
  console.error(`\n[stack] ${error.message}`);
  process.exit(1);
}
