// Rebuilds the fixture of the upgrade tests, e2e/fixtures/v1/: a backup of an installation of the
// v1 (the tag v1.0.0) full of invented data, laid out as the backup service of that version leaves
// one (backup/backup.sh), plus what the tests need to check it after an upgrade:
//
//   soporte-v1.dump   the database, pg_dump --format=custom --no-owner, as backup.sh takes it
//   adjuntos/         the attachments, one file per attachment under its stored name, as backup.sh copies them
//   fixture.json      the tag and commit it came from, the test secrets (APP_SECRET, passwords),
//                     the counts and codes the upgrade must keep, the variants of the data and
//                     what each variant does to them
//
//   node scripts/fixture-v1.mjs                (npm run fixture:v1)
//   node scripts/fixture-v1.mjs --variants     (npm run fixture:v1 -- --variants)
//
// --variants only writes the variants again, and what each one does, into the fixture.json there is:
// it tries them on the dump next to it, restored in a throwaway postgres container, and keeps the
// dump, the attachments and the rest of fixture.json as they are. For a change of a variant that
// needs no new data: a whole run makes a new dump, with new secrets and new names for the files.
// FIXTURE_V1_PROJECT names the Docker Compose project of a whole run (by default
// support-fixture-v1), and that container (<project>-variants).
//
// What it does, in order:
//   1. Checks out the tag v1.0.0 in a temporary git worktree, in the temp folder of the system and
//      never inside the repository. It never creates or moves a tag: the owner of the project tags.
//   2. Builds and starts db, api and web of THAT checkout, as scripts/stack.mjs does with the
//      current one: Docker Compose project "support-fixture-v1", 127.0.0.1:4331, random secrets in
//      a throwaway env file next to the worktree.
//   3. Fills it through the HTTP API of the v1, logged in as the users it creates, so every row is
//      one the v1 itself wrote. Plain SQL only for what no screen of the v1 can do.
//   4. Takes the dump, checks that it restores into another database with the same counts, and
//      copies the attachments.
//   5. Replaces e2e/fixtures/v1 with what it made.
//   6. Removes the stack (down -v --rmi local), the worktree and the temp folder, also when a step
//      failed. A run cut short (Ctrl+C) leaves them: the next run removes them first.
//
// Only invented data, here and in any change to this script: no real people, companies or cases.
// The fixture is never made from a copy of a real database (CONTRIBUTING).
//
// In Node and not in a shell script, like stack.mjs: it runs the same in PowerShell, Git Bash and Linux.
import { spawnSync } from 'node:child_process';
import { createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const e2eDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = resolve(e2eDir, '..');
const fixtureDir = join(e2eDir, 'fixtures', 'v1');

const TAG = 'v1.0.0';
const PROJECT = process.env.FIXTURE_V1_PROJECT?.trim() || 'support-fixture-v1';
const PORT = Number(process.env.FIXTURE_V1_PORT) || 4331;
/** The real installation. Nothing here may ever touch it. */
const REAL_PROJECT = 'support-tickets';
const REAL_PORT = 4300;
/** Never `backup`: it writes into the backups folder of the real installation. */
const SERVICES = ['db', 'api', 'web'];
/** Folders of the system's temp folder this script makes: one per run, removed at its end. */
const TEMP_PREFIX = 'soporte-fixture-v1-';
/** The first build of the v1 images takes a while; this is only the wait for the API once they are up. */
const READY_TIMEOUT_MS = Number(process.env.E2E_STACK_TIMEOUT_MS) || 180_000;
/** User and database of the db service in docker-compose.yml. */
const DB_USER = 'support';
const DB_NAME = 'support';
/** Scratch database, in the same container, where the dump is restored to check it. */
const RESTORE_CHECK_DB = 'fixture_restore_check';
/** Scratch database where each variant is tried, on a copy of the dump restored for it alone. */
const VARIANT_CHECK_DB = 'fixture_variant_check';
const DUMP_FILE = 'soporte-v1.dump';
const ATTACHMENTS_DIR = 'adjuntos';
/** Options of pg_dump, the same as backup/backup.sh: the fixture is a backup like the ones a v1 installation keeps. */
const DUMP_OPTIONS = ['--format=custom', '--no-owner'];
/** Over this the fixture stops being small; the script warns. */
const SIZE_BUDGET_BYTES = 1024 * 1024;

class FixtureError extends Error {}

function fail(message) {
  throw new FixtureError(message);
}

function log(message) {
  console.log(`[fixture] ${message}`);
}

const secret = (bytes) => randomBytes(bytes).toString('hex');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const code = (id) => `SOP-${String(id).padStart(5, '0')}`;

// ---------------------------------------------------------------------------------------------
// Invented data. Names that are evidently made up: no real person, company or team.
// ---------------------------------------------------------------------------------------------

/** The users besides the admin of the .env and the assistant of the MCP (both made by the v1 at start-up). */
const PEOPLE = {
  // A second active administrator: with it, the variant "env-admin-inactive" still leaves the
  // installation with an administrator, the case where the v2 seed must not touch the admin of the .env.
  rosa: { username: 'rosa.prueba', name: 'Rosa Prueba', role: 'ADMIN' },
  tomas: { username: 'tomas.ejemplo', name: 'Tomás Ejemplo', role: 'AGENT' },
  ines: { username: 'ines.muestra', name: 'Inés Muestra', role: 'AGENT' },
  // Registers a case, then is deactivated.
  bruno: { username: 'bruno.demo', name: 'Bruno Demo', role: 'AGENT', deactivate: true },
  // An administrator who registers a case, then is deactivated.
  olga: { username: 'olga.antigua', name: 'Olga Antigua', role: 'ADMIN', deactivate: true },
  // Active, without a password: only SQL can leave a user so in the v1 (old rows had none).
  sinClave: { username: 'sin.clave', name: 'Usuario Sin Clave', role: 'AGENT', noPassword: true },
};

const COMPANY = {
  ferreteria: 'Ferretería Inventada',
  panaderia: 'Panadería de Prueba',
  optica: 'Óptica Imaginaria',
  nandu: 'Ñandú Ficticio Cía. Ltda.',
  // Inactive once its cases are registered.
  zapateria: 'Zapatería Ejemplo',
  // Inactive, without cases.
  lavanderia: 'Lavandería Demo',
};

const ASSIGNEE = {
  carla: 'Carla Ficticia',
  diego: 'Diego Inventado',
  elena: 'Elena Simulada',
  // Inactive once it has cases.
  fabian: 'Fabián Supuesto',
};

const SUPPORT_TYPE = {
  error: { name: 'Error del sistema', color: '#d64545' },
  capacitacion: { name: 'Capacitación', color: '#2f80ed' },
  configuracion: { name: 'Configuración', color: '#27ae60' },
  // Inactive once it is on cases.
  mejora: { name: 'Mejora solicitada', color: '#9b51e0' },
};

/** Changed from the defaults of the v1 (4, 8, 24 and 72 h). */
const SLA = [
  { priority: 'CRITICAL', hours: 2 },
  { priority: 'HIGH', hours: 6 },
  { priority: 'MEDIUM', hours: 20 },
  { priority: 'LOW', hours: 96 },
];

/** Changed from the defaults of the v1 (48 h and 0 days). */
const REMINDERS = { staleHours: 36, promiseSoonDays: 2 };

/**
 * Two providers, one active. The keys are fake and the server of the second one is under
 * `.invalid`, a domain that never resolves: saving a configuration calls no provider, and nothing
 * the upgrade tests do with these may reach one either.
 */
const AI_CONFIGS = [
  { provider: 'anthropic', apiKey: 'clave-falsa-fixture-v1-anthropic-0001', baseUrl: null, model: 'modelo-ficticio-1', active: true },
  { provider: 'compatible', apiKey: 'clave-falsa-fixture-v1-compatible-0002', baseUrl: 'http://ia-ficticia.invalid/v1', model: 'modelo-local-ficticio', active: false },
];

// ---------------------------------------------------------------------------------------------
// Tiny files, made here: a PNG for the logo and the attachments, a PDF and a text file.
// ---------------------------------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A valid RGB PNG of `size` × `size`, in two colours: a square of `front` in the middle of `back`. */
function png(size, back, front) {
  const row = 1 + size * 3;
  const raw = Buffer.alloc(row * size);
  for (let y = 0; y < size; y++) {
    // Filter type 0 (none) at the start of each row.
    raw[y * row] = 0;
    for (let x = 0; x < size; x++) {
      const inside = x >= size / 4 && x < (size * 3) / 4 && y >= size / 4 && y < (size * 3) / 4;
      const [r, g, b] = inside ? front : back;
      raw.set([r, g, b], y * row + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  // Bit depth 8, colour type 2 (RGB), compression, filter and interlace 0.
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A one-page PDF with a line of text, its cross-reference table computed so that readers accept it. */
function pdf(line) {
  const content = `BT /F1 14 Tf 24 90 Td (${line}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let text = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  text += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // ASCII only, so a character is a byte and the offsets above are byte offsets.
  return Buffer.from(text, 'latin1');
}

const LOGO = png(32, [37, 99, 235], [255, 255, 255]);

/** Each attachment once, by the name it is uploaded with. The two "captura.png" go to different cases. */
const FILES = {
  captura1: { filename: 'captura.png', mime: 'image/png', data: png(16, [220, 38, 38], [255, 255, 255]) },
  detalle: {
    filename: 'detalle del error ñ.txt',
    mime: 'text/plain',
    data: Buffer.from('Detalle del error, inventado para el fixture de la v1.\nLínea 2: acentuación, eñe y un símbolo ✓.\n', 'utf8'),
  },
  informe: { filename: 'informe ficticio.pdf', mime: 'application/pdf', data: pdf('Informe ficticio del fixture v1') },
  captura2: { filename: 'captura.png', mime: 'image/png', data: png(16, [22, 163, 74], [0, 0, 0]) },
  // On cases that are deleted: the API removes their files, and the fixture must not have them.
  borrador: { filename: 'borrador.txt', mime: 'text/plain', data: Buffer.from('Borrador que se elimina con su caso.\n', 'utf8') },
  temporal: { filename: 'temporal.png', mime: 'image/png', data: png(8, [0, 0, 0], [250, 204, 21]) },
};

// ---------------------------------------------------------------------------------------------
// Git and Docker.
// ---------------------------------------------------------------------------------------------

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { maxBuffer: 256 * 1024 * 1024, ...options });
  if (result.error) fail(`No se pudo ejecutar ${command}: ${result.error.message}`);
  return result;
}

function git(args, { allowFailure = false } = {}) {
  const result = run('git', ['-C', repoDir, ...args], { encoding: 'utf8' });
  if (result.status !== 0 && !allowFailure) fail(`git ${args.join(' ')} falló:\n${result.stderr.trim()}`);
  return result;
}

/** The commit the tag points to. The tag must exist: this script never creates or moves one. */
function tagCommit() {
  if (git(['rev-parse', '--verify', '--quiet', `refs/tags/${TAG}`], { allowFailure: true }).status !== 0) {
    fail(`No existe el tag ${TAG} en este repositorio. Lo crea el dueño del proyecto (fase 0); este script nunca crea ni mueve tags.`);
  }
  return git(['rev-parse', `${TAG}^{commit}`]).stdout.trim();
}

/**
 * The tag, checked out with the line ends of the repository (LF) whatever `core.autocrlf` says:
 * the images are built from exactly the files of the tag, as on the Linux runners of the CI, and
 * the checksums Prisma keeps of each migration in `_prisma_migrations` are those of these files.
 */
function addWorktree(path) {
  git(['-c', 'core.autocrlf=false', 'worktree', 'add', '--detach', path, TAG]);
}

/** Worktrees of earlier runs that were cut short: only the ones in the temp folder made by this script. */
function removeStaleWorktrees() {
  const temp = resolve(tmpdir());
  const paths = git(['worktree', 'list', '--porcelain'])
    .stdout.split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => resolve(line.slice('worktree '.length)));
  for (const path of paths) {
    const parent = dirname(path);
    if (dirname(parent) !== temp || !basename(parent).startsWith(TEMP_PREFIX)) continue;
    log(`Eliminando el worktree de una ejecución anterior que no terminó: ${path}`);
    git(['worktree', 'remove', '--force', path], { allowFailure: true });
    rmSync(parent, { recursive: true, force: true });
  }
  git(['worktree', 'prune']);
}

function checkTarget() {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(PROJECT)) fail(`Nombre de proyecto no válido: "${PROJECT}".`);
  if (PROJECT === REAL_PROJECT) fail(`"${REAL_PROJECT}" es el proyecto de la instalación real.`);
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) fail(`Puerto no válido: "${PORT}".`);
  if (PORT === REAL_PORT) fail(`El puerto ${REAL_PORT} es el de la instalación real. El fixture usa otro (por defecto 4331).`);
}

/** Everything one run makes, in one folder of the system's temp folder: worktree, env file and the fixture before it is moved into place. */
function newRun() {
  const base = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  return { base, worktree: join(base, 'v1'), envFile: join(base, 'stack.env'), staging: join(base, 'fixture') };
}

function newEnv() {
  return {
    // Hexadecimal: the database password goes inside a connection URL.
    POSTGRES_PASSWORD: secret(24),
    JWT_SECRET: secret(32),
    // Throwaway, and written to fixture.json: the upgrade tests decrypt the AI keys with it.
    APP_SECRET: secret(32),
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: secret(12),
    ADMIN_NAME: 'Administrador Fixture',
    // With a password the v1 makes the assistant user at start-up, as an installation that uses the MCP server.
    MCP_USERNAME: 'claude',
    MCP_NAME: 'Claude',
    MCP_PASSWORD: secret(12),
    // As in stack.mjs: every request comes from one address, as one of a few users.
    LOGIN_RATE_LIMIT: '1000',
    API_RATE_LIMIT: '100000',
    WEB_PORT: String(PORT),
    TZ: 'America/Guayaquil',
  };
}

function writeEnvFile(file, values) {
  const lines = [
    '# Written by e2e/scripts/fixture-v1.mjs for the throwaway stack of the v1 it builds the fixture from.',
    `# Docker Compose project: ${PROJECT}. Removed at the end of the run. Not the .env of an installation.`,
    ...Object.entries(values).map(([key, value]) => `${key}=${value}`),
    '',
  ];
  writeFileSync(file, lines.join('\n'), { mode: 0o600 });
}

/**
 * The variables of the shell would win over the env file in Compose: the ones the file sets,
 * and the ones that choose another project or other files, are left out of what Compose sees.
 */
function composeEnv(values) {
  const env = { ...process.env };
  for (const key of [...Object.keys(values), 'COMPOSE_PROJECT_NAME', 'COMPOSE_FILE', 'COMPOSE_PROFILES', 'BACKUP_DIR']) delete env[key];
  return env;
}

/**
 * Docker Compose on the files of the v1 worktree, always with `-p`: the docker-compose.yml of the
 * repository names the project of the real installation, and only `-p` takes its place.
 */
function makeCompose({ worktree, envFile }, values) {
  const files = [join(worktree, 'docker-compose.yml'), join(worktree, 'e2e', 'docker-compose.e2e.yml')];
  for (const file of files) if (!existsSync(file)) fail(`El tag ${TAG} no tiene ${file}.`);
  return (args, { capture = false, input, binary = false } = {}) => {
    const fullArgs = ['compose', '-p', PROJECT, '--env-file', envFile, ...files.flatMap((file) => ['-f', file]), ...args];
    const piped = capture || input !== undefined;
    return run('docker', fullArgs, {
      cwd: worktree,
      env: composeEnv(values),
      input,
      stdio: [input !== undefined ? 'pipe' : 'ignore', piped ? 'pipe' : 'inherit', piped ? 'pipe' : 'inherit'],
      encoding: binary ? 'buffer' : 'utf8',
    });
  };
}

function docker(args) {
  return run('docker', args, { encoding: 'utf8' }).stdout.trim();
}

function leftovers() {
  const label = `label=com.docker.compose.project=${PROJECT}`;
  return {
    containers: docker(['ps', '-a', '--filter', label, '--format', '{{.Names}}']),
    volumes: docker(['volume', 'ls', '--filter', label, '--format', '{{.Name}}']),
    networks: docker(['network', 'ls', '--filter', label, '--format', '{{.Name}}']),
    images: [docker(['images', '--filter', label, '--format', '{{.Repository}}:{{.Tag}}']), docker(['images', '--filter', `reference=${PROJECT}-*`, '--format', '{{.Repository}}:{{.Tag}}'])]
      .filter(Boolean)
      .join('\n'),
  };
}

/** Removes the stack of this project: containers, volumes, network and the images it built. Never another project. */
function removeStack(compose) {
  const result = compose(['down', '-v', '--rmi', 'local', '--remove-orphans']);
  if (result.status !== 0) return false;
  const left = Object.entries(leftovers()).filter(([, names]) => names);
  if (left.length) {
    console.error(`[fixture] Quedó algo del proyecto "${PROJECT}":\n${left.map(([kind, names]) => `  ${kind}: ${names.replace(/\n/g, ', ')}`).join('\n')}`);
    return false;
  }
  return true;
}

/** Runs SQL in the db container, from stdin; answers what psql printed (unaligned, without headers or command tags). */
function makePsql(compose) {
  return (sql, database = DB_NAME) => {
    const args = ['exec', '-T', 'db', 'psql', '-U', DB_USER, '-d', database, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-f', '-'];
    const result = compose(args, { input: sql });
    if (result.status !== 0) fail(`psql falló en la base "${database}":\n${result.stderr.trim()}\nSQL:\n${sql}`);
    return result.stdout.trim();
  };
}

/** What `GET /api/health` answers while the API is up and reaches its database. */
const HEALTHY = JSON.stringify({ status: 'ok', database: 'ok' });

async function waitForApi() {
  // Through nginx, as the requests that fill the stack go.
  const url = `http://127.0.0.1:${PORT}/api/health`;
  const started = Date.now();
  let last = '';
  while (Date.now() - started < READY_TIMEOUT_MS) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (response.ok && (await response.text()) === HEALTHY) {
        log(`La v1 responde en http://127.0.0.1:${PORT} (${Math.round((Date.now() - started) / 1000)} s esperando al API).`);
        return;
      }
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((done) => setTimeout(done, 1000));
  }
  fail(`El API de la v1 no respondió en ${READY_TIMEOUT_MS / 1000} s (último intento: ${last}).`);
}

// ---------------------------------------------------------------------------------------------
// The HTTP API of the v1.
// ---------------------------------------------------------------------------------------------

async function request(token, method, path, body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetch(`http://127.0.0.1:${PORT}/api/${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  if (!response.ok) fail(`${method} /api/${path} respondió ${response.status}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
}

/** A session of one user: what it sends goes with its token, so the v1 writes that user in the history. */
async function login(username, password) {
  const { token } = await request(null, 'POST', 'auth/login', { username, password });
  return {
    get: (path) => request(token, 'GET', path),
    post: (path, body) => request(token, 'POST', path, body),
    put: (path, body) => request(token, 'PUT', path, body),
    patch: (path, body) => request(token, 'PATCH', path, body),
    delete: (path) => request(token, 'DELETE', path),
  };
}

function form(field, files) {
  const data = new FormData();
  for (const file of files) data.append(field, new Blob([file.data], { type: file.mime }), file.filename);
  return data;
}

// ---------------------------------------------------------------------------------------------
// The data.
// ---------------------------------------------------------------------------------------------

/**
 * Fills the v1 the way a team would have: settings changed from their defaults, users of every
 * kind, catalogs with entries that were later deactivated, cases written by several people with
 * notes, history, attachments and a timer left running, and a few cases deleted. Answers what the
 * fixture must record that the database alone does not say: the passwords and the uploaded files.
 */
async function seed(env, psql) {
  const admin = await login(env.ADMIN_USERNAME, env.ADMIN_PASSWORD);

  log('Configuración: SLA, recordatorios, logo e IA.');
  await admin.put('sla', { items: SLA });
  await admin.put('settings/reminders', REMINDERS);
  await admin.put('branding/logo', form('file', [{ filename: 'logo.png', mime: 'image/png', data: LOGO }]));
  for (const { provider, apiKey, baseUrl, model, active } of AI_CONFIGS) {
    await admin.put(`ai/config/${provider}`, { apiKey, model, active, ...(baseUrl ? { baseUrl } : {}) });
  }

  log('Usuarios.');
  const users = {};
  for (const [key, person] of Object.entries(PEOPLE)) {
    const password = secret(12);
    const { id } = await admin.post('users', { username: person.username, name: person.name, password, role: person.role });
    users[key] = { ...person, id, password: person.noPassword ? null : password };
  }
  const as = {
    admin,
    assistant: await login(env.MCP_USERNAME, env.MCP_PASSWORD),
    rosa: await login(users.rosa.username, users.rosa.password),
    tomas: await login(users.tomas.username, users.tomas.password),
    ines: await login(users.ines.username, users.ines.password),
    bruno: await login(users.bruno.username, users.bruno.password),
    olga: await login(users.olga.username, users.olga.password),
  };

  log('Catálogos: empresas, responsables, tipos de soporte y módulos.');
  const company = {};
  for (const [key, name] of Object.entries(COMPANY)) company[key] = (await admin.post('companies', { name })).id;
  const person = {};
  for (const [key, name] of Object.entries(ASSIGNEE)) person[key] = (await admin.post('assignees', { name })).id;
  const type = {};
  for (const [key, { name, color }] of Object.entries(SUPPORT_TYPE)) type[key] = (await admin.post('support-types', { name, color })).id;
  // The 19 main modules the v1 seeds on its first start, and submodules under them: two called
  // "Facturas" under different parents, and a "Reportes" under Inventario besides the main "Reportes".
  const seededModules = await admin.get('modules?all=1');
  const main = (name) => seededModules.find((m) => m.parentId === null && m.name === name)?.id ?? fail(`La v1 no sembró el módulo "${name}".`);
  const sub = {
    ventasFacturas: (await admin.post('modules', { name: 'Facturas', parentId: main('Ventas') })).id,
    comprasFacturas: (await admin.post('modules', { name: 'Facturas', parentId: main('Compras') })).id,
    inventarioReportes: (await admin.post('modules', { name: 'Reportes', parentId: main('Inventario') })).id,
    ventasNotas: (await admin.post('modules', { name: 'Notas de crédito', parentId: main('Ventas') })).id,
  };

  log('Casos, observaciones, historial, adjuntos y temporizadores.');
  const uploaded = [];
  const upload = async (session, ticketId, files) => {
    const detail = await session.post(`tickets/${ticketId}/attachments`, form('files', files));
    for (const file of files) {
      // The name goes through multipart and back: it must arrive as it was sent, accents included.
      if (!detail.attachments.some((a) => a.filename === file.filename)) fail(`El adjunto "${file.filename}" no quedó con su nombre en ${code(ticketId)}.`);
      uploaded.push({ ticketId, filename: file.filename, mime: file.mime, size: file.data.length, sha256: sha256(file.data) });
    }
  };
  const create = async (session, input) => (await session.post('tickets', input)).id;

  const c1 = await create(as.admin, {
    date: '2026-11-02',
    time: '09:15',
    companyId: company.ferreteria,
    description: 'No se puede emitir una factura con descuento por línea.',
    status: 'PENDING',
    priority: 'HIGH',
    moduleId: sub.ventasFacturas,
    assigneeIds: [person.carla, person.diego],
    supportTypeIds: [type.error, type.configuracion],
    promisedDate: '2026-12-15',
    estimatedMinutes: 90,
    note: 'Primera observación, escrita al registrar el caso.',
  });
  await as.tomas.post(`tickets/${c1}/notes`, { text: 'El cliente envió una captura del mensaje de error.' });
  await upload(as.tomas, c1, [FILES.captura1, FILES.detalle]);
  await as.rosa.patch(`tickets/${c1}`, { status: 'UNRESOLVED', priority: 'CRITICAL' });
  await as.assistant.post(`tickets/${c1}/notes`, { text: 'Nota del asistente: el error se repite con cualquier descuento mayor al 10 %.' });

  const c2 = await create(as.tomas, {
    date: '2026-11-03',
    companyId: company.panaderia,
    description: 'Consulta sobre cómo anular un comprobante emitido.',
    status: 'RESOLVED',
    moduleId: sub.comprasFacturas,
    assigneeIds: [person.elena],
    supportTypeIds: [type.capacitacion],
    spentMinutes: 25,
  });
  // The v1 takes the reply for the client only on an edit, not when the case is registered.
  await as.tomas.patch(`tickets/${c2}`, { customerReply: 'Le explicamos el procedimiento paso a paso; el comprobante quedó anulado.' });

  // Deleted below: a gap in the numbering.
  const c3 = await create(as.admin, { companyId: company.optica, description: 'Caso registrado por error: se elimina y deja un hueco en la numeración.' });

  const c4 = await create(as.ines, {
    date: '2026-11-05',
    companyId: company.nandu,
    description: 'El inventario no cuadra después de una transferencia entre bodegas.',
    priority: 'MEDIUM',
    moduleId: sub.inventarioReportes,
    assigneeIds: [person.carla, person.elena, person.fabian],
    supportTypeIds: [type.error, type.mejora],
    estimatedMinutes: 120,
  });
  await as.ines.post(`tickets/${c4}/notes`, { text: 'Se revisaron las transferencias de la semana.' });
  await as.admin.post(`tickets/${c4}/notes`, { text: 'Pendiente de confirmar con el cliente el saldo inicial.' });
  await upload(as.ines, c4, [FILES.informe]);
  // Left running: the fixture keeps a timer in progress.
  await as.ines.post(`tickets/${c4}/timer/start`);

  const c5 = await create(as.bruno, {
    date: '2026-11-06',
    companyId: company.zapateria,
    description: 'Solicita un reporte de ventas por vendedor.',
    priority: 'LOW',
    moduleId: main('Reportes'),
    assigneeIds: [person.diego],
    supportTypeIds: [type.mejora],
  });
  await as.admin.patch(`tickets/${c5}`, { archived: true });

  const c6 = await create(as.admin, {
    date: '2026-11-10',
    time: '14:05',
    companyId: company.ferreteria,
    description: 'Error al imprimir una nota de crédito con varias páginas.',
    moduleId: sub.ventasNotas,
    assigneeIds: [person.carla],
    supportTypeIds: [type.error],
  });
  await as.admin.post(`tickets/${c6}/timer/start`);
  await as.admin.post(`tickets/${c6}/timer/stop`);
  await as.tomas.patch(`tickets/${c6}`, { assigneeIds: [person.carla, person.diego] });
  await as.rosa.patch(`tickets/${c6}`, { promisedDate: '2026-12-18' });
  await as.admin.patch(`tickets/${c6}`, { moduleId: sub.ventasFacturas, estimatedMinutes: 45 });
  // A note written and removed: a gap in the ids of the notes too.
  const withNote = await as.admin.post(`tickets/${c6}/notes`, { text: 'Observación escrita por error.' });
  const wrongNote = withNote.notes.find((n) => n.text === 'Observación escrita por error.') ?? fail(`No se encontró la observación recién escrita en ${code(c6)}.`);
  await as.admin.delete(`tickets/${c6}/notes/${wrongNote.id}`);

  // Deleted below, with its attachment.
  const c7 = await create(as.tomas, { companyId: company.panaderia, description: 'Borrador duplicado: se elimina junto con su adjunto.' });
  await upload(as.tomas, c7, [FILES.borrador]);

  const c8 = await create(as.assistant, {
    date: '2026-11-12',
    companyId: company.optica,
    description: 'Caso registrado por el asistente a partir de una captura: la pantalla de cobros queda en blanco.',
    priority: 'HIGH',
    assigneeIds: [person.elena],
    supportTypeIds: [type.error],
    aiGenerated: true,
    note: 'Registrado por el asistente; la captura la envió el cliente.',
  });
  await as.assistant.patch(`tickets/${c8}`, { status: 'UNRESOLVED' });

  const c9 = await create(as.olga, {
    date: '2026-11-13',
    time: '17:40',
    companyId: company.panaderia,
    description: 'La sesión se cierra sola cada pocos minutos.',
    status: 'UNRESOLVED',
    moduleId: main('Acceso y sesión'),
  });

  const c10 = await create(as.ines, {
    date: '2026-11-16',
    companyId: company.nandu,
    description: 'La importación de clientes desde Excel falla con columnas vacías.',
    moduleId: main('Cargas masivas (Excel)'),
    assigneeIds: [person.diego, person.elena],
    supportTypeIds: [type.configuracion, type.capacitacion],
  });
  await upload(as.ines, c10, [FILES.captura2]);
  await as.ines.patch(`tickets/${c10}`, { status: 'RESOLVED', customerReply: 'Corregimos la plantilla; las columnas vacías ya no detienen la importación.' });

  const c11 = await create(as.admin, {
    date: '2026-11-18',
    companyId: company.zapateria,
    description: 'Pedido de capacitación para el personal nuevo.',
    supportTypeIds: [type.capacitacion],
    archived: true,
  });

  // The last case, deleted: the sequence of the ids stays ahead of the highest id left.
  const c12 = await create(as.admin, { companyId: company.ferreteria, description: 'Último caso: se elimina para que la secuencia quede por delante del id más alto.' });
  await upload(as.admin, c12, [FILES.temporal]);

  const deletedTicketIds = [c3, c7, c12];
  for (const id of deletedTicketIds) await as.admin.delete(`tickets/${id}`);

  log('Preferencias de los usuarios.');
  await as.admin.put('preferences/tickets.columns', { value: { visible: ['code', 'date', 'company', 'description', 'status', 'priority', 'assignee', 'module', 'dueAt'] } });
  await as.admin.put('preferences/tickets.filters-open', { value: true });
  await as.tomas.put('preferences/tickets.filters-open', { value: false });
  // A key the web does not read, with an object whose keys are not in order: the column is `json`,
  // which keeps the text as it was sent, and the upgrade must keep it so.
  await as.ines.put('preferences/fixture.orden-claves', { value: { z: 1, a: [3, 1, 2], ñ: 'acentuación ✓' } });

  log('Entradas y usuarios desactivados.');
  await as.admin.patch(`companies/${company.zapateria}`, { active: false });
  await as.admin.patch(`companies/${company.lavanderia}`, { active: false });
  await as.admin.patch(`assignees/${person.fabian}`, { active: false });
  await as.admin.patch(`support-types/${type.mejora}`, { active: false });
  await as.admin.patch(`modules/${sub.ventasNotas}`, { active: false });
  await as.admin.patch(`modules/${main('Manufactura')}`, { active: false });
  for (const user of Object.values(users)) if (user.deactivate) await as.admin.patch(`users/${user.id}`, { active: false });

  log('Lo que solo se puede hacer con SQL: un usuario sin contraseña.');
  psql(`UPDATE "User" SET "passwordHash" = NULL WHERE "username" = '${users.sinClave.username}';`);

  const tickets = { c1, c2, c4, c5, c6, c8, c9, c10, c11 };
  return { users, uploaded, deletedTicketIds, runningTimerTicketIds: [c4], tickets };
}

// ---------------------------------------------------------------------------------------------
// What the fixture records, read back from the database the v1 wrote.
// ---------------------------------------------------------------------------------------------

function tableNames(psql, database = DB_NAME) {
  return psql(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;`, database).split(/\r?\n/).filter(Boolean);
}

/** Rows of each table of the schema, `_prisma_migrations` included. */
function tableCounts(psql, database = DB_NAME) {
  const tables = tableNames(psql, database);
  const pairs = tables.map((table) => `'${table}', (SELECT count(*) FROM "${table}")`).join(', ');
  return JSON.parse(psql(`SELECT json_build_object(${pairs});`, database));
}

const json = (psql, sql) => JSON.parse(psql(`SELECT coalesce(json_agg(row_to_json(t)), '[]'::json) FROM (${sql}) t;`));

/** The AI key as the v1 decrypts it (api/src/common/crypto.ts): checks that the APP_SECRET recorded is the one the rows were encrypted with. */
function decryptSecret(appSecret, stored) {
  const key = scryptSync(appSecret, 'support-tickets-ai-keys', 32);
  const [iv, tag, data] = stored.split('.').map((part) => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function collect(psql, env, seeded) {
  const counts = tableCounts(psql);
  const sequences = Object.fromEntries(
    json(psql, `SELECT sequencename AS name, last_value AS value FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename`).map((s) => [s.name, s.value]),
  );
  const ticketIds = json(psql, `SELECT id FROM "Ticket" ORDER BY id`).map((t) => t.id);
  const lastSequenceValue = sequences.Ticket_id_seq;
  if (!lastSequenceValue || lastSequenceValue <= Math.max(...ticketIds)) fail('La secuencia de los casos no quedó por delante del id más alto: el último caso debía estar borrado.');
  if (!seeded.deletedTicketIds.some((id) => id > Math.max(...ticketIds))) fail('El último caso registrado no quedó borrado.');

  const dbUsers = json(psql, `SELECT id, username, name, role, active, "passwordHash" IS NOT NULL AS "canLogin" FROM "User" ORDER BY id`);
  const passwords = new Map([
    [env.ADMIN_USERNAME, env.ADMIN_PASSWORD],
    [env.MCP_USERNAME, env.MCP_PASSWORD],
    ...Object.values(seeded.users).map((u) => [u.username, u.password]),
  ]);
  const users = dbUsers.map((u) => ({ ...u, password: u.canLogin ? (passwords.get(u.username) ?? fail(`Usuario inesperado: ${u.username}.`)) : null }));
  const workingAdmins = users.filter((u) => u.role === 'ADMIN' && u.active && u.canLogin).map((u) => u.username);
  if (!workingAdmins.includes(env.ADMIN_USERNAME) || workingAdmins.length < 2) fail(`Debía haber otro ADMIN activo además de "${env.ADMIN_USERNAME}"; hay: ${workingAdmins.join(', ')}.`);

  const attachments = json(psql, `SELECT id, "ticketId", filename, "storedName", mime, size FROM "Attachment" ORDER BY id`).map((a) => {
    const sent = seeded.uploaded.find((u) => u.ticketId === a.ticketId && u.filename === a.filename) ?? fail(`Adjunto inesperado: ${a.filename} en ${code(a.ticketId)}.`);
    if (sent.size !== a.size) fail(`El adjunto ${a.filename} de ${code(a.ticketId)} quedó con ${a.size} bytes; se subieron ${sent.size}.`);
    return { ...a, code: code(a.ticketId), sha256: sent.sha256 };
  });

  const ai = json(psql, `SELECT provider, "apiKeyEnc", "baseUrl", model, active FROM "AiProviderConfig" ORDER BY provider`).map((row) => {
    const sent = AI_CONFIGS.find((c) => c.provider === row.provider) ?? fail(`Proveedor de IA inesperado: ${row.provider}.`);
    if (!row.apiKeyEnc || decryptSecret(env.APP_SECRET, row.apiKeyEnc) !== sent.apiKey) fail(`La clave de IA de ${row.provider} no se descifra con el APP_SECRET de la pila.`);
    return { provider: row.provider, apiKey: sent.apiKey, baseUrl: row.baseUrl, model: row.model, active: row.active };
  });

  const logoRow = JSON.parse(psql(`SELECT value FROM "Setting" WHERE key = 'logo';`) || 'null') ?? fail('El logo no quedó guardado.');
  const logo = { mime: logoRow.mime, version: logoRow.version, bytes: LOGO.length, sha256: sha256(LOGO) };
  if (Buffer.from(logoRow.data, 'base64').compare(LOGO) !== 0) fail('El logo guardado no es el que se subió.');

  const named = (table) => json(psql, `SELECT name FROM "${table}" WHERE NOT active ORDER BY name`).map((r) => r.name);
  const fullName = `CASE WHEN p.id IS NULL THEN m.name ELSE p.name || ' > ' || m.name END`;
  const inactive = {
    users: users.filter((u) => !u.active).map((u) => u.username),
    companies: named('Company'),
    assignees: named('Assignee'),
    supportTypes: named('SupportType'),
    modules: json(psql, `SELECT ${fullName} AS name FROM "SystemModule" m LEFT JOIN "SystemModule" p ON p.id = m."parentId" WHERE NOT m.active ORDER BY 1`).map((r) => r.name),
  };
  const sameNameModules = json(
    psql,
    `SELECT m.name, json_agg(coalesce(p.name, '(principal)') ORDER BY p.name NULLS FIRST) AS parents
       FROM "SystemModule" m LEFT JOIN "SystemModule" p ON p.id = m."parentId"
      GROUP BY m.name HAVING count(*) > 1 ORDER BY m.name`,
  );

  const sla = Object.fromEntries(json(psql, `SELECT priority, hours FROM "SlaPolicy" ORDER BY priority`).map((r) => [r.priority, r.hours]));
  const settings = Object.fromEntries(json(psql, `SELECT key, value FROM "Setting" WHERE key <> 'logo' ORDER BY key`).map((r) => [r.key, r.value]));
  const preferences = json(psql, `SELECT u.username, p.key, p.value::text AS value FROM "UserPreference" p JOIN "User" u ON u.id = p."userId" ORDER BY u.username, p.key`);
  const migrations = json(psql, `SELECT migration_name AS name, finished_at IS NOT NULL AND rolled_back_at IS NULL AS applied FROM "_prisma_migrations" ORDER BY migration_name`);
  if (migrations.some((m) => !m.applied)) fail('La v1 dejó migraciones sin aplicar en _prisma_migrations.');
  const runningTimer = json(psql, `SELECT id FROM "Ticket" WHERE "timerStartedAt" IS NOT NULL ORDER BY id`).map((t) => code(t.id));
  const archived = json(psql, `SELECT id FROM "Ticket" WHERE "archivedAt" IS NOT NULL ORDER BY id`).map((t) => code(t.id));
  if (runningTimer.join() !== seeded.runningTimerTicketIds.map(code).join()) fail(`Temporizadores en marcha inesperados: ${runningTimer.join(', ')}.`);
  const serverVersion = psql('SHOW server_version;');

  return {
    counts,
    sequences,
    tickets: {
      codes: ticketIds.map(code),
      deletedCodes: seeded.deletedTicketIds.map(code),
      lastSequenceValue,
      nextCode: code(lastSequenceValue + 1),
      runningTimer,
      archived,
    },
    users,
    attachments,
    ai,
    logo,
    inactive,
    sameNameModules,
    sla,
    reminders: { staleHours: Number(settings['reminders.staleHours']), promiseSoonDays: Number(settings['reminders.promiseSoonDays']) },
    settingKeys: Object.keys(settings),
    preferences,
    migrations: migrations.map((m) => m.name),
    serverVersion,
  };
}

/**
 * Changes of the data the upgrade tests apply to the restored dump before the API of the new
 * version starts, instead of a dump of their own each: SQL for psql, with what each one is for
 * in its first line. `admin` is the admin of the .env, `other` the other active administrator.
 * Each one runs in a transaction of its own (stack.mjs runs it with `psql -1`): none has BEGIN or
 * COMMIT, nor anything that prints.
 */
function variants(admin, other) {
  return {
    'env-admin-inactive': `-- El admin del .env ("${admin}") desactivado; "${other}" sigue siendo un ADMIN activo con contraseña.\nUPDATE "User" SET "active" = false WHERE "username" = '${admin}';`,
    'env-admin-agent': `-- El admin del .env ("${admin}") es AGENT; "${other}" sigue siendo un ADMIN activo con contraseña.\nUPDATE "User" SET "role" = 'AGENT' WHERE "username" = '${admin}';`,
    'no-active-admin': `-- Ningún ADMIN activo: todos los administradores, el del .env ("${admin}") incluido, desactivados.\nUPDATE "User" SET "active" = false WHERE "role" = 'ADMIN';`,
    'many-cases': manyCases(MANY_CASES),
  };
}

/**
 * The cases the variant "many-cases" adds: thousands, so that the update of a large installation is
 * measured against the healthcheck of the api (docs/multi-tenant.md, 6.4). Not many more: the suite
 * "upgrade" reads every case before and after the update (upgrade-invariants.sql), some 2 s and 9 MB
 * of JSON with these.
 */
const MANY_CASES = 20_000;

/** Ticket.searchText and TicketNote.searchText as the v1 writes them (searchKey of api/src/common/labels.ts): NFD without its marks, lowercase, single spaces. */
const searchKeySql = (expression) => `btrim(regexp_replace(lower(regexp_replace(normalize(${expression}, NFD), '[\\u0300-\\u036f]', '', 'g')), '\\s+', ' ', 'g'))`;

/**
 * The variant "many-cases": `count` cases registered after the ones of the backup, each with the
 * next id of the sequence of the cases (nextval, as an insert takes it), with two notes, three
 * entries of history, one or two people in charge and a support type. Every value comes from the
 * number of the case and from the active entries of the catalogs, so that every run adds the same
 * rows, which fixture.json counts. Its dates go over the two years before the cases of the backup.
 * Users, attachments, archived cases and timers stay as they were: none of the new cases is
 * archived or has a timer running. Plain SQL in the tables of the v1.
 */
function manyCases(count) {
  return String.raw`-- Muchos casos: ${count} casos más, después de los del respaldo (con nextval, como un alta), con observaciones, historial, responsables y tipos de soporte; sin tocar usuarios, adjuntos, archivados ni temporizadores.
-- One row per new case, with its id and what the rows below take from the catalogs.
CREATE TEMP TABLE many_cases AS
WITH numbered AS (
  SELECT g, nextval(pg_get_serial_sequence('"Ticket"', 'id'))::int AS id
  FROM generate_series(1, ${count}) AS g
), catalogs AS (
  SELECT
    (SELECT array_agg(id ORDER BY id) FROM "Company" WHERE active) AS companies,
    (SELECT array_agg(id ORDER BY id) FROM "SystemModule" WHERE active) AS modules,
    (SELECT array_agg(id ORDER BY id) FROM "User" WHERE active) AS users,
    (SELECT array_agg(id ORDER BY id) FROM "Assignee" WHERE active) AS assignees,
    (SELECT array_agg(id ORDER BY id) FROM "SupportType" WHERE active) AS "supportTypes"
), picked AS (
  SELECT
    n.g,
    n.id,
    DATE '2024-11-01' + (n.g - 1) * 730 / ${count} AS date,
    CASE WHEN n.g % 3 = 0 THEN to_char(TIME '08:00' + (n.g % 600) * INTERVAL '1 minute', 'HH24:MI') END AS time,
    c.companies[1 + n.g % cardinality(c.companies)] AS "companyId",
    CASE WHEN n.g % 6 <> 0 THEN c.modules[1 + n.g % cardinality(c.modules)] END AS "moduleId",
    c.users[1 + n.g % cardinality(c.users)] AS "userId",
    c.users[1 + (n.g + 1) % cardinality(c.users)] AS "otherUserId",
    c.assignees[1 + n.g % cardinality(c.assignees)] AS "assigneeId",
    CASE WHEN n.g % 3 <> 0 AND cardinality(c.assignees) > 1 THEN c.assignees[1 + (n.g + 1) % cardinality(c.assignees)] END AS "otherAssigneeId",
    c."supportTypes"[1 + n.g % cardinality(c."supportTypes")] AS "supportTypeId",
    (ARRAY['RESOLVED', 'RESOLVED', 'RESOLVED', 'RESOLVED', 'RESOLVED', 'RESOLVED', 'RESOLVED', 'UNRESOLVED', 'PENDING', 'PENDING'])[1 + n.g % 10]::"TicketStatus" AS status,
    (ARRAY['LOW', 'MEDIUM', 'HIGH', 'CRITICAL', NULL])[1 + n.g % 5]::"Priority" AS priority,
    format('Caso de volumen %s: %s', n.g, (ARRAY[
      'no se puede emitir una factura electrónica con varios descuentos.',
      'consulta sobre el cierre de caja del día anterior.',
      'el reporte de inventario sale en blanco al exportarlo.',
      'solicita capacitación para una persona nueva del área de ventas.',
      'las bodegas no cuadran después de una transferencia.',
      'la sesión se cierra al cambiar de sucursal.',
      'pide configurar un nuevo punto de emisión.'
    ])[1 + n.g % 7]) AS description
  FROM numbered n CROSS JOIN catalogs c
)
SELECT
  p.*,
  (p.date + TIME '13:00' + (p.g % 240) * INTERVAL '1 minute')::timestamp(3) AS "createdAt",
  (SELECT string_agg(a.name, ', ' ORDER BY a."nameKey") FROM "Assignee" a WHERE a.id IN (p."assigneeId", p."otherAssigneeId")) AS "assigneeNames"
FROM picked p;

INSERT INTO "Ticket" (
  id, date, time, "companyId", description, "searchText", status, priority, "estimatedMinutes", "spentMinutes",
  "moduleId", "dueAt", "promisedDate", "resolvedAt", "aiGenerated", "customerReply", "createdById",
  "createdAt", "lastActivityAt", "updatedAt"
)
SELECT
  m.id, m.date, m.time, m."companyId", m.description, ${searchKeySql(`co.name || ' ' || m.description`)}, m.status, m.priority,
  CASE WHEN m.g % 4 = 0 THEN 30 + m.g % 6 * 15 END,
  CASE WHEN m.status = 'RESOLVED' THEN m.g % 7 * 10 ELSE 0 END,
  m."moduleId",
  m."createdAt" + sla.hours * INTERVAL '1 hour',
  CASE WHEN m.g % 9 = 0 THEN m.date + 7 END,
  done."resolvedAt",
  m.g % 25 = 0,
  CASE WHEN m.status = 'RESOLVED' AND m.g % 2 = 0 THEN 'Revisamos el caso con usted y quedó resuelto; cualquier novedad, escríbanos.' END,
  m."userId",
  m."createdAt",
  coalesce(done."resolvedAt", m."createdAt" + (1 + m.g % 48) * INTERVAL '1 hour'),
  coalesce(done."resolvedAt", m."createdAt" + (1 + m.g % 48) * INTERVAL '1 hour')
FROM many_cases m
JOIN "Company" co ON co.id = m."companyId"
LEFT JOIN "SlaPolicy" sla ON sla.priority = m.priority
CROSS JOIN LATERAL (
  SELECT CASE WHEN m.status = 'RESOLVED' THEN m."createdAt" + (2 + m.g % 72) * INTERVAL '1 hour' END AS "resolvedAt"
) done
ORDER BY m.id;

-- Two notes per case, by two people.
INSERT INTO "TicketNote" ("ticketId", text, "searchText", "authorId", "createdAt")
SELECT m.id, n.text, ${searchKeySql('n.text')}, CASE WHEN k = 1 THEN m."userId" ELSE m."otherUserId" END, m."createdAt" + k * INTERVAL '30 minutes'
FROM many_cases m
CROSS JOIN generate_series(1, 2) AS k
CROSS JOIN LATERAL (
  SELECT (ARRAY[
    'Se pidió al cliente una captura del mensaje.',
    'El cliente confirmó que el problema se repite.',
    'Se revisó la configuración de la sucursal.',
    'Quedó pendiente una llamada con el área contable.'
  ])[1 + (m.g + k) % 4] AS text
) n
ORDER BY m.id, k;

-- Three entries of history per case: who it went to, then how its status got where it is.
INSERT INTO "TicketHistory" ("ticketId", "userId", field, "oldValue", "newValue", "createdAt")
SELECT m.id, CASE WHEN h.step = 1 THEN m."userId" ELSE m."otherUserId" END, h.field, h."oldValue", coalesce(h."newValue", m."assigneeNames"), m."createdAt" + h.step * INTERVAL '1 hour'
FROM many_cases m
JOIN (VALUES
  (NULL, 1, 'Responsables', NULL, NULL),
  ('PENDING', 2, 'Estado', 'Pendiente', 'Sin resolver'),
  ('PENDING', 3, 'Estado', 'Sin resolver', 'Pendiente'),
  ('UNRESOLVED', 2, 'Estado', 'Pendiente', 'Resuelto'),
  ('UNRESOLVED', 3, 'Estado', 'Resuelto', 'Sin resolver'),
  ('RESOLVED', 2, 'Estado', 'Pendiente', 'Sin resolver'),
  ('RESOLVED', 3, 'Estado', 'Sin resolver', 'Resuelto')
) AS h(status, step, field, "oldValue", "newValue") ON h.status IS NULL OR h.status = m.status::text
ORDER BY m.id, h.step;

-- One or two people in charge, and a support type.
INSERT INTO "TicketAssignee" ("ticketId", "assigneeId")
SELECT id, "assigneeId" FROM many_cases
UNION ALL
SELECT id, "otherAssigneeId" FROM many_cases WHERE "otherAssigneeId" IS NOT NULL
ORDER BY 1, 2;

INSERT INTO "TicketSupportType" ("ticketId", "supportTypeId")
SELECT id, "supportTypeId" FROM many_cases
ORDER BY id;

DROP TABLE many_cases;`;
}

/** The working administrators each variant must leave, checked on the restored copy and undone. */
const VARIANT_WORKING_ADMINS = { 'env-admin-inactive': 1, 'env-admin-agent': 1, 'no-active-admin': 0, 'many-cases': 2 };

/**
 * What each variant may write, checked on the restored copy: `updates`, the tables whose rows it
 * changes; `adds`, the tables it only adds rows to. Every other table must come out as it was.
 */
const VARIANT_WRITES = {
  'env-admin-inactive': { updates: ['User'] },
  'env-admin-agent': { updates: ['User'] },
  'no-active-admin': { updates: ['User'] },
  'many-cases': { adds: ['Ticket', 'TicketAssignee', 'TicketHistory', 'TicketNote', 'TicketSupportType'] },
};

/**
 * What a variant is checked by, read on the restored copy before it and, in its transaction, after
 * it: one line of JSON (jsonb prints no line break), the last one psql prints. `written` counts the
 * rows of a table the transaction that reads it wrote (their xmin), added and changed alike.
 */
function variantFactsSql(tables) {
  const perTable = tables.map(
    (table) => `'${table}', jsonb_build_object('rows', (SELECT count(*) FROM "${table}"), 'written', (SELECT count(*) FROM "${table}" WHERE xmin = pg_current_xact_id()::xid))`,
  );
  return `SELECT jsonb_build_object(
  'tables', jsonb_build_object(${perTable.join(',\n    ')}),
  'sequences', (SELECT coalesce(jsonb_object_agg(sequencename, last_value), '{}') FROM pg_sequences WHERE schemaname = 'public'),
  'ticketIds', (SELECT coalesce(jsonb_agg(id ORDER BY id), '[]') FROM "Ticket"),
  'archived', (SELECT coalesce(jsonb_agg(id ORDER BY id), '[]') FROM "Ticket" WHERE "archivedAt" IS NOT NULL),
  'runningTimer', (SELECT coalesce(jsonb_agg(id ORDER BY id), '[]') FROM "Ticket" WHERE "timerStartedAt" IS NOT NULL),
  'workingAdmins', (SELECT count(*) FROM "User" WHERE "role" = 'ADMIN' AND "active" AND "passwordHash" IS NOT NULL)
);`;
}

const byKey = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/**
 * What a variant did, from the facts of the restored copy before and after it, checked against
 * VARIANT_WORKING_ADMINS and VARIANT_WRITES: the rows it adds to each table, the sequences it leaves
 * and, when it adds cases, their codes. Its cases must come right after the last one the sequence
 * gave in the backup, one after another, as inserts number them; no archived case or running timer
 * may change.
 */
function variantEffect(name, before, after) {
  const refuse = (problem) => fail(`La variante "${name}" ${problem}.`);
  const writes = VARIANT_WRITES[name] ?? refuse('no está en VARIANT_WRITES');
  if (!(name in VARIANT_WORKING_ADMINS)) refuse('no está en VARIANT_WORKING_ADMINS');
  if (after.workingAdmins !== VARIANT_WORKING_ADMINS[name]) refuse(`deja ${after.workingAdmins} ADMIN activos; se esperaban ${VARIANT_WORKING_ADMINS[name]}`);

  const added = {};
  for (const table of Object.keys(before.tables).sort()) {
    const rows = after.tables[table].rows - before.tables[table].rows;
    const { written } = after.tables[table];
    if (writes.adds?.includes(table)) {
      if (rows <= 0 || written !== rows) refuse(`debía solo agregar filas a "${table}", y agrega ${rows} con ${written} escritas`);
      added[table] = rows;
    } else if (writes.updates?.includes(table)) {
      if (rows !== 0 || written === 0) refuse(`debía cambiar filas de "${table}" sin agregar ni borrar, y cambia ${written} con ${rows} de diferencia`);
    } else if (rows !== 0 || written !== 0) {
      refuse(`no debía tocar "${table}", y escribe ${written} filas con ${rows} de diferencia`);
    }
  }
  if (after.archived.join() !== before.archived.join()) refuse(`cambia los casos archivados: ${after.archived.map(code).join(', ')}`);
  if (after.runningTimer.join() !== before.runningTimer.join()) refuse(`cambia los temporizadores en marcha: ${after.runningTimer.map(code).join(', ')}`);

  const kept = new Set(before.ticketIds);
  const newIds = after.ticketIds.filter((id) => !kept.has(id));
  const first = before.sequences.Ticket_id_seq + 1;
  if (newIds.some((id, index) => id !== first + index)) refuse(`no numera sus casos uno tras otro desde ${code(first)}, después del último del respaldo, como un alta`);
  if (newIds.length && after.sequences.Ticket_id_seq !== newIds.at(-1)) refuse(`deja la secuencia de los casos en ${after.sequences.Ticket_id_seq}, no en su último caso`);
  return {
    added,
    sequences: byKey(after.sequences),
    ...(newIds.length ? { newCases: { count: newIds.length, first: code(newIds[0]), last: code(newIds.at(-1)) } } : {}),
  };
}

/**
 * Tries each variant on a copy of the dump restored for it alone (its nextval calls are not undone
 * by a rollback), inside a transaction that is rolled back, and answers what each one does
 * (variantEffect). `db` runs commands and psql in a container of PostgreSQL that has the dump at
 * `dumpPath`.
 */
function tryVariants(db, dumpPath, variantSql) {
  const effects = {};
  for (const [name, sql] of Object.entries(variantSql)) {
    db.exec(['dropdb', '-U', DB_USER, '--if-exists', VARIANT_CHECK_DB]);
    db.exec(['createdb', '-U', DB_USER, VARIANT_CHECK_DB]);
    db.exec(['pg_restore', '-U', DB_USER, '--no-owner', '--exit-on-error', '-d', VARIANT_CHECK_DB, dumpPath]);
    const factsSql = variantFactsSql(tableNames(db.psql, VARIANT_CHECK_DB));
    const lastLine = (output) => JSON.parse(output.split(/\r?\n/).at(-1));
    const before = lastLine(db.psql(factsSql, VARIANT_CHECK_DB));
    const started = Date.now();
    const after = lastLine(db.psql(`BEGIN;\n${sql}\n${factsSql}\nROLLBACK;`, VARIANT_CHECK_DB));
    db.exec(['dropdb', '-U', DB_USER, VARIANT_CHECK_DB]);
    effects[name] = variantEffect(name, before, after);
    const rows = Object.entries(effects[name].added).map(([table, count]) => `${count} en ${table}`);
    log(`Variante "${name}" probada (${((Date.now() - started) / 1000).toFixed(1)} s)${rows.length ? `: agrega ${rows.join(', ')}` : ''}.`);
  }
  return effects;
}

// ---------------------------------------------------------------------------------------------
// The files of the fixture.
// ---------------------------------------------------------------------------------------------

/**
 * The dump as backup.sh takes it, checked as backup.sh checks it (pg_restore --list), and then
 * restored into a scratch database of the same server, which must end with the same rows in
 * every table. The variants are tried on copies of it too (tryVariants): answers what each does.
 */
function takeDump(compose, psql, counts, variantSql) {
  const inContainer = `/tmp/${DUMP_FILE}`;
  const exec = (args) => {
    const result = compose(['exec', '-T', 'db', ...args], { capture: true });
    if (result.status !== 0) fail(`${args[0]} falló:\n${result.stderr.trim()}`);
    return result.stdout.trim();
  };
  exec(['pg_dump', '-U', DB_USER, '-d', DB_NAME, ...DUMP_OPTIONS, `--file=${inContainer}`]);
  exec(['pg_restore', '--list', inContainer]);
  const pgDumpVersion = exec(['pg_dump', '--version']);

  exec(['dropdb', '-U', DB_USER, '--if-exists', RESTORE_CHECK_DB]);
  exec(['createdb', '-U', DB_USER, RESTORE_CHECK_DB]);
  exec(['pg_restore', '-U', DB_USER, '--no-owner', '--exit-on-error', '-d', RESTORE_CHECK_DB, inContainer]);
  const restored = tableCounts(psql, RESTORE_CHECK_DB);
  if (JSON.stringify(restored) !== JSON.stringify(counts)) fail(`El dump restaurado no tiene los mismos conteos:\n${JSON.stringify(restored)}\n${JSON.stringify(counts)}`);
  exec(['dropdb', '-U', DB_USER, RESTORE_CHECK_DB]);
  const variantEffects = tryVariants({ exec, psql }, inContainer, variantSql);

  // Read through `docker compose exec`, as bytes: checked against the checksum the container computes.
  const expected = exec(['sha256sum', inContainer]).split(/\s+/)[0];
  const result = compose(['exec', '-T', 'db', 'cat', inContainer], { capture: true, binary: true });
  if (result.status !== 0) fail(`No se pudo leer el dump del contenedor:\n${result.stderr.toString().trim()}`);
  const data = result.stdout;
  if (sha256(data) !== expected) fail('El dump copiado no tiene el mismo sha256 que el del contenedor.');
  exec(['rm', '-f', inContainer]);
  return { data, pgDumpVersion, variantEffects };
}

/**
 * The files of the folder of the attachments, as backup.sh copies them: the files of the folder
 * itself, never `.incoming` (uploads still arriving). Each must be the bytes that were uploaded.
 */
function copyAttachments(compose, attachments, target) {
  mkdirSync(target, { recursive: true });
  const listed = compose(['exec', '-T', 'api', 'find', '/data/uploads', '-maxdepth', '1', '-type', 'f'], { capture: true });
  if (listed.status !== 0) fail(`No se pudo listar la carpeta de adjuntos:\n${listed.stderr.trim()}`);
  const names = listed.stdout.split(/\r?\n/).filter(Boolean).map((path) => path.split('/').pop()).sort();
  const expected = attachments.map((a) => a.storedName).sort();
  if (names.join() !== expected.join()) fail(`La carpeta de adjuntos no coincide con la tabla Attachment:\n  archivos: ${names.join(', ')}\n  filas: ${expected.join(', ')}`);
  for (const attachment of attachments) {
    const result = compose(['exec', '-T', 'api', 'cat', `/data/uploads/${attachment.storedName}`], { capture: true, binary: true });
    if (result.status !== 0) fail(`No se pudo leer el adjunto ${attachment.storedName}:\n${result.stderr.toString().trim()}`);
    if (sha256(result.stdout) !== attachment.sha256) fail(`El adjunto ${attachment.storedName} no tiene los bytes que se subieron.`);
    writeFileSync(join(target, attachment.storedName), result.stdout);
  }
}

function folderBytes(folder) {
  return readdirSync(folder, { withFileTypes: true }).reduce((total, entry) => {
    const path = join(folder, entry.name);
    return total + (entry.isDirectory() ? folderBytes(path) : statSync(path).size);
  }, 0);
}

/** The new fixture takes the place of the old one only now, complete: a failed run leaves the old one as it was. */
function publish(staging) {
  if (!resolve(fixtureDir).startsWith(resolve(e2eDir, 'fixtures') + sep)) fail(`Carpeta del fixture inesperada: ${fixtureDir}`);
  rmSync(fixtureDir, { recursive: true, force: true });
  mkdirSync(dirname(fixtureDir), { recursive: true });
  cpSync(staging, fixtureDir, { recursive: true });
}

// ---------------------------------------------------------------------------------------------
// --variants: the variants of the fixture there is, tried again on its own dump.
// ---------------------------------------------------------------------------------------------

/** The label of the container of --variants: one of that name without it is not of this script, and is left alone. */
const VARIANTS_LABEL = 'soporte.fixture-v1';

/** Removes the container of --variants, with its volume, if there is one; refuses one this script did not make. */
function removeVariantsContainer(container) {
  const found = run('docker', ['ps', '-a', '--filter', `name=^${container}$`, '--format', `{{.Label "${VARIANTS_LABEL}"}}`], { encoding: 'utf8' });
  if (found.status !== 0) fail(`docker ps falló:\n${found.stderr.trim()}`);
  const label = found.stdout.trim();
  if (!label) return;
  if (label !== 'true') fail(`Ya existe un contenedor "${container}" que no hizo este script: no se toca. Usa otro FIXTURE_V1_PROJECT.`);
  const removed = run('docker', ['rm', '-f', '-v', container], { encoding: 'utf8' });
  if (removed.status !== 0) fail(`No se pudo eliminar el contenedor "${container}":\n${removed.stderr.trim()}`);
}

/**
 * Writes the variants of fixture.json again, with what each one does, tried on the dump next to it.
 * The dump is restored in a throwaway container of the image it was made with (postgres.image of
 * fixture.json), with no port: everything goes through `docker exec`. The container goes, with its
 * volume, also when a step failed. The dump, the attachments and the other keys of fixture.json
 * stay as they are.
 */
async function refreshVariants() {
  checkTarget();
  const file = join(fixtureDir, 'fixture.json');
  if (!existsSync(file)) fail(`No existe ${file}: primero "npm run fixture:v1".`);
  const fixture = JSON.parse(readFileSync(file, 'utf8'));
  if (fixture.format !== 1) fail(`${file} tiene un formato que este script no conoce (${fixture.format}).`);
  const dumpFile = join(fixtureDir, fixture.dump.file);
  if (!existsSync(dumpFile) || sha256(readFileSync(dumpFile)) !== fixture.dump.sha256) {
    fail(`${dumpFile} no es el dump que describe fixture.json (otro sha256): regenera el fixture entero con "npm run fixture:v1".`);
  }
  const other = fixture.users.find((user) => user.username === PEOPLE.rosa.username) ?? fail(`fixture.json no tiene al usuario "${PEOPLE.rosa.username}".`);
  const variantSql = variants(fixture.admin.username, other.username);

  const container = `${PROJECT}-variants`;
  log(`Variantes de ${fixture.dump.file}, probadas en el contenedor "${container}" (${fixture.postgres.image}).`);
  removeVariantsContainer(container);
  let variantEffects;
  try {
    // The password through the environment of docker, never on its command line. Nothing connects with it: no port.
    const started = run('docker', ['run', '-d', '--name', container, '--label', `${VARIANTS_LABEL}=true`, '-e', 'POSTGRES_USER', '-e', 'POSTGRES_DB', '-e', 'POSTGRES_PASSWORD', fixture.postgres.image], {
      encoding: 'utf8',
      env: { ...process.env, POSTGRES_USER: DB_USER, POSTGRES_DB: DB_NAME, POSTGRES_PASSWORD: secret(24) },
    });
    if (started.status !== 0) fail(`docker run falló:\n${started.stderr.trim()}`);
    const exec = (args, input) => {
      const result = run('docker', ['exec', '-i', container, ...args], { encoding: 'utf8', input });
      if (result.status !== 0) fail(`${args[0]} falló:\n${result.stderr.trim()}`);
      return result.stdout.trim();
    };
    const psql = (sql, database = DB_NAME) => exec(['psql', '-U', DB_USER, '-d', database, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-f', '-'], sql);

    // By TCP: during its first start the image runs a server of its own for initdb that answers on the socket only.
    const waited = Date.now();
    while (run('docker', ['exec', container, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', DB_USER, '-d', DB_NAME]).status !== 0) {
      if (Date.now() - waited > READY_TIMEOUT_MS) fail(`La base de datos del contenedor "${container}" no respondió en ${READY_TIMEOUT_MS / 1000} s.`);
      await new Promise((done) => setTimeout(done, 1000));
    }
    const dumpPath = `/tmp/${DUMP_FILE}`;
    const copied = run('docker', ['cp', dumpFile, `${container}:${dumpPath}`], { encoding: 'utf8' });
    if (copied.status !== 0) fail(`No se pudo copiar el dump al contenedor:\n${copied.stderr.trim()}`);
    variantEffects = tryVariants({ exec, psql }, dumpPath, variantSql);
  } finally {
    log(`Eliminando el contenedor "${container}" y su volumen…`);
    removeVariantsContainer(container);
  }
  writeFileSync(file, `${JSON.stringify({ ...fixture, variants: variantSql, variantEffects }, null, 2)}\n`);
  log(`fixture.json escrito de nuevo con ${Object.keys(variantSql).length} variantes (${Object.keys(variantSql).join(', ')}); el dump y los adjuntos no cambiaron.`);
}

// ---------------------------------------------------------------------------------------------

async function main() {
  checkTarget();
  const commit = tagCommit();
  log(`Fixture de actualización desde ${TAG} (${commit.slice(0, 12)}), proyecto "${PROJECT}", puerto ${PORT}.`);
  removeStaleWorktrees();

  const paths = newRun();
  let compose = null;
  let failed = false;
  try {
    log(`Worktree temporal de ${TAG} en ${paths.worktree}`);
    addWorktree(paths.worktree);
    const env = newEnv();
    writeEnvFile(paths.envFile, env);
    compose = makeCompose(paths, env);
    const psql = makePsql(compose);

    // A stack left by a run that was cut short: same project, so this one starts from nothing.
    if (Object.values(leftovers()).some(Boolean)) {
      log(`Eliminando lo que quedó del proyecto "${PROJECT}" de una ejecución anterior…`);
      if (!removeStack(compose)) fail(`No se pudo eliminar lo que quedó del proyecto "${PROJECT}".`);
    }

    log(`Construyendo y levantando ${SERVICES.join(', ')} de ${TAG}…`);
    const up = compose(['up', '-d', '--build', ...SERVICES]);
    if (up.status !== 0) {
      compose(['logs', '--tail', '80', 'api', 'web']);
      fail('docker compose up falló.');
    }
    await waitForApi();

    const seeded = await seed(env, psql);
    const facts = collect(psql, env, seeded);
    const variantSql = variants(env.ADMIN_USERNAME, seeded.users.rosa.username);

    log('Tomando el dump y comprobando que se restaura, y probando las variantes…');
    const { data: dump, pgDumpVersion, variantEffects } = takeDump(compose, psql, facts.counts, variantSql);
    mkdirSync(paths.staging, { recursive: true });
    writeFileSync(join(paths.staging, DUMP_FILE), dump);
    copyAttachments(compose, facts.attachments, join(paths.staging, ATTACHMENTS_DIR));

    const fixture = {
      format: 1,
      about: 'Respaldo de una instalación v1 con datos inventados, para las pruebas de actualización. Lo genera e2e/scripts/fixture-v1.mjs (npm run fixture:v1); no se edita a mano.',
      tag: TAG,
      commit,
      generatedAt: new Date().toISOString(),
      postgres: { image: 'postgres:17-alpine', serverVersion: facts.serverVersion, pgDump: pgDumpVersion, database: DB_NAME, user: DB_USER },
      dump: { file: DUMP_FILE, options: DUMP_OPTIONS, bytes: dump.length, sha256: sha256(dump) },
      attachmentsDir: ATTACHMENTS_DIR,
      appSecret: env.APP_SECRET,
      admin: { username: env.ADMIN_USERNAME, password: env.ADMIN_PASSWORD, name: env.ADMIN_NAME },
      mcpUser: { username: env.MCP_USERNAME, password: env.MCP_PASSWORD, name: env.MCP_NAME },
      env: {
        APP_SECRET: env.APP_SECRET,
        ADMIN_USERNAME: env.ADMIN_USERNAME,
        ADMIN_PASSWORD: env.ADMIN_PASSWORD,
        ADMIN_NAME: env.ADMIN_NAME,
        MCP_USERNAME: env.MCP_USERNAME,
        MCP_NAME: env.MCP_NAME,
        MCP_PASSWORD: env.MCP_PASSWORD,
        TZ: env.TZ,
      },
      lastMigration: facts.migrations.at(-1),
      migrations: facts.migrations,
      counts: facts.counts,
      sequences: facts.sequences,
      tickets: facts.tickets,
      users: facts.users,
      inactive: facts.inactive,
      sameNameModules: facts.sameNameModules,
      sla: facts.sla,
      reminders: facts.reminders,
      settingKeys: facts.settingKeys,
      preferences: facts.preferences,
      logo: facts.logo,
      ai: facts.ai,
      attachments: facts.attachments,
      variants: variantSql,
      variantEffects,
    };
    writeFileSync(join(paths.staging, 'fixture.json'), `${JSON.stringify(fixture, null, 2)}\n`);

    publish(paths.staging);
    const bytes = folderBytes(fixtureDir);
    log(`Fixture escrito en ${fixtureDir} (${Math.round(bytes / 1024)} KB): ${facts.tickets.codes.length} casos, ${facts.users.length} usuarios, ${facts.attachments.length} adjuntos.`);
    if (bytes > SIZE_BUDGET_BYTES) console.warn(`[fixture] Aviso: el fixture pesa más de ${SIZE_BUDGET_BYTES / 1024} KB; debería ser pequeño.`);
  } catch (error) {
    failed = true;
    if (compose && !(error instanceof FixtureError && /docker compose up falló/.test(error.message))) compose(['logs', '--tail', '40', 'api']);
    console.error(`\n[fixture] ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (compose) {
      log(`Eliminando el proyecto "${PROJECT}": contenedores, volúmenes, red e imágenes construidas…`);
      if (removeStack(compose)) log(`No queda ningún contenedor, volumen, red ni imagen del proyecto "${PROJECT}".`);
      else failed = true;
    }
    git(['worktree', 'remove', '--force', paths.worktree], { allowFailure: true });
    git(['worktree', 'prune'], { allowFailure: true });
    rmSync(paths.base, { recursive: true, force: true });
    if (existsSync(paths.base)) {
      console.error(`[fixture] No se pudo borrar la carpeta temporal ${paths.base}.`);
      failed = true;
    }
  }
  if (failed) process.exitCode = 1;
}

const options = process.argv.slice(2);
if (options.length === 0) await main();
else if (options.length === 1 && options[0] === '--variants') {
  await refreshVariants().catch((error) => {
    console.error(`\n[fixture] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
} else {
  console.error(`[fixture] Opción no reconocida: "${options.join(' ')}". Uso: node scripts/fixture-v1.mjs [--variants]`);
  process.exitCode = 1;
}
