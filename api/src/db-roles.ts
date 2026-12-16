import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { MIN_SECRET_LENGTH, PLACEHOLDER } from './common/secret-rules';

// The role of PostgreSQL the API connects as (docs/multi-tenant.md, 3.6). The owner of the tables, the
// user of DIRECT_DATABASE_URL (in docker-compose.yml, the superuser of the db service), applies the
// migrations and runs this; the API connects as a role that owns nothing and is neither a superuser
// nor exempt from row-level security, so the policies that keep the spaces apart hold for it.
//
// api/docker-entrypoint.sh runs it as `node dist/db-roles.js` on every start of the container, after
// the migrations and before the API; in development `npm run db:roles` runs it before the API
// (prestart:dev). It prints on stdout the URL the API is to connect with, and nothing else, and on
// stderr what it did. Every start applies everything again: a restored backup or a new migration gets
// its grants without a manual step, and running it twice changes nothing. Before the migrations, the
// entrypoint runs `node dist/db-roles.js --check-urls`, which only checks the URLs and their pool.
//
// No statement here takes a value joined into its text (docs/multi-tenant.md, 10.6). CREATE ROLE,
// ALTER ROLE and GRANT take no parameters, so the values go into settings of the transaction
// (set_config, as parameters) and a DO block builds each statement from them with format(%I, %L).
// The password never reaches the server as such: it goes as a SCRAM-SHA-256 verifier made here.

/** The role of the app when neither DATABASE_URL nor APP_DB_USER names one. */
export const DEFAULT_APP_DB_USER = 'support_app';

/**
 * Time limits of every session of the role of the app, set for this database only (`ALTER ROLE … IN
 * DATABASE … SET`; without IN DATABASE they would hold in every database of the server): a request
 * stuck in a query or in an open transaction gives its connection back instead of holding it for
 * ever (docs/multi-tenant.md, 10.5). The import of a sheet raises the first one for its own
 * transaction (`IMPORT_TRANSACTION`, transfer/sheet-import.ts). The owner, which migrates and makes
 * the backups, has none.
 */
export const APP_ROLE_TIMEOUTS = { statementTimeout: '30s', idleInTransactionSessionTimeout: '60s' } as const;

/**
 * Number of the database lock its transaction takes. Two containers that start at once (two
 * replicas, a restart while another start runs) would otherwise both find the role missing and both
 * create it, and one would fail with a duplicate key in pg_authid. It is a lock of the database, so it
 * does not keep apart two installations on one server: those need different APP_DB_USER (below).
 * ADMINS_LOCK of users/admins.ts is 7310.
 */
const DB_ROLES_LOCK = 7311;

/** The limits of a transaction that takes it. The lock may wait for other starts; each takes a fraction of a second. */
const LOCK_WAIT = { maxWait: 10_000, timeout: 60_000 } as const;

/** What the password of the role is derived from, with APP_SECRET as the key, when APP_DB_PASSWORD is empty (docs/multi-tenant.md, Q15). */
const PASSWORD_LABEL = 'support-tickets-db-app-password';

/** Iterations and salt of the SCRAM-SHA-256 verifiers, the defaults of PostgreSQL. */
const SCRAM_ITERATIONS = 4096;
const SCRAM_SALT_BYTES = 16;

/**
 * Names of a role APP_DB_USER may give: what PostgreSQL keeps whole (63 bytes at most; a longer one is
 * cut, and the URL would name a role that does not exist) and a URL carries without surprises.
 */
const ROLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** The history of the migrations of Prisma: only the owner of the tables reads it. */
const MIGRATIONS_TABLE = '_prisma_migrations';

/** The audit (docs/multi-tenant.md, 1E) and the alerts (10.9): their rows are written once. A trigger refuses to change them to any role; the role of the app does not even have the privilege. */
const APPEND_ONLY_TABLES = ['AuditLog', 'Alert'];

/** What the role of the app may do: exactly this on every table but the history of the migrations, the audit and the alerts, and on every sequence (nextval, no setval). */
const APP_TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
const APP_APPEND_ONLY_PRIVILEGES = ['SELECT', 'INSERT'];
const APP_SEQUENCE_PRIVILEGES = ['USAGE', 'SELECT'];

/**
 * The functions the role of the app may call, by their name: the ones the policies of row-level
 * security are made of (`app_…`, 1F), the only way in of an audit row or of an alert (`app_alert_insert`)
 * without a space, and the only way out of the alerts of a deleted one (`app_alert_purge`). The rest are
 * the ones of the triggers, which nobody calls: PostgreSQL asks for no privilege to fire them.
 */
const APP_FUNCTIONS = '^(app_|audit_insert_global$)';

/**
 * The parameters of the pool of Prisma in a URL (docs/multi-tenant.md, 1A), with the variable of
 * docker-compose.yml each comes from there.
 */
const POOL_PARAMETERS = { connection_limit: 'DB_CONNECTION_LIMIT', pool_timeout: 'DB_POOL_TIMEOUT' } as const;

/** A problem of the configuration or of the database, with a message in Spanish that is all the log needs. */
export class DbRolesError extends Error {}

/** The password of the role of the app when APP_DB_PASSWORD is empty: HMAC-SHA256 of APP_SECRET, in hexadecimal. */
export function derivedPassword(appSecret: string): string {
  return createHmac('sha256', appSecret).update(PASSWORD_LABEL).digest('hex');
}

/** Spaces other than U+0020 (RFC 3454, C.1.2): SASLprep makes each one a plain space. */
const NON_ASCII_SPACE = /[\u{a0}\u{1680}\u{2000}-\u{200b}\u{202f}\u{205f}\u{3000}]/gu;
/**
 * Characters SASLprep removes (RFC 3454, B.1), as ranges of code points. Not a regular expression:
 * several are combining marks (variation selectors, the grapheme joiner), which in a character class
 * read as joined to the character before them. U+200B is in the table too, but is a space above.
 */
const MAPPED_TO_NOTHING: readonly (readonly [number, number])[] = [
  [0xad, 0xad],
  [0x34f, 0x34f],
  [0x1806, 0x1806],
  [0x180b, 0x180d],
  [0x200c, 0x200d],
  [0x2060, 0x2060],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
];
const mappedToNothing = (char: string): boolean => MAPPED_TO_NOTHING.some(([first, last]) => char.codePointAt(0)! >= first && char.codePointAt(0)! <= last);
/**
 * Characters SASLprep refuses (RFC 3454, C.2 to C.9) and code points without a character. With any of
 * them PostgreSQL, and the client of Prisma, use the password as it is.
 */
const PROHIBITED =
  /[\p{Cc}\p{Cs}\p{Co}\p{Cn}\u{6dd}\u{70f}\u{180e}\u{200e}\u{200f}\u{2028}-\u{202e}\u{2061}-\u{2063}\u{206a}-\u{206f}\u{2ff0}-\u{2ffb}\u{fff9}-\u{fffd}\u{1d173}-\u{1d17a}\u{e0001}\u{e0020}-\u{e007f}]/u;

/**
 * The password as SCRAM hashes it: SASLprep (RFC 4013), which both ends of a login apply. Text in
 * ASCII stays as it is. Elsewhere this applies the mapping and the normalization (NFKC), and falls back
 * to the password as written where SASLprep would refuse it, as PostgreSQL does.
 *
 * It is not exact: it takes the code points without a character from the Unicode of Node, not from
 * Unicode 3.2 as RFC 4013 asks, and leaves out the check of right-to-left text. For a password it
 * changes, the client of Prisma may refuse what this accepts (an emoji, unknown to Unicode 3.2) and
 * hash the password as written, and the API could not log in. So a password this changes is refused
 * before it is set (`stableUnderSaslPrep`): one this leaves as it is, every client hashes the same,
 * prepared or, where it refuses it, as written.
 */
export function saslPrep(password: string): string {
  if ([...password].every((char) => char.codePointAt(0)! < 0x80)) return password;
  const prepared = [...password.replace(NON_ASCII_SPACE, ' ')]
    .filter((char) => !mappedToNothing(char))
    .join('')
    .normalize('NFKC');
  return PROHIBITED.test(prepared) ? password : prepared;
}

/** True when SASLprep leaves `password` as it is: then the verifier made here matches the login of any client (see saslPrep). */
export const stableUnderSaslPrep = (password: string): boolean => saslPrep(password) === password;

/** What a password SASLprep changes has, said for the one who chose it. */
const CHANGED_BY_SASLPREP =
  'caracteres que la preparación de contraseñas de SCRAM (SASLprep) cambia, como espacios que no son el espacio común, ' +
  'letras de ancho completo, ligaduras o marcas invisibles, y que no todos los clientes de PostgreSQL cambian igual';

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores for `password` (RFC 5802 and 7677): what the server
 * keeps instead of the password, enough to check a login and not to log in. Made here, so the password
 * is in no statement and in no log of the server; each one has a salt of its own.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(SCRAM_SALT_BYTES)): string {
  const salted = pbkdf2Sync(saslPrep(password), salt, SCRAM_ITERATIONS, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/**
 * The parameters of the URL of the owner that the URL of the app keeps (docs/multi-tenant.md, 3.6):
 * the schema, the pool, and where the server is and how to reach it. sslcert is one of these: in
 * Prisma it names the certificate that the one of the server is checked against, not a certificate
 * of the client. The rest stay with the owner. sslidentity and sslpassword are the certificate of the owner
 * as a client and the password of its file, which the process of the API must not have. options
 * sets the session from its start, above what `ALTER ROLE … IN DATABASE … SET` gives the role: an
 * `options=-c statement_timeout=0` the owner has for long migrations would leave the API without its
 * time limit while the log says it has one. Any other, Prisma does not know and ignores.
 */
const APP_URL_PARAMETERS: ReadonlySet<string> = new Set([
  'schema',
  'connection_limit',
  'pool_timeout',
  'max_connection_lifetime',
  'max_idle_connection_lifetime',
  'connect_timeout',
  'socket_timeout',
  'host',
  'sslmode',
  'sslcert',
  'sslaccept',
  'channel_binding',
  'pgbouncer',
  'statement_cache_size',
  'application_name',
]);

/** The parameters of the URL of the owner that the URL of the app leaves out (APP_URL_PARAMETERS), by name, each once. */
export function ownerOnlyParameters(ownerUrl: string): string[] {
  return [...new Set(new URL(ownerUrl).searchParams.keys())].filter((name) => !APP_URL_PARAMETERS.has(name));
}

/**
 * The URL of the app: the one of the owner with the role and the password of the app. It keeps the
 * host, the database and the parameters of APP_URL_PARAMETERS, and nothing else of the owner. The
 * user and the password are percent-encoded whole: the setters of URL leave a "%" as it is, and
 * Prisma would read "%25" in a password as "%".
 */
export function appDatabaseUrl(ownerUrl: string, role: string, password: string): string {
  const url = new URL(ownerUrl);
  url.username = encodeURIComponent(role);
  url.password = encodeURIComponent(password);
  for (const name of ownerOnlyParameters(ownerUrl)) url.searchParams.delete(name);
  return url.href;
}

/** A URL of PostgreSQL from `variable`. The message never repeats the value: it has a password. */
function parseUrl(value: string, variable: string): URL {
  try {
    const url = new URL(value);
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return url;
  } catch {
    throw new DbRolesError(`${variable} no es una URL de PostgreSQL válida (postgresql://usuario:contraseña@servidor:puerto/base?schema=public).`);
  }
}

/**
 * The values of the pool parameters in `url` that are not whole numbers from 1, each with its
 * parameter (never the rest of the URL: it has a password). pool_timeout=0 makes a request wait for a
 * free connection for ever, and any other value Prisma would refuse only once the API connects. Every
 * occurrence counts: Prisma reads them all, stops on one it cannot read and keeps the last, and the
 * URL of the app keeps them all too.
 */
function poolProblems(url: URL): { parameter: keyof typeof POOL_PARAMETERS; given: string }[] {
  return (Object.keys(POOL_PARAMETERS) as (keyof typeof POOL_PARAMETERS)[]).flatMap((parameter) =>
    url.searchParams
      .getAll(parameter)
      .filter((given) => !/^[1-9][0-9]{0,8}$/.test(given))
      .map((given) => ({ parameter, given })),
  );
}

/** The largest value Prisma reads for a parameter of the pool: an unsigned number of 64 bits. */
const PRISMA_POOL_MAX = BigInt('18446744073709551615');

/**
 * Whether Prisma may read `given` as a value of the pool at all: a whole number up to 64 bits, 0 and
 * leading zeros included, with a "+" before it at most, as Rust parses one (a "+" written in the URL
 * is a space, which it does not take). With anything else both `migrate deploy` (P1013) and the API
 * stop, so a URL with it never started.
 */
function readableByPrisma(given: string): boolean {
  return /^\+?[0-9]+$/.test(given) && BigInt(given.replace(/^\+/, '')) <= PRISMA_POOL_MAX;
}

/**
 * Refuses the pool of the URL the API is to connect with, or that db-roles makes it from, or that
 * applies the migrations (poolProblems, or `problems` when given). docker-compose.yml writes only
 * DIRECT_DATABASE_URL, with these parameters taken from its variables.
 */
function refusePool(url: URL, variable: 'DATABASE_URL' | 'DIRECT_DATABASE_URL', problems = poolProblems(url)): void {
  const [problem] = problems;
  if (!problem) return;
  throw new DbRolesError(
    `${problem.parameter} de ${variable} («${problem.given}») no sirve: tiene que ser un número entero desde 1` +
      `${problem.parameter === 'pool_timeout' && problem.given === '0' ? ' (con 0, una solicitud esperaría sin fin a que se libere una conexión)' : ''}.` +
      `${variable === 'DIRECT_DATABASE_URL' ? ` En docker-compose.yml sale de ${POOL_PARAMETERS[problem.parameter]}.` : ''}`,
  );
}

/**
 * Warns of the pool of a DATABASE_URL of the owner (poolProblems), which db-roles neither makes nor
 * refuses where Prisma reads it (readableByPrisma): an installation from before DIRECT_DATABASE_URL
 * started with it, and must go on starting.
 */
function poolNotices(url: URL): string[] {
  return poolProblems(url).map(
    ({ parameter, given }) =>
      `AVISO: ${parameter} de DATABASE_URL («${given}») debería ser un número entero desde 1` +
      `${parameter === 'pool_timeout' && given === '0' ? ': con 0, una solicitud espera sin fin a que se libere una conexión' : ''}. ` +
      'El arranque no lo cambia, porque es la URL del dueño de las tablas, como en una instalación de antes de DIRECT_DATABASE_URL.',
  );
}

/**
 * In production, the rules env-check.ts applies to APP_SECRET (checkEnv), for what the password of the
 * role comes from: this runs before the API and its check, and a password derived from "change-me" or
 * from a short secret is one anyone can compute or guess, for a role that reads and writes every
 * table. APP_DB_PASSWORD, when given, gets the same.
 */
function checkPasswordSource(variable: 'APP_SECRET' | 'APP_DB_PASSWORD', value: string, env: NodeJS.ProcessEnv): void {
  if (env.NODE_ENV !== 'production') return;
  const what = variable === 'APP_SECRET' ? 'de él sale la contraseña' : 'es la contraseña';
  const problem =
    value.trim() === PLACEHOLDER
      ? `sigue con el valor de ejemplo «${PLACEHOLDER}»`
      : value.trim().length < MIN_SECRET_LENGTH
        ? `tiene menos de ${MIN_SECRET_LENGTH} caracteres`
        : null;
  if (problem) {
    throw new DbRolesError(
      `${variable} ${problem}, y ${what} del usuario con que la API se conecta a la base de datos: cualquiera podría calcularla o adivinarla. ` +
        `Cambia ${variable} en el archivo .env por una cadena larga y aleatoria, como la que da "openssl rand -hex 32".`,
    );
  }
}

/** Which role the API connects as, and what to do with it. */
export type AppRole =
  /** DATABASE_URL names the owner of the tables: no role is prepared, and row-level security does not hold the API. */
  | { mode: 'owner'; url: string }
  /** DATABASE_URL names a role of its own: its grants are applied; its password, only when it is created (it is the operator's). */
  | { mode: 'explicit'; url: string; role: string; password: string | null }
  /** No DATABASE_URL: the role of APP_DB_USER, with APP_DB_PASSWORD or a password derived from APP_SECRET, set on every start. */
  | { mode: 'managed'; url: string; role: string; password: string; source: 'APP_DB_PASSWORD' | 'APP_SECRET' };

export interface DbRolesPlan {
  /** The connection of the owner of the tables, which prepares the role. */
  ownerUrl: string;
  /** The schema of the tables: the `schema` of that URL, as Prisma reads it. */
  schema: string;
  app: AppRole;
  /** Warnings for the log, in Spanish, about the variables: what the start goes on with but should be changed or known. */
  notices: string[];
}

/**
 * What the URLs of the variables say, read and checked without connecting: the owner's, its schema
 * and, when DATABASE_URL names it, the role of the API. Their pool is checked here too: Prisma reads
 * it from the URL before it connects, and `migrate deploy` would stop on a value it cannot read
 * with a P1013 that names neither the parameter nor the variable it comes from.
 */
function readUrls(env: NodeJS.ProcessEnv): Omit<DbRolesPlan, 'app'> & { app: Exclude<AppRole, { mode: 'managed' }> | null } {
  const ownerUrl = env.DIRECT_DATABASE_URL || env.DATABASE_URL;
  if (!ownerUrl) {
    throw new DbRolesError('Falta DIRECT_DATABASE_URL (o DATABASE_URL): la conexión del usuario dueño de las tablas, que prepara el rol de la API.');
  }
  const owner = parseUrl(ownerUrl, env.DIRECT_DATABASE_URL ? 'DIRECT_DATABASE_URL' : 'DATABASE_URL');
  const schema = owner.searchParams.get('schema') || 'public';

  const explicit = env.DATABASE_URL;
  if (explicit) {
    // The API connects as the owner, with the URL it had: an installation from before these two URLs
    // (without DIRECT_DATABASE_URL, the entrypoint copies DATABASE_URL into it). It started so before
    // db-roles existed, and must go on starting: its pool, which db-roles does not make, is only
    // warned about, but for a value Prisma cannot read, with which it never started.
    const asOwner = (url: URL) => {
      refusePool(url, 'DATABASE_URL', poolProblems(url).filter(({ given }) => !readableByPrisma(given)));
      return { ownerUrl, schema, app: { mode: 'owner' as const, url: explicit }, notices: poolNotices(url) };
    };
    if (explicit === ownerUrl) return asOwner(owner);
    // DIRECT_DATABASE_URL is a URL of its own: it applies the migrations and prepares the role,
    // whoever DATABASE_URL names, and docker-compose.yml writes DB_CONNECTION_LIMIT and
    // DB_POOL_TIMEOUT into it whatever DATABASE_URL a file of its own adds.
    refusePool(owner, 'DIRECT_DATABASE_URL');
    const url = parseUrl(explicit, 'DATABASE_URL');
    const role = decodeURIComponent(url.username);
    if (!role)
      throw new DbRolesError('DATABASE_URL no dice con qué usuario se conecta la API: escríbelo en la URL, o quita DATABASE_URL para que el arranque prepare uno.');
    if (role === decodeURIComponent(owner.username)) return asOwner(url);
    refusePool(url, 'DATABASE_URL');
    return {
      ownerUrl,
      schema,
      app: { mode: 'explicit', url: explicit, role, password: url.password ? decodeURIComponent(url.password) : null },
      notices: [],
    };
  }

  // Without DATABASE_URL, ownerUrl is DIRECT_DATABASE_URL, and the URL of the API is made from it.
  refusePool(owner, 'DIRECT_DATABASE_URL');
  return { ownerUrl, schema, app: null, notices: [] };
}

/**
 * Checks the URLs of the variables and their pool, without connecting and without the rest of the
 * variables (readUrls): `node dist/db-roles.js --check-urls`, which api/docker-entrypoint.sh runs
 * before the migrations, `--migrate-only` too. Throws DbRolesError with what to fix.
 */
export function checkUrls(env: NodeJS.ProcessEnv): void {
  readUrls(env);
}

/** What the variables ask for, before any connection. Throws DbRolesError when they do not say enough. */
export function planDbRoles(env: NodeJS.ProcessEnv): DbRolesPlan {
  const urls = readUrls(env);
  if (urls.app) return { ...urls, app: urls.app };
  const { ownerUrl, schema } = urls;

  const role = env.APP_DB_USER?.trim() || DEFAULT_APP_DB_USER;
  if (!ROLE_NAME.test(role) || role.startsWith('pg_')) {
    throw new DbRolesError(
      `APP_DB_USER («${role}») no sirve como nombre del rol de la base de datos: usa letras sin tilde, dígitos y _, ` +
        'empieza con una letra o _, hasta 63 caracteres y sin el prefijo pg_.',
    );
  }
  if (!env.APP_DB_PASSWORD && !env.APP_SECRET) {
    throw new DbRolesError('Falta APP_SECRET (o APP_DB_PASSWORD): de ahí sale la contraseña del rol con que la API se conecta a la base de datos.');
  }
  const source = env.APP_DB_PASSWORD ? 'APP_DB_PASSWORD' : 'APP_SECRET';
  checkPasswordSource(source, env[source]!, env);
  // The derived one is hexadecimal, which SASLprep leaves as it is.
  if (env.APP_DB_PASSWORD && !stableUnderSaslPrep(env.APP_DB_PASSWORD)) {
    throw new DbRolesError(`APP_DB_PASSWORD tiene ${CHANGED_BY_SASLPREP}: la API podría no conectarse. Usa otra, por ejemplo con letras, dígitos y signos ASCII.`);
  }
  const password = env.APP_DB_PASSWORD || derivedPassword(env.APP_SECRET!);
  const left = ownerOnlyParameters(ownerUrl);
  return {
    ownerUrl,
    schema,
    app: { mode: 'managed', url: appDatabaseUrl(ownerUrl, role, password), role, password, source },
    notices: left.length
      ? [
          `AVISO: la URL de la API no lleva ${left.length > 1 ? 'estos parámetros' : 'este parámetro'} de DIRECT_DATABASE_URL: ${left.join(', ')}. ` +
            'Son del usuario dueño de las tablas (su certificado de cliente, opciones de su sesión que pasarían por encima de los tiempos límite de la API) ' +
            'o Prisma no los conoce. Si la API necesita los suyos, dale su propia URL en DATABASE_URL.',
        ]
      : [],
  };
}

/** What the DO block reports of its work: Prisma drops the NOTICE and WARNING of PostgreSQL, so it leaves this in a setting. */
interface Prepared {
  /** The role was missing and the owner may not create roles (no CREATEROLE): nothing else was done. */
  createDenied?: true;
  created: boolean;
  /** applied: set now; kept: not touched (the operator's); denied: the owner may not change it. */
  password: 'applied' | 'kept' | 'denied';
  timeouts: 'applied' | 'denied';
  /** The tables with every grant: not the history of the migrations nor the audit. */
  tables: number;
  sequences: number;
  /** The functions the role of the app may call. */
  functions: number;
  /** Other roles with grants on the tables or sequences of the schema, or default privileges for the next ones (PUBLIC included). */
  others: string[];
}

/** What makes a role unfit for the API besides its grants, as PostgreSQL says it (`roleFacts`). */
export interface RoleFacts {
  superuser: boolean;
  bypassRls: boolean;
  createRole: boolean;
  createDb: boolean;
  /**
   * REPLICATION: through logical decoding (pg_logical_slot_get_changes and the like) it reads every
   * change of every table of the database, past its grants and past row-level security.
   */
  replication: boolean;
  /** It owns the database, the schema or something in it (a table, a sequence), or is a member of a role that does. */
  owner: boolean;
  /** The other roles it is a member of that are SUPERUSER or have BYPASSRLS: a SET ROLE to one of them leaves row-level security behind. */
  aboveRls: string[];
  /** The other roles it is a member of that have REPLICATION, but neither SUPERUSER nor BYPASSRLS (those are in aboveRls): a SET ROLE to one of them takes that attribute whole. */
  replicationRoles: string[];
  /**
   * The other roles it is a member of that have CREATEROLE or CREATEDB, but none of the attributes of
   * aboveRls or replicationRoles: a SET ROLE to one of them takes that attribute whole. Before
   * PostgreSQL 16, CREATEROLE also grants any role that is not a superuser, the predefined ones too.
   */
  managerRoles: string[];
  /** The predefined roles it is a member of that read, write or maintain every table whatever its grants. */
  dataRoles: string[];
  /**
   * The predefined roles it is a member of that read or write any file of the server, or run programs
   * on it, as the user of the server: its files are the data of every table, and a program run so may
   * log in to the database as a superuser (the socket of the official image trusts every connection).
   */
  serverRoles: string[];
}

/**
 * The attributes and memberships of `role` that its grants do not show. An owner skips row-level
 * security unless the table forces it, and may always stop forcing it (ALTER TABLE … NO FORCE ROW
 * LEVEL SECURITY), and so may a member of the owner. `pg_has_role(…, 'MEMBER')` counts every
 * membership, direct or not, with INHERIT or not: a member that may only SET ROLE to the owner still
 * does all the owner does, and one of a role with SUPERUSER, BYPASSRLS, REPLICATION, CREATEROLE or
 * CREATEDB gets that attribute with SET ROLE (an attribute is not inherited, but SET ROLE takes it
 * whole). Undefined when
 * the role does not exist.
 */
async function roleFacts(db: Pick<PrismaClient, '$queryRaw'>, role: string, schema: string): Promise<RoleFacts | undefined> {
  const [facts] = await db.$queryRaw<RoleFacts[]>`
    SELECT r.rolsuper AS "superuser", r.rolbypassrls AS "bypassRls", r.rolcreaterole AS "createRole", r.rolcreatedb AS "createDb",
           r.rolreplication AS "replication",
           EXISTS (SELECT 1 FROM pg_database d WHERE d.datname = current_database() AND pg_has_role(r.oid, d.datdba, 'MEMBER'))
             OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = ${schema} AND pg_has_role(r.oid, n.nspowner, 'MEMBER'))
             OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE n.nspname = ${schema} AND pg_has_role(r.oid, c.relowner, 'MEMBER')) AS "owner",
           ARRAY(SELECT p.rolname::text FROM pg_roles p
                 WHERE p.oid <> r.oid AND (p.rolsuper OR p.rolbypassrls) AND pg_has_role(r.oid, p.oid, 'MEMBER')
                 ORDER BY 1) AS "aboveRls",
           ARRAY(SELECT p.rolname::text FROM pg_roles p
                 WHERE p.oid <> r.oid AND p.rolreplication AND NOT (p.rolsuper OR p.rolbypassrls) AND pg_has_role(r.oid, p.oid, 'MEMBER')
                 ORDER BY 1) AS "replicationRoles",
           ARRAY(SELECT p.rolname::text FROM pg_roles p
                 WHERE p.oid <> r.oid AND (p.rolcreaterole OR p.rolcreatedb) AND NOT (p.rolsuper OR p.rolbypassrls OR p.rolreplication)
                   AND pg_has_role(r.oid, p.oid, 'MEMBER')
                 ORDER BY 1) AS "managerRoles",
           ARRAY(SELECT p.rolname::text FROM pg_roles p
                 WHERE p.rolname IN ('pg_read_all_data', 'pg_write_all_data', 'pg_maintain') AND pg_has_role(r.oid, p.oid, 'MEMBER')
                 ORDER BY 1) AS "dataRoles",
           ARRAY(SELECT p.rolname::text FROM pg_roles p
                 WHERE p.rolname IN ('pg_read_server_files', 'pg_write_server_files', 'pg_execute_server_program') AND pg_has_role(r.oid, p.oid, 'MEMBER')
                 ORDER BY 1) AS "serverRoles"
    FROM pg_roles r WHERE r.rolname = ${role}`;
  return facts;
}

/**
 * Refuses a role that `facts` show above row-level security or able to change the tables (docs/
 * multi-tenant.md, 3.6: the role of the app owns nothing, has neither SUPERUSER, BYPASSRLS,
 * REPLICATION, CREATEDB nor CREATEROLE, and is a member of no role that has one of them or that
 * reaches the data past the grants). Its grants are not looked at here: the start sets them, and
 * checkAppRole checks them as the app.
 */
function refuseUnfit(app: Exclude<AppRole, { mode: 'owner' }>, schema: string, facts: RoleFacts): void {
  const change = app.mode === 'managed' ? 'cambia APP_DB_USER' : 'cambia el usuario de DATABASE_URL';
  if (facts.superuser || facts.bypassRls) {
    throw new DbRolesError(
      `El rol «${app.role}» es superusuario o tiene BYPASSRLS: la seguridad por filas (RLS) no lo frenaría. La API necesita un rol sin esos atributos: ${change}.`,
    );
  }
  const names = (roles: string[]): string => roles.map((name) => `«${name}»`).join(', ');
  const reasons = [
    facts.owner &&
      `es dueño de la base de datos, del esquema «${schema}» o de tablas suyas, o miembro del rol que lo es, así que puede dejar sin efecto la seguridad por filas (RLS) y cambiar las tablas`,
    facts.aboveRls.length > 0 &&
      `es miembro de ${names(facts.aboveRls)}, superusuario o con BYPASSRLS, así que con SET ROLE pasaría por encima de la seguridad por filas (RLS)`,
    facts.replication &&
      'tiene REPLICATION, con lo que lee por decodificación lógica todos los cambios de todas las tablas, sin pasar por sus permisos ni por la seguridad por filas (RLS)',
    facts.replicationRoles.length > 0 &&
      `es miembro de ${names(facts.replicationRoles)}, con REPLICATION, así que con SET ROLE leería por decodificación lógica todos los cambios de todas las tablas, ` +
        'sin pasar por sus permisos ni por la seguridad por filas (RLS)',
    facts.createRole && 'tiene CREATEROLE',
    facts.createDb && 'tiene CREATEDB',
    facts.managerRoles.length > 0 &&
      `es miembro de ${names(facts.managerRoles)}, con CREATEROLE o CREATEDB, así que con SET ROLE crearía roles o bases de datos ` +
        '(con CREATEROLE, antes de PostgreSQL 16, también podría darse pg_write_all_data o pg_execute_server_program)',
    facts.dataRoles.length > 0 && `es miembro de ${facts.dataRoles.join(' y ')}, que lee, escribe o mantiene todas las tablas sin mirar sus permisos`,
    facts.serverRoles.length > 0 &&
      `es miembro de ${facts.serverRoles.join(' y ')}, que lee o escribe archivos del servidor o ejecuta programas en él, con lo que llega a los datos sin pasar por sus permisos`,
  ].filter((reason): reason is string => typeof reason === 'string');
  if (!reasons.length) return;
  const ownerHint =
    facts.owner && app.mode === 'explicit'
      ? ' Si es el dueño de las tablas y quieres que la API se conecte como él, sin RLS, pon esa misma URL en DIRECT_DATABASE_URL; si no, quita DATABASE_URL y el arranque prepara un rol aparte.'
      : '';
  throw new DbRolesError(
    `El rol «${app.role}» no sirve para la API: ${reasons.join('; ')}. La API necesita un rol que no sea dueño de nada, sin CREATEROLE, CREATEDB ni REPLICATION, ` +
      'que no sea miembro de un rol superusuario o con BYPASSRLS, REPLICATION, CREATEROLE o CREATEDB, ni de pg_read_all_data, pg_write_all_data, pg_maintain, pg_read_server_files, ' +
      `pg_write_server_files ni pg_execute_server_program: ${change}, o quítale eso al rol.${ownerHint}`,
  );
}

/**
 * `name` as SQL must write it to name that very role, as PostgreSQL's quote_ident gives it: between
 * double quotes when it has capitals or is a keyword. Unquoted, `CREATE ROLE Soporte_App` would make
 * soporte_app, and the next start would still not find «Soporte_App». For the statements a message
 * asks someone to run; db-roles itself builds its own with format(%I).
 */
async function sqlIdentifier(db: Pick<PrismaClient, '$queryRaw'>, name: string): Promise<string> {
  const [{ quoted }] = await db.$queryRaw<{ quoted: string }[]>`SELECT quote_ident(${name}) AS quoted`;
  return quoted;
}

/**
 * Creates the role if it is missing, sets its password and its time limits, and gives it exactly
 * the grants of the app, in one transaction of the owner. The attributes NOSUPERUSER, NOBYPASSRLS,
 * NOCREATEDB, NOCREATEROLE and NOREPLICATION go only in CREATE ROLE: PostgreSQL refuses an ALTER ROLE
 * that names them to an owner that is not a superuser, even when it changes nothing. The password and
 * the time limits may be refused to an owner without CREATEROLE (a managed database where the
 * administrator of the server made the role): that is reported, not fatal.
 */
async function prepareRole(owner: PrismaClient, schema: string, app: Exclude<AppRole, { mode: 'owner' }>): Promise<Prepared> {
  const passwordWhen = app.password === null ? 'never' : app.mode === 'managed' ? 'always' : 'on-create';
  const verifier = app.password === null ? '' : scramVerifier(app.password);
  return owner.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${DB_ROLES_LOCK}::bigint)`;
      // Before anything changes, though the transaction would undo it: an APP_DB_USER that names a
      // superuser of the server (postgres, say) or the owner of the tables must not get its password
      // replaced, nor its own rights on the tables taken away by the REVOKE below.
      const found = await roleFacts(tx, app.role, schema);
      if (found) refuseUnfit(app, schema, found);
      // The password of DATABASE_URL is set only when the role is made here (the one of
      // APP_DB_PASSWORD was checked by planDbRoles).
      else if (app.mode === 'explicit' && app.password !== null && !stableUnderSaslPrep(app.password)) {
        throw new DbRolesError(
          `La contraseña de DATABASE_URL tiene ${CHANGED_BY_SASLPREP}: el arranque no crea el rol «${app.role}» con ella, porque la API podría no conectarse. ` +
            `Usa otra, o crea tú el rol con esa contraseña (CREATE ROLE ${await sqlIdentifier(tx, app.role)} LOGIN PASSWORD '…').`,
        );
      }
      await tx.$executeRaw`
        SELECT set_config('db_roles.role', ${app.role}, true),
               set_config('db_roles.schema', ${schema}, true),
               set_config('db_roles.functions', ${APP_FUNCTIONS}, true),
               set_config('db_roles.verifier', ${verifier}, true),
               set_config('db_roles.password_when', ${passwordWhen}, true),
               set_config('db_roles.statement_timeout', ${APP_ROLE_TIMEOUTS.statementTimeout}, true),
               set_config('db_roles.idle_timeout', ${APP_ROLE_TIMEOUTS.idleInTransactionSessionTimeout}, true)`;
      await tx.$executeRaw`
        DO $$
        DECLARE
          app_role text := current_setting('db_roles.role');
          app_schema text := current_setting('db_roles.schema');
          verifier text := current_setting('db_roles.verifier');
          password_when text := current_setting('db_roles.password_when');
          created boolean := false;
          password_state text := 'kept';
          timeouts_state text := 'applied';
          routine regprocedure;
          callable boolean;
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
            BEGIN
              EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION', app_role);
              created := true;
            EXCEPTION WHEN insufficient_privilege THEN
              PERFORM set_config('db_roles.status', json_build_object('createDenied', true)::text, true);
              RETURN;
            END;
          END IF;
          IF password_when = 'always' OR (password_when = 'on-create' AND created) THEN
            BEGIN
              EXECUTE format('ALTER ROLE %I WITH LOGIN PASSWORD %L', app_role, verifier);
              password_state := 'applied';
            EXCEPTION WHEN insufficient_privilege THEN
              password_state := 'denied';
            END;
          END IF;
          BEGIN
            EXECUTE format('ALTER ROLE %I IN DATABASE %I SET statement_timeout = %L',
                           app_role, current_database(), current_setting('db_roles.statement_timeout'));
            EXECUTE format('ALTER ROLE %I IN DATABASE %I SET idle_in_transaction_session_timeout = %L',
                           app_role, current_database(), current_setting('db_roles.idle_timeout'));
          EXCEPTION WHEN insufficient_privilege THEN
            timeouts_state := 'denied';
          END;

          -- The schema, USAGE and nothing else: a schema made again (DROP SCHEMA public CASCADE;
          -- CREATE SCHEMA public, to restore a backup) has no grants at all, and a CREATE given before
          -- would let the role make tables and functions of its own there. The tables, exactly SELECT,
          -- INSERT, UPDATE and DELETE: REVOKE ALL first takes away whatever else it had (TRUNCATE,
          -- which row-level security does not hold, REFERENCES, TRIGGER, MAINTAIN). The sequences,
          -- what nextval needs (no setval). A REVOKE takes away only what the owner gave: what comes
          -- from PUBLIC, from another role or from another grantor, checkAppRole finds.
          EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', app_schema, app_role);
          EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', app_schema, app_role);
          EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', app_schema, app_role);
          EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', app_schema, app_role);
          EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', app_schema, app_role);
          EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', app_schema, app_role);
          -- The history of the migrations is only for the owner.
          IF to_regclass(format('%I.%I', app_schema, '_prisma_migrations')) IS NOT NULL THEN
            EXECUTE format('REVOKE ALL ON %I.%I FROM %I', app_schema, '_prisma_migrations', app_role);
          END IF;
          -- The audit and the alerts are only read and added to.
          IF to_regclass(format('%I.%I', app_schema, 'AuditLog')) IS NOT NULL THEN
            EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %I.%I FROM %I', app_schema, 'AuditLog', app_role);
          END IF;
          IF to_regclass(format('%I.%I', app_schema, 'Alert')) IS NOT NULL THEN
            EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %I.%I FROM %I', app_schema, 'Alert', app_role);
          END IF;
          -- The functions: only its own (closeFunctions takes them away from every other role). Those of
          -- an extension someone installed in this schema are not of this application.
          FOR routine, callable IN
            SELECT p.oid::regprocedure, p.proname ~ current_setting('db_roles.functions')
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = app_schema
              AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
          LOOP
            BEGIN
              EXECUTE format('REVOKE ALL ON ROUTINE %s FROM %I', routine, app_role);
              IF callable THEN
                EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO %I', routine, app_role);
              END IF;
            EXCEPTION WHEN insufficient_privilege THEN
              -- A function of another user: checkAppRole says what is missing or is more.
              NULL;
            END;
          END LOOP;
          -- The database, no CREATE: with it the role would make schemas of its own, and in them
          -- tables and functions. CONNECT and TEMPORARY stay, as PUBLIC has them. A user of
          -- DIRECT_DATABASE_URL that does not own the database revokes only what it gave: for the rest
          -- PostgreSQL gives a WARNING, not an error, as it has CONNECT (it could not have connected
          -- otherwise); checkAppRole finds a CREATE that is left.
          EXECUTE format('REVOKE CREATE ON DATABASE %I FROM %I', current_database(), app_role);
          -- The tables and sequences the next migrations make get the same grants as they are created,
          -- and only those: REVOKE ALL first takes away broader defaults given before, both those for
          -- every schema (without IN SCHEMA), which a new table gets on top of the ones of its schema,
          -- and those of this schema. Where there is nothing to take away, PostgreSQL adds no row to
          -- pg_default_acl. Without FOR ROLE: the defaults of the role running this, the owner, the
          -- one that migrates, whatever its name.
          EXECUTE format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM %I', app_role);
          EXECUTE format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM %I', app_role);
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', app_schema, app_role);
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', app_schema, app_role);
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', app_schema, app_role);
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I', app_schema, app_role);
          -- The functions they make, for nobody: the next start gives the role of the app its own.
          EXECUTE format('ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM %I', app_role);
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM %I', app_schema, app_role);

          PERFORM set_config('db_roles.status',
                             json_build_object('created', created, 'password', password_state, 'timeouts', timeouts_state)::text, true);
        END
        $$`;
      const [{ status }] = await tx.$queryRaw<{ status: string }[]>`SELECT current_setting('db_roles.status') AS status`;
      const done = JSON.parse(status) as Pick<Prepared, 'createDenied' | 'created' | 'password' | 'timeouts'>;
      if (done.createDenied) return { ...done, tables: 0, sequences: 0, functions: 0, others: [] };
      // What it could not take away stops the start later (checkAppRole).
      await closeFunctions(tx, schema);
      const [counts] = await tx.$queryRaw<{ tables: number; sequences: number; functions: number }[]>`
        SELECT count(*) FILTER (WHERE c.relkind IN ('r', 'p'))::int AS tables, count(*) FILTER (WHERE c.relkind = 'S')::int AS sequences,
               (SELECT count(*) FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
                WHERE s.nspname = ${schema} AND p.proname ~ ${APP_FUNCTIONS})::int AS functions
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${schema} AND c.relname <> ALL (${[MIGRATIONS_TABLE, ...APPEND_ONLY_TABLES]}::text[])`;
      // Whoever else may read or write these tables: the REVOKEs above are for the role of the app
      // only. The role this installation used before (another APP_DB_USER, or the one of a
      // DATABASE_URL) keeps its grants and its default privileges until someone takes them away,
      // and with them the data of this installation (README, "Base de datos"). Grantee 0 is PUBLIC.
      const others = await tx.$queryRaw<{ grantee: string }[]>`
        WITH app AS (SELECT oid FROM pg_roles WHERE rolname = ${app.role}),
        grants AS (
          SELECT a.grantee
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(c.relacl) a
          WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p', 'S') AND a.grantee <> c.relowner
          UNION
          SELECT a.grantee
          FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
          WHERE (d.defaclnamespace = 0 OR d.defaclnamespace = (SELECT oid FROM pg_namespace WHERE nspname = ${schema})) AND a.grantee <> d.defaclrole
        )
        SELECT CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(g.grantee)::text END AS grantee
        FROM grants g WHERE g.grantee NOT IN (SELECT oid FROM app) ORDER BY 1`;
      return { ...done, ...counts, others: others.map((row) => row.grantee) };
    },
    LOCK_WAIT,
  );
}

/**
 * Takes the functions of the schema away from every role of the server (PUBLIC), in the transaction
 * `tx`, which has DB_ROLES_LOCK. Answers the names of the ones it could not: those of another user.
 *
 * PostgreSQL lets every role call a new function, and a backup made with --no-privileges gives that
 * back when it is restored, whatever the migrations revoked: another role could then write rows of the
 * audit through audit_insert_global, which runs as the owner. The functions of an extension someone
 * installed in this schema are left as they are: they are not of this application, and their operators
 * stop working without EXECUTE.
 */
async function closeFunctions(tx: Pick<PrismaClient, '$queryRaw' | '$executeRaw'>, schema: string): Promise<string[]> {
  await tx.$executeRaw`SELECT set_config('db_roles.schema', ${schema}, true)`;
  await tx.$executeRaw`
    DO $$
    DECLARE
      app_schema text := current_setting('db_roles.schema');
      routine regprocedure;
    BEGIN
      FOR routine IN
        SELECT p.oid::regprocedure
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = app_schema AND has_function_privilege('public', p.oid, 'EXECUTE')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      LOOP
        BEGIN
          EXECUTE format('REVOKE ALL ON ROUTINE %s FROM PUBLIC', routine);
        EXCEPTION WHEN insufficient_privilege THEN
          -- Of another user, as when PostgreSQL only warns: it is among the ones answered below.
          NULL;
        END;
      END LOOP;
      -- The ones the owner makes later. That every role may call a new function is a default of
      -- PostgreSQL for every schema, which only the form without IN SCHEMA takes away (a REVOKE … IN
      -- SCHEMA takes away only a default given in that schema). It holds for an extension the owner
      -- installs later too: a migration that adds one has to GRANT EXECUTE on its functions.
      ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM PUBLIC', app_schema);
    END
    $$`;
  const open = await tx.$queryRaw<{ name: string }[]>`
    SELECT DISTINCT p.proname::text AS name
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = ${schema} AND has_function_privilege('public', p.oid, 'EXECUTE')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    ORDER BY 1`;
  return open.map(({ name }) => name);
}

/**
 * The message of an error of Prisma on one line, without the lines that only say which call of
 * Prisma failed or ask to check the credentials. Neither Prisma nor PostgreSQL put a password in it.
 */
const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error))
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^Invalid `.*` invocation/.test(line) && !/^Please make sure/.test(line))
    .join(' ');

/** The privileges of the role of the app on a table or a sequence of the schema, as has_table_privilege and has_sequence_privilege say. */
export interface RelationPrivileges {
  name: string;
  sequence: boolean;
  granted: string[];
}

/** Who may call a function of the schema: the role of the app, as has_function_privilege says, and every role of the server (PUBLIC). `wanted`: it is one of APP_FUNCTIONS. */
export interface FunctionPrivileges {
  name: string;
  wanted: boolean;
  granted: boolean;
  everyone: boolean;
}

/**
 * What the role of the app lacks and has beyond its grants, each as «privileges en «relation»»: on
 * every table but the history of the migrations, the audit and the alerts, exactly SELECT, INSERT, UPDATE
 * and DELETE; on that history, nothing; on the audit and the alerts, SELECT and INSERT; on every sequence, USAGE and
 * SELECT; on the functions, EXECUTE on its own ones, and on none for every role of the server; on the
 * schema, USAGE and not CREATE; on the database, not CREATE (CONNECT and TEMPORARY, which PUBLIC has,
 * are not looked at).
 */
export function privilegeProblems(
  relations: RelationPrivileges[],
  schema: { usage: boolean; create: boolean },
  database: { create: boolean },
  functions: FunctionPrivileges[] = [],
): { missing: string[]; extra: string[] } {
  const missing = schema.usage ? [] : ['USAGE en el esquema'];
  const extra = [...(database.create ? ['CREATE en la base de datos'] : []), ...(schema.create ? ['CREATE en el esquema'] : [])];
  for (const { name, sequence, granted } of relations) {
    const ofTable = APPEND_ONLY_TABLES.includes(name) ? APP_APPEND_ONLY_PRIVILEGES : APP_TABLE_PRIVILEGES;
    const wanted = sequence ? APP_SEQUENCE_PRIVILEGES : name === MIGRATIONS_TABLE ? [] : ofTable;
    const lacking = wanted.filter((privilege) => !granted.includes(privilege));
    const beyond = granted.filter((privilege) => !wanted.includes(privilege));
    if (lacking.length) missing.push(`${lacking.join(', ')} en «${name}»`);
    if (beyond.length) extra.push(`${beyond.join(', ')} en «${name}»`);
  }
  for (const { name, wanted, granted, everyone } of functions) {
    if (wanted && !granted) missing.push(`EXECUTE en la función «${name}»`);
    // Even where the app may call it: PUBLIC is any other role of the server too.
    if (everyone) extra.push(`EXECUTE para PUBLIC en la función «${name}»`);
    else if (granted && !wanted) extra.push(`EXECUTE en la función «${name}»`);
  }
  return { missing, extra };
}

/** The first items of a list for the log, and how many more there are. */
const someOf = (items: string[], shown = 5): string => (items.length > shown ? `${items.slice(0, shown).join('; ')} y ${items.length - shown} más` : items.join('; '));

/**
 * Connects as the app, as the API is about to, and checks what the API will really have, whatever
 * the start did: the password works (a wrong verifier or a role that cannot log in shows now, with
 * its reason, and not as the API fails to start); the role is held by row-level security and cannot
 * change the tables (refuseUnfit); and its privileges are exactly those of the app. These last may
 * differ from the grants the start gave: PostgreSQL only warns, and Prisma drops the warning, when an
 * owner that is not one (DIRECT_DATABASE_URL of a user that does not own the tables) grants nothing,
 * and the REVOKEs of the start leave what comes from PUBLIC, from another role or from another grantor.
 */
async function checkAppRole(app: Exclude<AppRole, { mode: 'owner' }>, schema: string): Promise<void> {
  const client = new PrismaClient({ datasourceUrl: app.url });
  try {
    let user: string | undefined;
    try {
      [{ user }] = await client.$queryRaw<{ user: string }[]>`SELECT current_user::text AS "user"`;
    } catch (error) {
      const fix =
        app.mode === 'managed'
          ? ''
          : ' Si cambiaste la contraseña en DATABASE_URL, cámbiala también en PostgreSQL (ALTER ROLE … PASSWORD): el arranque solo la pone al crear el rol.';
      throw new DbRolesError(`La API no podría conectarse como «${app.role}»: ${errorText(error)}${fix}`);
    }
    if (user !== app.role) throw new DbRolesError(`Con la URL de la API, la base de datos dice que el usuario es «${user ?? '?'}» y no «${app.role}».`);
    const facts = await roleFacts(client, app.role, schema);
    if (!facts) throw new DbRolesError(`Con la URL de la API, la base de datos no encuentra el rol «${app.role}».`);
    refuseUnfit(app, schema, facts);

    // MAINTAIN exists from PostgreSQL 17; on an older server has_table_privilege refuses the name.
    const relations = await client.$queryRaw<RelationPrivileges[]>`
      SELECT c.relname::text AS name, c.relkind = 'S' AS "sequence",
             ARRAY(SELECT p FROM unnest(CASE WHEN c.relkind = 'S' THEN ARRAY['USAGE', 'SELECT', 'UPDATE']
                                             ELSE ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] ||
                                                  CASE WHEN current_setting('server_version_num')::int >= 170000 THEN ARRAY['MAINTAIN'] ELSE ARRAY[]::text[] END
                                        END) AS p
                   WHERE CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, p) ELSE has_table_privilege(c.oid, p) END) AS granted
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p', 'S') ORDER BY c.relname`;
    const [onSchema] = await client.$queryRaw<{ usage: boolean; create: boolean }[]>`
      SELECT has_schema_privilege(n.oid, 'USAGE') AS usage, has_schema_privilege(n.oid, 'CREATE') AS create FROM pg_namespace n WHERE n.nspname = ${schema}`;
    const [onDatabase] = await client.$queryRaw<{ create: boolean; name: string }[]>`
      SELECT has_database_privilege(current_database()::text, 'CREATE') AS create, quote_ident(current_database())::text AS name`;
    // The functions of an extension are not of this application (prepareRole).
    const functions = await client.$queryRaw<FunctionPrivileges[]>`
      SELECT p.proname::text AS name, p.proname ~ ${APP_FUNCTIONS} AS wanted, has_function_privilege(p.oid, 'EXECUTE') AS granted,
             has_function_privilege('public', p.oid, 'EXECUTE') AS everyone
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ${schema}
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      ORDER BY p.proname`;
    const { missing, extra } = privilegeProblems(relations, onSchema ?? { usage: false, create: false }, onDatabase, functions);
    if (missing.length || extra.length) {
      throw new DbRolesError(
        [
          `Los permisos de «${app.role}» en la base de datos y en su esquema «${schema}» no son los de la API.`,
          missing.length &&
            `Le faltan: ${someOf(missing)}. Si el usuario de DIRECT_DATABASE_URL no es el dueño de las tablas ni superusuario, PostgreSQL no hace sus GRANT ` +
              'y solo da un aviso: usa la URL del dueño.',
          extra.length &&
            `Le sobran: ${someOf(extra)}. El arranque quita los que dio el dueño; estos le llegan de PUBLIC, de otro rol del que es miembro o de un GRANT ` +
              'de otro usuario: quítalos con REVOKE (hasta PostgreSQL 14, PUBLIC tiene CREATE en el esquema public: REVOKE CREATE ON SCHEMA public FROM PUBLIC).',
          onDatabase.create &&
            `Si CREATE en la base de datos le llega de PUBLIC, quítalo como dueño de la base de datos o como superusuario: REVOKE CREATE ON DATABASE ${onDatabase.name} FROM PUBLIC.`,
        ]
          .filter(Boolean)
          .join(' '),
      );
    }
  } catch (error) {
    if (error instanceof DbRolesError) throw error;
    throw new DbRolesError(`No se pudo verificar el rol «${app.role}» con la URL de la API: ${errorText(error)}`);
  } finally {
    await client.$disconnect();
  }
}

/**
 * Prepares the role the API connects as, and answers the URL it connects with (docs/multi-tenant.md,
 * 3.6). `env` gives the connections and the role:
 *   - DIRECT_DATABASE_URL: the owner of the tables (DATABASE_URL when it is missing);
 *   - DATABASE_URL, when set: the role of the app and its password come from it. If its user is the
 *     owner, no role is prepared and the log warns that row-level security does not hold the API; the
 *     functions are still taken away from every other role of the server (closeFunctions);
 *   - otherwise APP_DB_USER (default support_app), with APP_DB_PASSWORD or, when empty, a password
 *     derived from APP_SECRET. The URL is the owner's with that role and password, and only the
 *     parameters of APP_URL_PARAMETERS.
 * `log` gets each line of what it did, in Spanish. Throws DbRolesError when it cannot.
 */
export async function ensureDbRoles(env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = () => undefined): Promise<string> {
  const { ownerUrl, schema, app, notices } = planDbRoles(env);
  notices.forEach((notice) => log(notice));
  const owner = new PrismaClient({ datasourceUrl: ownerUrl });
  try {
    const [{ user, database }] = await owner.$queryRaw<{ user: string; database: string }[]>`
      SELECT current_user::text AS "user", current_database()::text AS "database"`;
    if (app.mode === 'owner' || app.role === user) {
      if (app.mode === 'managed') {
        throw new DbRolesError(
          `APP_DB_USER es «${user}», el usuario dueño de las tablas de DIRECT_DATABASE_URL: la API necesita un rol aparte. Usa otro nombre (por defecto, ${DEFAULT_APP_DB_USER}).`,
        );
      }
      log(
        `AVISO: DATABASE_URL usa el usuario dueño de las tablas («${user}»): la API se conecta como él y la seguridad por filas (RLS) no la protege. ` +
          'No se prepara ningún rol. Para que la API use un rol propio, quita DATABASE_URL y deja DIRECT_DATABASE_URL: el arranque crea uno.',
      );
      const open = await owner.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${DB_ROLES_LOCK}::bigint)`;
        return closeFunctions(tx, schema);
      }, LOCK_WAIT);
      if (open.length) {
        log(
          `AVISO: «${user}» no pudo quitarles a los demás usuarios del servidor el permiso de llamar a estas funciones en el esquema «${schema}»: ` +
            `${someOf(open.map((name) => `«${name}»`))}. Son de otro usuario: quítalo como su dueño o como superusuario, con REVOKE EXECUTE ON FUNCTION … FROM PUBLIC.`,
        );
      }
      return app.url;
    }

    const prepared = await prepareRole(owner, schema, app);
    if (prepared.createDenied) {
      throw new DbRolesError(
        `El usuario dueño de las tablas («${user}») no puede crear el rol «${app.role}»: le falta CREATEROLE. Pide a quien administra el servidor ` +
          `de PostgreSQL que cree el rol (CREATE ROLE ${await sqlIdentifier(owner, app.role)} LOGIN PASSWORD '…'), y pon su URL en DATABASE_URL.`,
      );
    }
    const password = {
      applied: `contraseña aplicada (${app.mode === 'explicit' ? 'la de DATABASE_URL' : app.source === 'APP_SECRET' ? 'derivada de APP_SECRET' : 'la de APP_DB_PASSWORD'})`,
      kept: 'su contraseña no se toca: es la de DATABASE_URL',
      denied: 'su contraseña no cambió',
    }[prepared.password];
    log(`Rol «${app.role}»: ${prepared.created ? 'creado' : 'ya existía'}, ${password}.`);
    if (prepared.password === 'denied') {
      log(
        `AVISO: el usuario dueño de las tablas («${user}») no puede cambiar la contraseña de «${app.role}» (le falta CREATEROLE sobre ese rol): se queda la que tenía.`,
      );
    }
    if (prepared.timeouts === 'applied') {
      log(
        `Tiempos límite de «${app.role}» en la base «${database}»: statement_timeout ${APP_ROLE_TIMEOUTS.statementTimeout}, ` +
          `idle_in_transaction_session_timeout ${APP_ROLE_TIMEOUTS.idleInTransactionSessionTimeout}.`,
      );
    } else {
      log(
        `AVISO: el usuario dueño de las tablas («${user}») no puede fijar los tiempos límite de «${app.role}» (le falta CREATEROLE sobre ese rol): ` +
          'una consulta o una transacción colgada de la API no se corta sola.',
      );
    }
    log(
      `Permisos aplicados en el esquema «${schema}»: SELECT, INSERT, UPDATE y DELETE en ${prepared.tables} tablas, SELECT e INSERT en AuditLog (la auditoría) y en Alert (las alertas), ` +
        `USAGE en ${prepared.sequences} secuencias y EXECUTE en ${prepared.functions} ${prepared.functions === 1 ? 'función' : 'funciones'}; ` +
        'sin TRUNCATE, REFERENCES ni TRIGGER, y sin acceso a _prisma_migrations.',
    );
    if (prepared.others.length) {
      const [has, reads, one] = prepared.others.length > 1 ? ['tienen', 'leen o escriben', 'alguno'] : ['tiene', 'lee o escribe', 'ese rol'];
      log(
        `AVISO: además de «${app.role}», ${prepared.others.map((role) => `«${role}»`).join(', ')} ${has} permisos sobre tablas o secuencias del ` +
          `esquema «${schema}», o privilegios por defecto sobre las que se creen: ${reads} estos datos sin pasar por la API. Si ${one} es el usuario ` +
          'de otra instalación, o el que esta usaba antes, quítaselos (README, «Base de datos»).',
      );
    }
  } catch (error) {
    if (error instanceof DbRolesError) throw error;
    throw new DbRolesError(`No se pudo preparar el rol de la API con la conexión de DIRECT_DATABASE_URL: ${errorText(error)}`);
  } finally {
    await owner.$disconnect();
  }

  await checkAppRole(app, schema);
  log(`Verificado: la API se conecta como «${app.role}», sin SUPERUSER ni BYPASSRLS, sin ser dueño de nada y con exactamente esos permisos.`);
  return app.url;
}

/** The options of the command (runDbRoles). */
const OPTIONS: ReadonlySet<string> = new Set(['--no-url', '--check-urls']);

/**
 * `node dist/db-roles.js [--no-url | --check-urls]`, with the environment `env`: answers the exit code.
 * Writes the URL of the app with `url` (stdout), for api/docker-entrypoint.sh; with --no-url, nothing
 * there (`npm run db:roles` in development, where api/.env already has it). --check-urls only checks
 * the URLs and their pool, without connecting (checkUrls): what the entrypoint runs before the
 * migrations. Each line of the log goes to `log` (stderr), with the prefix [db-roles]; the reason
 * of a failure too, never with a URL or a password.
 */
export async function runDbRoles(args: string[], env: NodeJS.ProcessEnv, write: { url: (text: string) => void; log: (line: string) => void }): Promise<number> {
  const log = (line: string): void => write.log(`[db-roles] ${line}`);
  const unknown = args.filter((arg) => !OPTIONS.has(arg));
  if (unknown.length) {
    log(`ERROR: opción no reconocida: ${unknown.join(' ')}. Uso: node dist/db-roles.js [--no-url | --check-urls]`);
    return 1;
  }
  try {
    if (args.includes('--check-urls')) {
      checkUrls(env);
      return 0;
    }
    const url = await ensureDbRoles(env, log);
    if (!args.includes('--no-url')) write.url(`${url}\n`);
    return 0;
  } catch (error) {
    log(`ERROR: ${error instanceof DbRolesError ? error.message : errorText(error)}`);
    return 1;
  }
}

async function main(args: string[]): Promise<void> {
  // stdout is the URL and nothing else, since the shell takes all of it: whatever a library prints
  // with console goes to stderr with the rest of the log.
  console.log = (...values: unknown[]) => console.error(...values);
  console.info = (...values: unknown[]) => console.error(...values);
  console.debug = (...values: unknown[]) => console.error(...values);
  process.exitCode = await runDbRoles(args, process.env, { url: (text) => process.stdout.write(text), log: (line) => console.error(line) });
}

if (require.main === module) void main(process.argv.slice(2));
