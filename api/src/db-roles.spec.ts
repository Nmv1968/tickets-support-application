import { createHash, createHmac } from 'node:crypto';
import {
  DEFAULT_APP_DB_USER,
  DbRolesError,
  appDatabaseUrl,
  checkUrls,
  derivedPassword,
  ensureDbRoles,
  ownerOnlyParameters,
  planDbRoles,
  privilegeProblems,
  runDbRoles,
  saslPrep,
  scramVerifier,
  stableUnderSaslPrep,
} from './db-roles';

// What db-roles.ts decides from the variables, and the verifier it gives PostgreSQL, without a
// database. What it does on a real PostgreSQL (the role, its grants, its time limits, a restore, the
// starts at once) is in database/db-roles.db-spec.ts; the start of the container with each set of
// variables, in `node scripts/stack.mjs entrypoint-check` of e2e/.

const OWNER = 'postgresql://support:owner-pass@db:5432/support?schema=public&connection_limit=10&pool_timeout=10';
const SECRET = 'a'.repeat(64);

describe('the URL of the app', () => {
  it('is the one of the owner with the role and the password of the app, its parameters kept', () => {
    const url = new URL(appDatabaseUrl(OWNER, 'support_app', 'secreto'));

    expect(url.username).toBe('support_app');
    expect(url.password).toBe('secreto');
    expect(`${url.protocol}//${url.host}${url.pathname}`).toBe('postgresql://db:5432/support');
    expect(Object.fromEntries(url.searchParams)).toEqual({ schema: 'public', connection_limit: '10', pool_timeout: '10' });
  });

  // The setters of URL leave a "%" as it is, which Prisma would then read as the start of an escape.
  it('carries any character of the password, as Prisma decodes it', () => {
    const password = 'p@ss:w/rd#%25x?&= ñ';

    const url = new URL(appDatabaseUrl(OWNER, 'support_app', password));

    expect(decodeURIComponent(url.password)).toBe(password);
    expect(url.searchParams.get('schema')).toBe('public');
  });

  // A managed PostgreSQL with a certificate of the owner as a client, and options of the owner that
  // would win over the time limits of the role of the app.
  it('keeps where the server is and how to reach it, and leaves the certificate of the owner, its password and its options behind', () => {
    const owner =
      `${OWNER}&sslmode=require&sslaccept=strict&sslcert=%2Fcerts%2Fca.pem&connect_timeout=5&application_name=soporte` +
      '&sslidentity=%2Fcerts%2Fowner.p12&sslpassword=clave-del-p12&options=-c%20statement_timeout%3D0&otro=1&sslpassword=repetida';

    const url = new URL(appDatabaseUrl(owner, 'support_app', 'secreto'));

    expect(Object.fromEntries(url.searchParams)).toEqual({
      schema: 'public',
      connection_limit: '10',
      pool_timeout: '10',
      sslmode: 'require',
      sslaccept: 'strict',
      sslcert: '/certs/ca.pem',
      connect_timeout: '5',
      application_name: 'soporte',
    });
    expect(url.href).not.toContain('clave-del-p12');
    expect(url.href).not.toContain('repetida');
    expect(ownerOnlyParameters(owner)).toEqual(['sslidentity', 'sslpassword', 'options', 'otro']);
    expect(ownerOnlyParameters(OWNER)).toEqual([]);
  });
});

describe('the role the variables ask for', () => {
  it('without DATABASE_URL, is support_app with a password derived from APP_SECRET, on the server of DIRECT_DATABASE_URL', () => {
    const { ownerUrl, schema, app, notices } = planDbRoles({ DIRECT_DATABASE_URL: OWNER, APP_SECRET: SECRET });

    expect(ownerUrl).toBe(OWNER);
    expect(schema).toBe('public');
    expect(app).toEqual({
      mode: 'managed',
      role: DEFAULT_APP_DB_USER,
      password: derivedPassword(SECRET),
      source: 'APP_SECRET',
      url: appDatabaseUrl(OWNER, DEFAULT_APP_DB_USER, derivedPassword(SECRET)),
    });
    expect(notices).toEqual([]);
  });

  it('says which parameters of DIRECT_DATABASE_URL the URL of the API leaves out, by name only', () => {
    const { app, notices } = planDbRoles({ DIRECT_DATABASE_URL: `${OWNER}&sslidentity=%2Fcerts%2Fowner.p12&sslpassword=clave-del-p12`, APP_SECRET: SECRET });

    expect(new URL(app.url).searchParams.has('sslpassword')).toBe(false);
    expect(notices).toEqual([
      expect.stringMatching(/^AVISO: la URL de la API no lleva estos parámetros de DIRECT_DATABASE_URL: sslidentity, sslpassword\. .* DATABASE_URL\.$/),
    ]);
    expect(notices.join()).not.toContain('clave-del-p12');
  });

  it('takes the name of APP_DB_USER and the password of APP_DB_PASSWORD', () => {
    const { app } = planDbRoles({ DIRECT_DATABASE_URL: OWNER, APP_SECRET: SECRET, APP_DB_USER: ' soporte2_app ', APP_DB_PASSWORD: 'otra' });

    expect(app).toMatchObject({ mode: 'managed', role: 'soporte2_app', password: 'otra', source: 'APP_DB_PASSWORD' });
  });

  it('derives a password of its own from each APP_SECRET, always the same for one, and none from nothing', () => {
    expect(derivedPassword(SECRET)).toMatch(/^[0-9a-f]{64}$/);
    expect(derivedPassword(SECRET)).toBe(derivedPassword(SECRET));
    expect(derivedPassword(`${SECRET}b`)).not.toBe(derivedPassword(SECRET));
    expect(() => planDbRoles({ DIRECT_DATABASE_URL: OWNER })).toThrow(
      new DbRolesError('Falta APP_SECRET (o APP_DB_PASSWORD): de ahí sale la contraseña del rol con que la API se conecta a la base de datos.'),
    );
  });

  it('takes the role and its password from DATABASE_URL when it names one of its own, and applies no password of APP_SECRET', () => {
    const own = 'postgresql://custom_app:p%40ss%25word@db:5432/support?schema=public';

    const { ownerUrl, app } = planDbRoles({ DIRECT_DATABASE_URL: OWNER, DATABASE_URL: own, APP_SECRET: SECRET, APP_DB_USER: 'ignored' });

    expect(ownerUrl).toBe(OWNER);
    expect(app).toEqual({ mode: 'explicit', url: own, role: 'custom_app', password: 'p@ss%word' });
  });

  it('prepares nothing when DATABASE_URL is the owner: an installation from before the two URLs', () => {
    // Without DIRECT_DATABASE_URL (the entrypoint copies DATABASE_URL into it, or it is not there).
    expect(planDbRoles({ DATABASE_URL: OWNER }).app).toEqual({ mode: 'owner', url: OWNER });
    expect(planDbRoles({ DATABASE_URL: OWNER, DIRECT_DATABASE_URL: OWNER }).app).toEqual({ mode: 'owner', url: OWNER });
    // The same user with other parameters.
    const sameUser = 'postgresql://support:owner-pass@db:5432/support?schema=public&connection_limit=5';
    expect(planDbRoles({ DATABASE_URL: sameUser, DIRECT_DATABASE_URL: OWNER }).app).toEqual({ mode: 'owner', url: sameUser });
  });

  it('takes the schema of the URL of the owner', () => {
    expect(planDbRoles({ DIRECT_DATABASE_URL: 'postgresql://support:x@db/support?schema=soporte', APP_SECRET: SECRET }).schema).toBe('soporte');
    expect(planDbRoles({ DIRECT_DATABASE_URL: 'postgresql://support:x@db/support', APP_SECRET: SECRET }).schema).toBe('public');
  });

  it('refuses what it cannot use, with a message that never repeats a URL', () => {
    const refused = (env: NodeJS.ProcessEnv): string => {
      try {
        planDbRoles(env);
      } catch (error) {
        expect(error).toBeInstanceOf(DbRolesError);
        return (error as Error).message;
      }
      throw new Error('planDbRoles did not refuse');
    };

    expect(refused({ APP_SECRET: SECRET })).toMatch(/^Falta DIRECT_DATABASE_URL \(o DATABASE_URL\)/);
    const notUrl = refused({ DIRECT_DATABASE_URL: 'not a url with secret-pass', APP_SECRET: SECRET });
    expect(notUrl).toMatch(/^DIRECT_DATABASE_URL no es una URL de PostgreSQL válida/);
    expect(notUrl).not.toContain('secret-pass');
    const badEscape = refused({ DIRECT_DATABASE_URL: OWNER, DATABASE_URL: 'postgresql://app:bad%zzpass@db/support' });
    expect(badEscape).toMatch(/^DATABASE_URL no es una URL de PostgreSQL válida/);
    expect(badEscape).not.toContain('zzpass');
    expect(refused({ DIRECT_DATABASE_URL: OWNER, DATABASE_URL: 'postgresql://db:5432/support' })).toMatch(/^DATABASE_URL no dice con qué usuario/);
    for (const name of ['pg_app', 'soporte-app', '1app', 'sóporte', 'a'.repeat(64)]) {
      expect(refused({ DIRECT_DATABASE_URL: OWNER, APP_SECRET: SECRET, APP_DB_USER: name })).toMatch(/^APP_DB_USER \(«.*»\) no sirve como nombre del rol/);
    }
  });

  it('fails before any connection when the variables do not say enough', async () => {
    await expect(ensureDbRoles({})).rejects.toThrow(DbRolesError);
  });

  // docker-compose.yml writes DB_CONNECTION_LIMIT and DB_POOL_TIMEOUT into the URL as they come.
  it('refuses a pool without connections, a wait without end or a value that is not a number, in either URL', () => {
    const owner = (query: string): string => `postgresql://support:owner-pass@db:5432/support?schema=public&${query}`;

    expect(() => planDbRoles({ DIRECT_DATABASE_URL: owner('connection_limit=10&pool_timeout=0'), APP_SECRET: SECRET })).toThrow(
      new DbRolesError(
        'pool_timeout de DIRECT_DATABASE_URL («0») no sirve: tiene que ser un número entero desde 1 (con 0, una solicitud esperaría sin fin a que se libere una conexión). ' +
          'En docker-compose.yml sale de DB_POOL_TIMEOUT.',
      ),
    );
    expect(() => planDbRoles({ DIRECT_DATABASE_URL: owner('connection_limit=0'), APP_SECRET: SECRET })).toThrow(
      /^connection_limit de DIRECT_DATABASE_URL .* DB_CONNECTION_LIMIT\.$/,
    );
    for (const value of ['', 'diez', '-5', '2.5', '1e3', '10 ']) {
      expect(() => planDbRoles({ DIRECT_DATABASE_URL: owner(`connection_limit=${encodeURIComponent(value)}`), APP_SECRET: SECRET })).toThrow(DbRolesError);
    }
    expect(() => planDbRoles({ DIRECT_DATABASE_URL: OWNER, DATABASE_URL: 'postgresql://app:clave@db:5432/support?pool_timeout=0' })).toThrow(
      /^pool_timeout de DATABASE_URL/,
    );
    // With a DATABASE_URL of its own, DIRECT_DATABASE_URL still applies the migrations, and the
    // docker-compose.yml of the repository still writes DB_CONNECTION_LIMIT into it.
    expect(() => planDbRoles({ DIRECT_DATABASE_URL: owner('connection_limit=diez'), DATABASE_URL: 'postgresql://app:clave@db:5432/support' })).toThrow(
      /^connection_limit de DIRECT_DATABASE_URL \(«diez»\) .* DB_CONNECTION_LIMIT\.$/,
    );
    // And so it does with a DATABASE_URL of the owner besides it, as a docker-compose.override.yml adds one.
    expect(() => planDbRoles({ DIRECT_DATABASE_URL: owner('pool_timeout=0'), DATABASE_URL: 'postgresql://support:x@db:5432/support' })).toThrow(
      /^pool_timeout de DIRECT_DATABASE_URL \(«0»\) .* DB_POOL_TIMEOUT\.$/,
    );
    // Prisma reads every occurrence and keeps the last, and the URL of the app keeps them all.
    expect(() => planDbRoles({ DIRECT_DATABASE_URL: owner('connection_limit=10&connection_limit=diez'), APP_SECRET: SECRET })).toThrow(
      /^connection_limit de DIRECT_DATABASE_URL \(«diez»\) /,
    );
    expect(() => planDbRoles({ DIRECT_DATABASE_URL: owner('pool_timeout=10&pool_timeout=0'), APP_SECRET: SECRET })).toThrow(/^pool_timeout de DIRECT_DATABASE_URL \(«0»\) /);
    expect(planDbRoles({ DIRECT_DATABASE_URL: owner('connection_limit=1&pool_timeout=30'), APP_SECRET: SECRET }).app.mode).toBe('managed');
    expect(planDbRoles({ DIRECT_DATABASE_URL: owner('connection_limit=5&connection_limit=10'), APP_SECRET: SECRET }).app.mode).toBe('managed');
    expect(planDbRoles({ DIRECT_DATABASE_URL: 'postgresql://support:x@db/support', APP_SECRET: SECRET }).app.mode).toBe('managed');
  });

  // Prisma takes pool_timeout=0 (no limit), and an installation from before DIRECT_DATABASE_URL may
  // have started with it for years: it must still start, as the README and the CHANGELOG promise.
  it('only warns of the pool of a DATABASE_URL of the owner, which it neither makes nor changes', () => {
    const owner = (query: string): string => `postgresql://support:owner-pass@db:5432/support?schema=public&${query}`;

    const alone = planDbRoles({ DATABASE_URL: owner('connection_limit=10&pool_timeout=0') });
    expect(alone.app).toEqual({ mode: 'owner', url: owner('connection_limit=10&pool_timeout=0') });
    expect(alone.notices).toEqual([
      'AVISO: pool_timeout de DATABASE_URL («0») debería ser un número entero desde 1: con 0, una solicitud espera sin fin a que se libere una conexión. ' +
        'El arranque no lo cambia, porque es la URL del dueño de las tablas, como en una instalación de antes de DIRECT_DATABASE_URL.',
    ]);
    // The same user in both, the pool of the one the API uses.
    const both = planDbRoles({ DATABASE_URL: owner('connection_limit=0'), DIRECT_DATABASE_URL: OWNER });
    expect(both.app.mode).toBe('owner');
    expect(both.notices).toEqual([expect.stringMatching(/^AVISO: connection_limit de DATABASE_URL \(«0»\) debería ser un número entero desde 1\. /)]);
    expect(planDbRoles({ DATABASE_URL: OWNER }).notices).toEqual([]);
    // Other values Prisma reads, odd as they are ("%2B5" is "+5"), the same.
    for (const value of ['00', '010', '%2B5']) {
      expect(planDbRoles({ DATABASE_URL: owner(`pool_timeout=${value}`) }).notices).toEqual([expect.stringMatching(/^AVISO: pool_timeout de DATABASE_URL /)]);
    }
  });

  // With a value Prisma cannot read, neither `migrate deploy` nor the API ever started: there is no
  // start to keep, and the message says what Prisma's P1013 does not.
  it('refuses a pool of a DATABASE_URL of the owner that Prisma cannot read, alone or besides a DIRECT_DATABASE_URL', () => {
    const owner = (query: string): string => `postgresql://support:owner-pass@db:5432/support?schema=public&${query}`;

    expect(() => planDbRoles({ DATABASE_URL: owner('connection_limit=diez') })).toThrow(
      new DbRolesError('connection_limit de DATABASE_URL («diez») no sirve: tiene que ser un número entero desde 1.'),
    );
    // A "+" written in the URL is a space.
    for (const value of ['', '-1', '1.5', '1e3', '+5', '18446744073709551616', '99999999999999999999']) {
      expect(() => planDbRoles({ DATABASE_URL: owner(`pool_timeout=${value}`), DIRECT_DATABASE_URL: OWNER })).toThrow(/^pool_timeout de DATABASE_URL /);
    }
    // Every occurrence: Prisma stops on any it cannot read.
    expect(() => planDbRoles({ DATABASE_URL: owner('connection_limit=10&connection_limit=diez') })).toThrow(/^connection_limit de DATABASE_URL \(«diez»\) /);
    // The largest it reads, 64 bits, is only warned of.
    expect(planDbRoles({ DATABASE_URL: owner('pool_timeout=18446744073709551615') }).notices).toEqual([
      expect.stringMatching(/^AVISO: pool_timeout de DATABASE_URL /),
    ]);
  });

  // The rules of env-check.ts, applied first: the start sets this password before the API checks APP_SECRET.
  it('in production, refuses to derive the password from an APP_SECRET that is still the example or short, and the same of APP_DB_PASSWORD', () => {
    const production = { NODE_ENV: 'production', DIRECT_DATABASE_URL: OWNER };

    expect(() => planDbRoles({ ...production, APP_SECRET: 'change-me' })).toThrow(
      new DbRolesError(
        'APP_SECRET sigue con el valor de ejemplo «change-me», y de él sale la contraseña del usuario con que la API se conecta a la base de datos: ' +
          'cualquiera podría calcularla o adivinarla. Cambia APP_SECRET en el archivo .env por una cadena larga y aleatoria, como la que da "openssl rand -hex 32".',
      ),
    );
    expect(() => planDbRoles({ ...production, APP_SECRET: 'a'.repeat(31) })).toThrow(/^APP_SECRET tiene menos de 32 caracteres, y de él sale la contraseña/);
    expect(() => planDbRoles({ ...production, APP_SECRET: SECRET, APP_DB_PASSWORD: ' change-me ' })).toThrow(/^APP_DB_PASSWORD sigue con el valor de ejemplo/);
    expect(() => planDbRoles({ ...production, APP_SECRET: SECRET, APP_DB_PASSWORD: 'corta' })).toThrow(
      /^APP_DB_PASSWORD tiene menos de 32 caracteres, y es la contraseña/,
    );
    // With a password of its own, APP_SECRET gives none, and env-check.ts judges it.
    expect(planDbRoles({ ...production, APP_SECRET: 'change-me', APP_DB_PASSWORD: 'b'.repeat(32) }).app).toMatchObject({ source: 'APP_DB_PASSWORD' });
    expect(planDbRoles({ ...production, APP_SECRET: SECRET }).app).toMatchObject({ source: 'APP_SECRET' });
    // In development they pass, as env-check.ts only warns there.
    expect(planDbRoles({ DIRECT_DATABASE_URL: OWNER, APP_SECRET: 'change-me', APP_DB_PASSWORD: 'corta' }).app).toMatchObject({ password: 'corta' });
  });

  it('refuses an APP_DB_PASSWORD that SASLprep changes, which a client of PostgreSQL could hash otherwise', () => {
    for (const password of ['Ｐass\u{1f642}-larga-de-prueba-para-produccion', 'a b', 'so­porte', 'ñ']) {
      expect(() => planDbRoles({ DIRECT_DATABASE_URL: OWNER, APP_SECRET: SECRET, APP_DB_PASSWORD: password })).toThrow(
        /^APP_DB_PASSWORD tiene caracteres que la preparación de contraseñas de SCRAM \(SASLprep\) cambia/,
      );
    }
    expect(planDbRoles({ DIRECT_DATABASE_URL: OWNER, APP_SECRET: SECRET, APP_DB_PASSWORD: 'p@ss:w/rd#%25x?&= ñ' }).app).toMatchObject({
      password: 'p@ss:w/rd#%25x?&= ñ',
    });
  });
});

// api/docker-entrypoint.sh runs `node dist/db-roles.js --check-urls` before `migrate deploy`, which
// stops on a pool it cannot read with a P1013 that names neither the parameter nor its variable.
describe('the check of the URLs before the migrations (--check-urls)', () => {
  const owner = (query: string): string => `postgresql://support:owner-pass@db:5432/support?schema=public&${query}`;

  /** What `node dist/db-roles.js <args>` does with `env`: its exit code, what it writes on stdout and its log. */
  async function command(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; log: string[] }> {
    let stdout = '';
    const log: string[] = [];
    const code = await runDbRoles(args, env, { url: (text) => (stdout += text), log: (line) => log.push(line) });
    return { code, stdout, log };
  }

  it('stops with the parameter, the variable it comes from in docker-compose.yml and what it has to be, and never the URL', async () => {
    expect(await command(['--check-urls'], { DIRECT_DATABASE_URL: owner('connection_limit=diez&pool_timeout=10'), APP_SECRET: SECRET })).toEqual({
      code: 1,
      stdout: '',
      log: [
        '[db-roles] ERROR: connection_limit de DIRECT_DATABASE_URL («diez») no sirve: tiene que ser un número entero desde 1. ' +
          'En docker-compose.yml sale de DB_CONNECTION_LIMIT.',
      ],
    });
    expect(await command(['--check-urls'], { DIRECT_DATABASE_URL: owner('connection_limit=10&pool_timeout=-5') })).toEqual({
      code: 1,
      stdout: '',
      log: [
        '[db-roles] ERROR: pool_timeout de DIRECT_DATABASE_URL («-5») no sirve: tiene que ser un número entero desde 1. ' +
          'En docker-compose.yml sale de DB_POOL_TIMEOUT.',
      ],
    });
    const notUrl = await command(['--check-urls'], { DIRECT_DATABASE_URL: 'postgresql://support:owner-pass@db:puerto/support' });
    expect(notUrl).toMatchObject({ code: 1, log: [expect.stringMatching(/^\[db-roles\] ERROR: DIRECT_DATABASE_URL no es una URL de PostgreSQL válida/)] });
    expect(notUrl.log.join()).not.toContain('owner-pass');
  });

  it('checks the URL of a role of its own and the one of the owner, which applies the migrations', async () => {
    const own = 'postgresql://app:clave@db:5432/support';

    expect(await command(['--check-urls'], { DIRECT_DATABASE_URL: OWNER, DATABASE_URL: `${own}?connection_limit=0` })).toMatchObject({
      code: 1,
      log: [expect.stringMatching(/^\[db-roles\] ERROR: connection_limit de DATABASE_URL \(«0»\) no sirve/)],
    });
    expect(await command(['--check-urls'], { DIRECT_DATABASE_URL: owner('pool_timeout=diez'), DATABASE_URL: own })).toMatchObject({
      code: 1,
      log: [expect.stringMatching(/^\[db-roles\] ERROR: pool_timeout de DIRECT_DATABASE_URL \(«diez»\) no sirve/)],
    });
  });

  // The DIRECT_DATABASE_URL of docker-compose.yml and a DATABASE_URL of the owner from a
  // docker-compose.override.yml: `migrate deploy` connects through the first, the API through the second.
  it('checks the DIRECT_DATABASE_URL of its own besides a DATABASE_URL of the owner, and what Prisma cannot read in that one', async () => {
    expect(() => checkUrls({ DIRECT_DATABASE_URL: owner('connection_limit=diez'), DATABASE_URL: 'postgresql://support:x@db:5432/support' })).toThrow(
      /^connection_limit de DIRECT_DATABASE_URL \(«diez»\) no sirve: .* DB_CONNECTION_LIMIT\.$/,
    );
    expect(await command(['--check-urls'], { DIRECT_DATABASE_URL: owner('connection_limit=10&pool_timeout=0'), DATABASE_URL: owner('connection_limit=10') })).toEqual({
      code: 1,
      stdout: '',
      log: [
        '[db-roles] ERROR: pool_timeout de DIRECT_DATABASE_URL («0») no sirve: tiene que ser un número entero desde 1 ' +
          '(con 0, una solicitud esperaría sin fin a que se libere una conexión). En docker-compose.yml sale de DB_POOL_TIMEOUT.',
      ],
    });
    const notANumber = '[db-roles] ERROR: connection_limit de DATABASE_URL («diez») no sirve: tiene que ser un número entero desde 1.';
    expect(await command(['--check-urls'], { DIRECT_DATABASE_URL: OWNER, DATABASE_URL: owner('connection_limit=diez') })).toEqual({ code: 1, stdout: '', log: [notANumber] });
    // Only DATABASE_URL, which the entrypoint copies into DIRECT_DATABASE_URL.
    expect(await command(['--check-urls'], { DIRECT_DATABASE_URL: owner('connection_limit=diez'), DATABASE_URL: owner('connection_limit=diez') })).toEqual({
      code: 1,
      stdout: '',
      log: [notANumber],
    });
  });

  // An unreachable server, no APP_SECRET and an APP_DB_USER db-roles would refuse: none of that
  // is for this check, which neither connects nor prepares a role. A DATABASE_URL of the owner keeps
  // starting with a pool Prisma reads, as the whole start lets it (planDbRoles only warns).
  it('passes, writing nothing, with URLs it can read, without connecting and without the variables of the role', async () => {
    const unreachable = 'postgresql://support:owner-pass@127.0.0.1:1/support?schema=public&connection_limit=10&pool_timeout=10';

    expect(await command(['--check-urls'], { DIRECT_DATABASE_URL: unreachable, APP_DB_USER: 'pg_no' })).toEqual({ code: 0, stdout: '', log: [] });
    expect(await command(['--check-urls'], { DIRECT_DATABASE_URL: owner('pool_timeout=0'), DATABASE_URL: owner('pool_timeout=0') })).toEqual({
      code: 0,
      stdout: '',
      log: [],
    });
    expect(() => checkUrls({ DATABASE_URL: owner('connection_limit=0') })).not.toThrow();
    expect(() => checkUrls({ DIRECT_DATABASE_URL: owner('connection_limit=0') })).toThrow(DbRolesError);
  });

  it('refuses an option it does not know, before anything', async () => {
    expect(await command(['--check-url'], { DIRECT_DATABASE_URL: OWNER })).toEqual({
      code: 1,
      stdout: '',
      log: ['[db-roles] ERROR: opción no reconocida: --check-url. Uso: node dist/db-roles.js [--no-url | --check-urls]'],
    });
  });
});

describe('the privileges the role of the app ends up with', () => {
  const table = (name: string, ...granted: string[]) => ({ name, sequence: false, granted });
  const sequence = (name: string, ...granted: string[]) => ({ name, sequence: true, granted });

  it('are right with exactly SELECT, INSERT, UPDATE and DELETE on the tables, nothing on the history of the migrations, USAGE and SELECT on the sequences, and no CREATE', () => {
    expect(
      privilegeProblems(
        [table('Ticket', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'), table('_prisma_migrations'), sequence('Ticket_id_seq', 'USAGE', 'SELECT')],
        { usage: true, create: false },
        { create: false },
      ),
    ).toEqual({ missing: [], extra: [] });
  });

  it('leave the audit and the alerts without UPDATE, DELETE nor TRUNCATE, and the functions of the app to it alone', () => {
    const schema = { usage: true, create: false };
    const call = (name: string, wanted: boolean, granted: boolean, everyone = false) => ({ name, wanted, granted, everyone });

    expect(
      privilegeProblems([table('AuditLog', 'SELECT', 'INSERT'), table('Alert', 'SELECT', 'INSERT')], schema, { create: false }, [
        call('audit_insert_global', true, true),
        call('audit_log_immutable', false, false),
      ]),
    ).toEqual({ missing: [], extra: [] });
    expect(
      privilegeProblems([table('AuditLog', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'), table('Alert', 'SELECT', 'INSERT', 'DELETE')], schema, { create: false }, [
        call('audit_insert_global', true, false),
        call('app_space_id', true, true, true),
        call('audit_log_immutable', false, true),
      ]),
    ).toEqual({
      missing: ['EXECUTE en la función «audit_insert_global»'],
      extra: ['UPDATE, DELETE en «AuditLog»', 'DELETE en «Alert»', 'EXECUTE para PUBLIC en la función «app_space_id»', 'EXECUTE en la función «audit_log_immutable»'],
    });
  });

  it('say what is missing and what is more, relation by relation, the schema and the database included', () => {
    expect(
      privilegeProblems(
        [
          table('Ticket', 'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER'),
          table('Company', 'SELECT'),
          table('_prisma_migrations', 'SELECT'),
          sequence('Ticket_id_seq', 'USAGE', 'SELECT', 'UPDATE'),
          sequence('Company_id_seq'),
        ],
        { usage: false, create: true },
        { create: true },
      ),
    ).toEqual({
      missing: ['USAGE en el esquema', 'INSERT, UPDATE, DELETE en «Company»', 'USAGE, SELECT en «Company_id_seq»'],
      extra: ['CREATE en la base de datos', 'CREATE en el esquema', 'TRUNCATE, TRIGGER en «Ticket»', 'SELECT en «_prisma_migrations»', 'UPDATE en «Ticket_id_seq»'],
    });
  });
});

describe('the password as PostgreSQL stores it', () => {
  it('is a SCRAM-SHA-256 verifier with the iterations and the salt length of PostgreSQL, a new salt each time', () => {
    const verifier = scramVerifier('secreto');

    expect(verifier).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/);
    expect(scramVerifier('secreto')).not.toBe(verifier);
  });

  // The exchange of RFC 7677, section 3: user "user", password "pencil". A server with this verifier
  // signs it as the RFC says (v=), and takes the proof of the client (p=).
  it('checks the login of the example of RFC 7677', () => {
    const verifier = scramVerifier('pencil', Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'));
    const [, keys] = verifier.split('$4096:W22ZaJ0SNY7soEsUEjb6gQ==$');
    const [storedKey, serverKey] = keys.split(':').map((key) => Buffer.from(key, 'base64'));
    const nonce = 'rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
    const authMessage = `n=user,r=rOprNGfwEbeRWgbNEkqO,r=${nonce},s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=${nonce}`;
    const proof = Buffer.from('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=', 'base64');

    const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest();
    const clientKey = Buffer.from(proof.map((byte, index) => byte ^ clientSignature[index]));

    expect(createHash('sha256').update(clientKey).digest()).toEqual(storedKey);
    expect(createHmac('sha256', serverKey).update(authMessage).digest('base64')).toBe('6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
  });

  it('hashes the password as SASLprep leaves it, as both ends of a login do', () => {
    expect(saslPrep('p@ss:w/rd#%25x?&= ñ')).toBe('p@ss:w/rd#%25x?&= ñ');
    // Control characters are not allowed by SASLprep: PostgreSQL then takes the password as it is.
    expect(saslPrep('tab\there')).toBe('tab\there');
    expect(saslPrep('a\u00a0b')).toBe('a b');
    expect(saslPrep('so\u00adporte')).toBe('soporte');
    expect(saslPrep('\ufb01n')).toBe('fin');
    expect(saslPrep('n\u0303')).toBe('ñ');
    expect(saslPrep('privado\ue000')).toBe('privado\ue000');
    expect(scramVerifier('a\u00a0b', Buffer.alloc(16))).toBe(scramVerifier('a b', Buffer.alloc(16)));
  });

  // What SASLprep leaves as it is, every client hashes the same; what it changes, not always: the
  // client of Prisma keeps a password with a character unknown to Unicode 3.2 (the emoji) as written.
  it('tells the passwords it leaves as they are, the only ones the start sets', () => {
    for (const password of ['change-me', 'p@ss:w/rd#%25x?&= \u00f1', 'tab\there', 'privado\ue000', 'contrase\u00f1a-\u{1f642}', '\u0639\u0631\u0628\u064a-latin']) {
      expect(stableUnderSaslPrep(password)).toBe(true);
    }
    for (const password of ['\uff30ass\u{1f642}', 'a\u00a0b', 'so\u00adporte', '\ufb01n', 'n\u0303', '\ufe8d\ufeae-latin']) {
      expect(stableUnderSaslPrep(password)).toBe(false);
    }
  });
});
