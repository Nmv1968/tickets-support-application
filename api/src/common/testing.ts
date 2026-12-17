import type { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { TestingModule, TestingModuleBuilder } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import type { SpaceStatus, SystemRole } from '@prisma/client';
import type request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../app.setup';
import { AUDIT_SCOPES } from '../audit/actions';
import type { AuditEvent } from '../audit/actions';
import type { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma.service';
import { currentSpaceId } from '../spaces/current-space';
import { fillRequestStore, requireStore, spaceContext } from '../spaces/space-context';
import type { RequestWithStore, SpaceStore } from '../spaces/space-context';
import type { SessionUser } from '../spaces/access';
import { SYSTEM_ROLE_NAMES } from '../spaces/space-provisioner';
import { ScopedPrisma, TenantPrisma, runTenantTransaction } from '../spaces/tenant-prisma';
import type { ScopedTx, TenantTransactionOptions } from '../spaces/tenant-prisma';
import { requestSpace } from './auth';
import type { Asker, AuthUser } from './auth';
import { FileQueue } from './file-queue';
import { searchKey } from './labels';
import type { NameKeyColumn } from './named-catalog';
import { WEB_CLIENT } from './own-site';
import { PERMISSION_KEYS, SYSTEM_PERMISSIONS } from './permissions';
import { sessionCookieName } from './session-cookie';
import type { RequestSession, TokenPayload } from './session-token';

// What the tests of the API share, whatever part of it they are about. Only tests load this file:
// the build leaves it out (tsconfig.build.json). What the tests of one folder share is in the
// testing.ts of that folder.

/**
 * A case date as the database holds it: that day at UTC midnight. Written out here, and not taken
 * from `parseDateOnly`, so that the tests do not check the API with the API's own code.
 */
export const day = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

/** The space every row of the fake tables of the catalogs is in, and the one the tests set as the space of the request. */
export const TEST_SPACE = 1;

/** The system role `systemKey` of the space TEST_SPACE, as a membership carries it: no permissions in its row, they come from the code. */
export const systemRole = (systemKey: SystemRole) => ({ id: systemKey === 'ADMIN' ? 1 : 2, name: SYSTEM_ROLE_NAMES[systemKey], systemKey, permissions: [] });

/** The space `id` as the answers name it: `espacio-1`, «Espacio 1». */
export const spaceOf = (id: number) => ({ id, slug: `espacio-${id}`, name: `Espacio ${id}` });

/**
 * Who a test acts as: the user of a request once `JwtGuard` let it in, a member of TEST_SPACE with the
 * system role `role` (ADMIN unless given) and its permissions, or every one for a superadmin. Any
 * field given wins: `testUser({ role: 'AGENT' })`, `testUser({ permissions: ['casos.ver'] })`,
 * `testUser({ superadmin: true, viaSuperadmin: true, spaceRole: null })`.
 */
export function testUser(overrides: Partial<AuthUser> = {}): AuthUser {
  const { role = 'ADMIN', superadmin = false } = overrides;
  const spaceRole = role && { id: systemRole(role).id, name: systemRole(role).name, systemKey: role };
  const permissions = superadmin ? PERMISSION_KEYS : role ? SYSTEM_PERMISSIONS[role] : [];
  return {
    id: 1,
    username: 'admin',
    name: 'Admin',
    superadmin,
    mustChangePassword: false,
    space: spaceOf(TEST_SPACE),
    role,
    spaceRole,
    permissions: [...permissions],
    viaSuperadmin: false,
    ...overrides,
  };
}

/** What a user who has not chosen a space is of it: `testUser({ ...NO_SPACE })`. */
export const NO_SPACE = { space: null, role: null, spaceRole: null, permissions: [], viaSuperadmin: false } satisfies Partial<AuthUser>;

/** The administrator a test acts as when who acts is not what it is about. */
export const ADMIN_USER: AuthUser = testUser();

/** A superadmin with their session, as the services of the console ask for it: `ver` is their `User.tokenVersion` (`lockSuperadmins`). */
export function superadminSession(overrides: Partial<AuthUser> = {}, ver = 0): AuthUser & TokenPayload {
  const user = testUser({ ...overrides, superadmin: true });
  return { ...user, sub: user.id, ver };
}

/** An agent, for what an agent may not do. */
export const AGENT_USER: AuthUser = testUser({ id: 2, username: 'ana', name: 'Ana', role: 'AGENT' });

/** `user` as who asks for a file that takes its turn (`Asking`), from a route for everybody of the space. */
export const askerOf = (user: AuthUser = ADMIN_USER): Asker => ({ user, session: { sub: user.id, ver: 0 }, required: { for: 'member' }, left: () => false });

/** A `FileQueue` that finds whoever asks as they were, for the tests of the work and not of its turn: it does it at once, and asks no database. */
export function openQueue(): FileQueue {
  const run: FileQueue['run'] = (asker, work) => work(asker.user);
  return { run } as FileQueue;
}

/** The row of a space, as far as a session reads it. */
export interface StoredSpace {
  id: number;
  slug: string;
  name: string;
  status: SpaceStatus;
  deletedAt: Date | null;
}

/** The row of the space `id`, in use unless `overrides` says: `storedSpace(2, { status: 'SUSPENDED' })`. */
export const storedSpace = (id: number = TEST_SPACE, overrides: Partial<StoredSpace> = {}): StoredSpace => ({
  ...spaceOf(id),
  status: 'ACTIVE',
  deletedAt: null,
  ...overrides,
});

/** A membership of TEST_SPACE with the system role `role`, as the query of a session reads it (`SESSION_USER`). */
export function storedMembership(role: SystemRole = 'ADMIN', overrides: Partial<SessionUser['memberships'][number]> = {}): SessionUser['memberships'][number] {
  return { active: true, removedAt: null, role: systemRole(role), space: storedSpace(), ...overrides };
}

/**
 * A membership of the space `spaceId`, as an agent unless `role` says. A user of several spaces:
 * `storedUser({ memberships: [memberOf(1, 'ADMIN'), memberOf(2)] })`.
 */
export const memberOf = (spaceId: number, role: SystemRole = 'AGENT', overrides: Partial<SessionUser['memberships'][number]> = {}) =>
  storedMembership(role, { space: storedSpace(spaceId), ...overrides });

/**
 * The table of the spaces of an installation, for the fake database of a test that logs in or goes
 * through `JwtGuard` (`fakeTenantPrisma({ space: spaceTable(storedSpace(1), storedSpace(2)), … })`): what a
 * session asks of it. Every call is a mock.
 */
export function spaceTable(...rows: StoredSpace[]) {
  type Where = { id?: number; slug?: string; deletedAt?: null; status?: { not: SpaceStatus } };
  const found = (where: Where = {}): StoredSpace[] =>
    rows.filter(
      (row) =>
        (where.id === undefined || row.id === where.id) &&
        (where.slug === undefined || row.slug === where.slug) &&
        (where.deletedAt === undefined || row.deletedAt === null) &&
        (where.status === undefined || row.status !== where.status.not),
    );
  /** The columns the query asked for, all of them when it names none. */
  const picked = (row: StoredSpace, select?: Record<string, boolean>): Partial<StoredSpace> =>
    select ? Object.fromEntries(Object.entries(row).filter(([column]) => select[column])) : { ...row };
  type Args = { where?: Where; select?: Record<string, boolean> };
  return {
    findUnique: jest.fn(({ where, select }: Args) => Promise.resolve(found(where).map((row) => picked(row, select))[0] ?? null)),
    findFirst: jest.fn(({ where, select }: Args) => Promise.resolve(found(where).map((row) => picked(row, select))[0] ?? null)),
    findMany: jest.fn(({ where, select }: Args = {}) => Promise.resolve(found(where).map((row) => picked(row, select)))),
    count: jest.fn(({ where }: Args = {}) => Promise.resolve(found(where).length)),
  };
}

/**
 * The row of a user as the query of a session answers it (`SESSION_USER`), for the fake database of a
 * test that logs in or goes through `JwtGuard`: active, no superadmin, with a password of their own and the
 * membership that `storedMembership('ADMIN')` gives. `storedUser({ id: 2, memberships: [storedMembership('AGENT')] })`.
 */
export function storedUser<More extends object>(overrides: Partial<SessionUser> & More = {} as More): SessionUser & More {
  return {
    id: 1,
    username: 'admin',
    name: 'Admin',
    active: true,
    isSuperadmin: false,
    mustChangePassword: false,
    tokenVersion: 0,
    memberships: [storedMembership()],
    ...overrides,
  };
}

/** A statement written by hand (`$executeRaw`) as a fake of it reads it: its text with a ? for each value, spaces collapsed. */
export const sqlText = (strings: TemplateStringsArray): string => strings.join('?').replace(/\s+/g, ' ').trim();

/** The text of the lock an edit takes before it reads what it changes (`lockEdit`), as `sqlText` gives it. */
export const EDIT_LOCK = 'SELECT pg_advisory_xact_lock(?::int, hashtext(?))';

/** The text of the lock that only holds the edits of something back (`holdEdits`). */
export const HOLD_EDITS = 'SELECT pg_advisory_xact_lock_shared(?::int, hashtext(?))';

/** The message of an error the API answered over HTTP. */
export const said = (answer: request.Response): string => (answer.body as { message: string }).message;

/** The header `Cookie` of a browser with the session `token`, for the installation of `env` (its JWT_SECRET names the cookie). */
export const sessionCookie = (token: string, env: NodeJS.ProcessEnv = process.env): string => `${sessionCookieName(env)}=${token}`;

/**
 * `sent` as the web sends it: the session in its cookie and `X-Soporte-Client: web`, with no token in
 * sight, and `X-Space` when the tab is in a space that the address names.
 * `asWeb(request(server).post('/api/companies'), token, 'espacio-2').send({ name: 'Acme' })`. Any other
 * client: `.set('Authorization', \`Bearer ${token}\`).set('X-Space', 'espacio-2')`.
 */
export function asWeb(sent: request.Test, token: string, space?: string): request.Test {
  const test = sent.set('Cookie', sessionCookie(token)).set('X-Soporte-Client', WEB_CLIENT);
  return space === undefined ? test : test.set('X-Space', space);
}

/** The application of a test module as main.ts sets it up (`configureApp`, with `env` for its variables), started. Without Nest's logs. */
export async function startedApp(moduleRef: TestingModule, env: NodeJS.ProcessEnv = {}): Promise<INestApplication<App>> {
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
  configureApp(app, env);
  await app.init();
  return app;
}

// The context of the spaces (docs/multi-tenant.md 3.1) and the clients of the database.

/** A store of the context as a test wants it: the space `spaceId` (TEST_SPACE unless given), nothing else unless `more` says. */
export function testStore(spaceId: number | null = TEST_SPACE, more: Partial<SpaceStore> = {}): SpaceStore {
  return { spaceId, userId: null, superadmin: false, permissions: [], ip: null, userAgent: null, actor: null, allSpaces: false, console: false, ...more };
}

/**
 * Runs `work` in the space `spaceId`, as a request of that space runs once `JwtGuard` filled its
 * context: `currentSpaceId()` answers it, and TenantPrisma goes to it. Awaited inside, so a query
 * returned as it is still runs in the space. The test of a service wraps its body:
 * `it('…', () => inSpace(TEST_SPACE, async () => { … }))`. Null: a request of who has not chosen one.
 */
export function inSpace<T>(spaceId: number | null, work: () => T | Promise<T>, more: Partial<SpaceStore> = {}): Promise<T> {
  return spaceContext.run(testStore(spaceId, more), async () => await work());
}

/** Runs `work` as a request right after `spaceContextMiddleware`: a context with no space and no user yet. For the tests of a guard. */
export function inRequest<T>(work: () => T | Promise<T>, ip: string | null = null): Promise<T> {
  return spaceContext.run(testStore(null, { ip }), async () => await work());
}

/**
 * `target` (a service or a controller) as requests reach it once `JwtGuard` let them in: each of its
 * methods runs in `inSpace`, in the space `spaceId` gives at the time of the call. So a test calls
 * `service.list()` and not `inSpace(TEST_SPACE, () => service.list())`.
 */
export function inRequests<T extends object>(target: T, spaceId: number | null | (() => number) = TEST_SPACE): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value: unknown = Reflect.get(object, property, receiver);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => inSpace(typeof spaceId === 'function' ? spaceId() : spaceId, () => method.apply(object, args));
    },
  });
}

/**
 * A stand-in of `JwtGuard` for an application of a test (`{ provide: APP_GUARD, useValue: spaceGuard() }`):
 * every request is `user`'s, with a session of version 0, in the space `spaceId`, with its store kept on the request as
 * `JwtGuard` keeps it (what `SpaceContextInterceptor` of the routes of files reads). Needs
 * `configureApp` (`startedApp`), whose middleware makes the context.
 */
export function spaceGuard(spaceId: number = TEST_SPACE, user: AuthUser = ADMIN_USER): CanActivate {
  return {
    canActivate: (context: ExecutionContext): boolean => {
      const req = context.switchToHttp().getRequest<RequestWithStore & { user?: AuthUser; session?: RequestSession }>();
      req.user = user;
      req.session = { sub: user.id, ver: 0, token: 'un-token' };
      fillRequestStore(req, { ...requestSpace(user), spaceId });
      return true;
    },
  };
}

/** The contexts of the transactions of `fakeTenantPrisma` that failed: a real database keeps nothing of them. */
const undone = new WeakSet<SpaceStore>();

/** What `fakeTenantPrisma` adds to the fake tables of a test. */
export interface FakeTenantPrisma {
  /**
   * `tenantTransaction` as the real one checks it (a context, no nesting), with the fake itself as
   * `tx`: what the service does inside lands on the same fake tables, as the calls of the real one go
   * to its transaction. A mock: its calls say the options each transaction was opened with.
   */
  tenantTransaction: jest.Mock<Promise<unknown>, [fn: (tx: ScopedTx) => Promise<unknown>, options?: TenantTransactionOptions]>;
  /** The fake as the type the service asks for: `new SomeService(db.client)`. */
  readonly client: TenantPrisma;
  /** The fake as the `tx` of a transaction, for a function that asks for one: `storeCases(db.tx, …)`. */
  readonly tx: ScopedTx;
}

/**
 * A fake TenantPrisma over the fake tables of a test (`{ company: { findMany: jest.fn() }, $queryRaw:
 * jest.fn() }`): the same object, with `tenantTransaction`, `client` and `tx` added. It does not filter
 * by space nor set anything in a database: what a test checks of the space is what the service
 * passes (`currentSpaceId()` in a compound key, in raw SQL), inside `inSpace`. Without an `$executeRaw`
 * of the test, the lock of an edit goes through and any other statement fails.
 */
export function fakeTenantPrisma<Tables extends object>(tables: Tables): Tables & FakeTenantPrisma {
  const fake = tables as Tables & FakeTenantPrisma;
  if (!('$executeRaw' in tables)) {
    const $executeRaw = (sql: TemplateStringsArray): Promise<number> =>
      sqlText(sql) === EDIT_LOCK ? Promise.resolve(1) : Promise.reject(new Error(`The test has no $executeRaw for: ${sqlText(sql)}`));
    Object.defineProperty(fake, '$executeRaw', { value: $executeRaw, configurable: true, writable: true });
  }
  const tenantTransaction: FakeTenantPrisma['tenantTransaction'] = jest.fn((fn, options) =>
    runTenantTransaction(
      (_store, work) => work(fake as unknown as ScopedTx),
      async (tx) => {
        try {
          return await fn(tx);
        } catch (error) {
          undone.add(requireStore('fakeTenantPrisma'));
          throw error;
        }
      },
      options,
    ),
  );
  Object.defineProperties(fake, {
    tenantTransaction: { value: tenantTransaction, enumerable: true, configurable: true, writable: true },
    client: { get: () => fake as unknown as TenantPrisma, configurable: true },
    tx: { get: () => fake as unknown as ScopedTx, configurable: true },
  });
  return fake;
}

/**
 * A module of a test over the fake tables `tables` in place of the database, for one that imports
 * PrismaModule (AppModule): the root client, ScopedPrisma and TenantPrisma are the same fake
 * (`fakeTenantPrisma`), so nothing connects and every client of the API reads the same tables.
 * `withFakeDatabase(Test.createTestingModule({ imports: [AppModule] }), db).compile()`. Tables that
 * already went through `fakeTenantPrisma` keep their `tenantTransaction`, and its calls.
 */
export function withFakeDatabase(builder: TestingModuleBuilder, tables: object): TestingModuleBuilder {
  const fake = 'tenantTransaction' in tables ? tables : fakeTenantPrisma(tables);
  return builder.overrideProvider(PrismaService).useValue(fake).overrideProvider(ScopedPrisma).useValue(fake).overrideProvider(TenantPrisma).useValue(fake);
}

// The audit.

/** An event a service recorded, as it gave it, and where it went. */
export type RecordedEvent = AuditEvent & {
  /** The space of its row, null for one of the whole installation. */
  spaceId: number | null;
  /** It went with `recordDetached`: after the fact, out of any transaction. Not there for one of `record`. */
  detached?: true;
};

export interface FakeAudit {
  /** For the constructor of the service of a test: `new SomeService(db.client, audit.service)`. */
  readonly service: AuditService;
  /** What the audit holds, in order. An event of a transaction of `fakeTenantPrisma` that failed is not there, as in the database. */
  readonly events: RecordedEvent[];
  readonly record: jest.Mock<Promise<void>, [tx: ScopedTx, event: AuditEvent, copies?: readonly number[]]>;
  readonly recordDetached: jest.Mock<void, [event: AuditEvent, copies?: () => Promise<readonly number[]>, lost?: () => void]>;
  /** Not in `events`: it leaves no row. */
  readonly withoutRow: jest.Mock<void, [event: AuditEvent, copies?: () => Promise<readonly number[]>]>;
}

/**
 * A stand-in of `AuditService` that keeps the events a service records:
 * `expect(audit.events).toEqual([{ action: 'ticket.deleted', target: { type: 'ticket', id: 7 }, details: { code: 'SOP-00007' }, spaceId: 1 }])`.
 * As the real one, `record` is for the transaction of the change: out of a `tenantTransaction`, or with
 * another client than its `tx`, it fails. It does not ask who did it, which the context of a test rarely
 * says; that is of `audit.service.spec.ts`.
 */
export function fakeAudit(): FakeAudit {
  const kept: { event: RecordedEvent; store: SpaceStore }[] = [];
  const keep = (event: AuditEvent, how: { detached?: true }): void => {
    const store = requireStore('fakeAudit');
    const scope = AUDIT_SCOPES[event.action];
    if (scope !== 'space') kept.push({ event: { ...event, spaceId: null, ...how }, store });
    if (scope !== 'global') kept.push({ event: { ...event, spaceId: currentSpaceId(), ...how }, store });
  };
  const record: FakeAudit['record'] = jest.fn((tx, event, copies = []) => {
    if (spaceContext.getStore()?.tx !== tx) return Promise.reject(new Error(`${event.action}: record() va dentro de la tenantTransaction del cambio, con su tx.`));
    keep(event, {});
    for (const spaceId of copies) kept.push({ event: { ...event, spaceId }, store: requireStore('fakeAudit') });
    return Promise.resolve();
  });
  const recordDetached: FakeAudit['recordDetached'] = jest.fn((event) => keep(event, { detached: true }));
  const withoutRow: FakeAudit['withoutRow'] = jest.fn<void, [AuditEvent, (() => Promise<readonly number[]>)?]>();
  return {
    service: { record, recordDetached, withoutRow } as unknown as AuditService,
    get events() {
      return kept.filter(({ store }) => !undone.has(store)).map(({ event }) => event);
    },
    record,
    recordDetached,
    withoutRow,
  };
}

// The catalogs of names.

/**
 * The error Prisma throws when a unique index refuses a write. With the columns of the index in
 * `target` it is the one of a role no policy holds; without them, the one the API gets, to whose role
 * PostgreSQL does not say which columns they are (`violatesUnique`).
 */
export function uniqueViolation(modelName: string, ...target: string[]): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on the ${target.length > 0 ? `fields: (${target.join(', ')})` : '(not available)'}`, {
    code: 'P2002',
    clientVersion: Prisma.prismaVersion.client,
    meta: { modelName, target: target.length > 0 ? target : null },
  });
}

/** The error of an update of a row that is not there. */
export function missingRow(modelName: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
    code: 'P2025',
    clientVersion: Prisma.prismaVersion.client,
    meta: { modelName, cause: 'No record was found for an update.' },
  });
}

/** An entry of a catalog of names as a spec gives it. */
export interface CatalogRow {
  id: number;
  name: string;
  active: boolean;
  _count: { tickets: number };
}

/**
 * The table of a catalog of names (`company`, `assignee`, `supportType`) over `rows`, kept in
 * memory, with the calls `NamedCatalogService` makes. Every row is in space `TEST_SPACE`, and
 * like the database a query finds rows only in the space it names: one that names no space, or
 * another one, finds nothing. Like the database, it holds the key of each name in the column `key`,
 * and its unique index, per space: a create or an update that would give a second entry the key of
 * another one fails as Prisma fails then (P2002, `uniqueViolation`), and stores nothing. A new entry
 * gets the id 9, then 10... Every call is a mock, to see what was asked.
 */
export function catalogTable<Row extends CatalogRow>(modelName: string, key: NameKeyColumn, rows: Row[]) {
  type Stored = Row & Record<NameKeyColumn, string>;
  const table = rows.map((row) => ({ ...row, [key]: searchKey(row.name) }) as unknown as Stored);
  let nextId = 9;
  const inSpace = (where: { spaceId?: unknown }): boolean => where.spaceId === TEST_SPACE;
  /** The refusal of the index for a write of `data` to the row `selfId` (null: a new row), or null when it lets it through. */
  const refusal = (data: Record<string, unknown>, selfId: number | null): Prisma.PrismaClientKnownRequestError | null =>
    data[key] !== undefined && table.some((row) => row.id !== selfId && row[key] === data[key]) ? uniqueViolation(modelName) : null;
  const sent = (data: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
  /** The row `where` names by its id, in its space. */
  const byId = (where: { id: number; spaceId?: unknown }): Stored | undefined => (inSpace(where) ? table.find((row) => row.id === where.id) : undefined);

  return {
    /** What the table holds, as the database would: changed by every write that went through. */
    rows: table,
    findMany: jest.fn(({ where }: { where: { spaceId?: unknown } }) => Promise.resolve(inSpace(where) ? table.map((row) => ({ ...row })) : [])),
    findUnique: jest.fn(({ where }: { where: { id: number; spaceId?: unknown } }) => {
      const found = byId(where);
      return Promise.resolve(found ? { ...found } : null);
    }),
    findFirst: jest.fn(({ where }: { where: Partial<Record<'spaceId' | NameKeyColumn, unknown>> }) => {
      const found = inSpace(where) ? table.find((row) => row[key] === where[key]) : undefined;
      return Promise.resolve(found ? { ...found } : null);
    }),
    create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
      // A column without a default cannot be left out: the database refuses the row. The default of
      // `spaceId` is the space of the context (app.space_id), which this table does not know: the
      // service gives it, or TenantPrisma does.
      if (typeof data[key] !== 'string') return Promise.reject(new Error(`The new entry has no ${key}`));
      if (!inSpace(data)) return Promise.reject(new Error(`The new entry is not in space ${TEST_SPACE}`));
      const refused = refusal(data, null);
      if (refused) return Promise.reject(refused);
      const row = { ...data, id: nextId++, active: true, _count: { tickets: 0 } } as unknown as Stored;
      table.push(row);
      return Promise.resolve({ ...row });
    }),
    update: jest.fn(({ where, data }: { where: { id: number; spaceId?: unknown }; data: Record<string, unknown> }) => {
      const row = byId(where);
      if (!row) return Promise.reject(missingRow(modelName));
      const refused = refusal(data, row.id);
      if (refused) return Promise.reject(refused);
      Object.assign(row, sent(data));
      return Promise.resolve({ ...row });
    }),
    delete: jest.fn().mockResolvedValue({}),
  };
}

/** A case as a spec gives it to `caseTables`: its columns, and the names of what it has, as `eachCasePage` answers them. */
export interface FakeCase {
  id?: number;
  company: { name: string };
  module?: { name: string; parent?: { name: string } | null } | null;
  assignees?: { assignee: { name: string } }[];
  supportTypes?: { supportType: { name: string; color?: string } }[];
  notes?: { text: string; createdAt: Date }[];
  [column: string]: unknown;
}

/**
 * The tables that `eachCasePage` and the exports read, with `cases` in them: each name is an entry of
 * its catalog, and what a case has, rows that name it. A case without an id gets the one of its place.
 * `ticket.findMany` answers the ids of them all, in the order given, whatever the filters are; asked for
 * some ids, it answers those cases from the last to the first, since the database promises no order
 * there. `total` is what a count says, and `weight` what `textLimit` reads.
 */
export function caseTables(cases: FakeCase[], { total = cases.length, weight = 0 }: { total?: number; weight?: number } = {}) {
  const catalog = <Row extends { name: string }>() => {
    const rows = new Map<string, Row & { id: number }>();
    return { rows, idOf: (row: Row, key = row.name): number => (rows.get(key) ?? rows.set(key, { ...row, id: rows.size + 1 }).get(key)!).id };
  };
  const companies = catalog<{ name: string }>();
  const modules = catalog<{ name: string; parentId: number | null; parent: { name: string } | null }>();
  const people = catalog<{ name: string }>();
  const types = catalog<{ name: string; color: string }>();
  const tickets: Record<string, unknown>[] = [];
  const links = { assignees: [] as Record<string, unknown>[], supportTypes: [] as Record<string, unknown>[], notes: [] as Record<string, unknown>[] };
  cases.forEach(({ company, module, assignees = [], supportTypes = [], notes = [], ...columns }, index) => {
    const id = columns.id ?? index + 1;
    const parentId = module?.parent ? modules.idOf({ name: module.parent.name, parentId: null, parent: null }) : null;
    const moduleId = module ? modules.idOf({ name: module.name, parentId, parent: module.parent ?? null }, parentId ? `${parentId} ${module.name}` : module.name) : null;
    tickets.push({ ...columns, id, companyId: companies.idOf(company), moduleId });
    for (const { assignee } of assignees) links.assignees.push({ ticketId: id, assigneeId: people.idOf(assignee) });
    for (const { supportType } of supportTypes) links.supportTypes.push({ ticketId: id, supportTypeId: types.idOf({ name: supportType.name, color: supportType.color ?? '#0c7beb' }) });
    for (const note of notes) links.notes.push({ ticketId: id, ...note });
  });

  type Asked = { where?: { id?: { in: number[] } }; select?: Record<string, unknown> };
  const all = (rows: { rows: Map<string, unknown> }) => ({ findMany: jest.fn(() => Promise.resolve([...rows.rows.values()])) });
  const ofCases = (rows: Record<string, unknown>[]) => ({
    findMany: jest.fn(({ where }: { where: { ticketId: { in: number[] } } }) => Promise.resolve(rows.filter((row) => where.ticketId.in.includes(row.ticketId as number)))),
  });
  return {
    ticket: {
      count: jest.fn().mockResolvedValue(total),
      findMany: jest.fn(({ where, select }: Asked) => {
        const ids = where?.id?.in;
        if (ids) return Promise.resolve(tickets.filter((row) => ids.includes(row.id as number)).reverse());
        return Promise.resolve(select && Object.keys(select).join() === 'id' ? tickets.map(({ id }) => ({ id })) : tickets);
      }),
    },
    company: all(companies),
    systemModule: all(modules),
    assignee: all(people),
    supportType: all(types),
    ticketAssignee: ofCases(links.assignees),
    ticketSupportType: ofCases(links.supportTypes),
    ticketNote: ofCases(links.notes),
    $queryRaw: jest.fn().mockResolvedValue([{ weight }]),
  };
}
