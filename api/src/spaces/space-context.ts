import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import type { PermissionKey } from '../common/permissions';
import type { ScopedTx } from './tenant-prisma';

/** Who does the work in progress, as the audit says it (docs/multi-tenant.md 5). */
export interface RequestActor {
  id: number;
  username: string;
  /** They work in the space as a superadmin, not with a role of it. */
  asSuperadmin: boolean;
}

/**
 * What the work in progress knows of where it runs (docs/multi-tenant.md 3.1): the space every query
 * of a team's data goes to, who asks, and the transaction it is in. One per request, made by
 * `spaceContextMiddleware` and filled by `JwtGuard`; one per call of `withSpace`, `allSpaces`,
 * `forUser` and `asConsole` for the work outside a request (the seed, the mover of the attachments,
 * timers); and a copy with `tx` inside each `tenantTransaction`.
 */
export interface SpaceStore {
  /**
   * The space of the work, the `spaceId` of every row of a tenant model it reads or writes. Null
   * when it has none: a public route (JwtGuard leaves before giving one), a route that is of no space,
   * `forUser`, `asConsole`, `allSpaces`. Then a tenant model refuses to run.
   */
  spaceId: number | null;
  /** The user who asks, null for a public route and for work no user started. */
  userId: number | null;
  /** Whether that user is a superadmin. */
  superadmin: boolean;
  /** What that user may do in the space: the permissions of the role of their membership, or every one for a superadmin. */
  permissions: readonly PermissionKey[];
  /** The address of the client (`req.ip`, after the trusted proxies), null outside a request. */
  ip: string | null;
  /** The browser or the program of the client (the header User-Agent, as it came), null without one and outside a request. */
  userAgent: string | null;
  /**
   * Who asks, for the audit: null for a public route and for work no user started, which say their
   * own to `AuditService`. Like `ip` and `userAgent`, it stays inside the helpers a request calls
   * (`withSpace`…): whatever space it works in, it is still that person, from there.
   */
  actor: RequestActor | null;
  /** `allSpaces`: reads of tenant models see every space, writes to them are refused. */
  allSpaces: boolean;
  /**
   * `forUser`: the reads of User and Membership see only the rows of `userId`, and nothing is written.
   * Set only by that helper: a request has a `userId` too, and reads the users and memberships of its space.
   */
  ownUser?: true;
  /** `asConsole`, and `withSpace` with `{ console: true }`: the console of the superadmin. Gives no space by itself. */
  console: boolean;
  /**
   * The transaction of the `tenantTransaction` this work runs in. Every call of `TenantPrisma` goes
   * to it, so the services called inside share its connection, its space and its rollback.
   */
  tx?: ScopedTx;
}

/** The AsyncLocalStorage of the stores: a class of its own, so `PrismaModule` can provide it. */
export class SpaceContext extends AsyncLocalStorage<SpaceStore> {}

/**
 * The one context of the API. Read it with `currentSpaceId()` or through `TenantPrisma`; enter it
 * only with `spaceContextMiddleware`, the helpers below and `tenantTransaction`. Never with
 * `enterWith`: it would leak the store to whatever runs next in the same asynchronous chain.
 */
export const spaceContext = new SpaceContext();

/**
 * Where `JwtGuard` keeps the store of a request on the request itself, so that the work that runs
 * outside the context (the interceptors after multer, `SpaceContextInterceptor`) can enter it
 * again. Never set on a public route.
 */
export const STORE = Symbol('spaceStore');

/** A request of Express that may carry its store. */
export type RequestWithStore = Request & { [STORE]?: SpaceStore };

/** Where a request comes from and who makes it: what its whole work carries, the helpers below included. */
type Origin = Pick<SpaceStore, 'ip' | 'userAgent' | 'actor'>;

/** A store with nothing in it yet: no space, no user, nothing more. */
function emptyStore({ ip, userAgent, actor }: Origin = { ip: null, userAgent: null, actor: null }): SpaceStore {
  return { spaceId: null, userId: null, superadmin: false, permissions: [], ip, userAgent, actor, allSpaces: false, console: false };
}

/**
 * Global middleware (`configureApp`, after the parsers of the body): the rest of the request runs
 * inside a store of its own, empty until `JwtGuard` fills it. `run` and not `enterWith`, so the store
 * ends with the request and never reaches another one.
 */
export function spaceContextMiddleware(req: Request, _res: Response, next: NextFunction): void {
  spaceContext.run(emptyStore({ ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null, actor: null }), next);
}

/** Whether `value` is the id of a row: a whole number from 1, within the safe integers of JS. */
export function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** `value` as an error message names it: a text between quotes, so that '1' does not read as 1. */
const shown = (value: unknown): string => (typeof value === 'string' ? JSON.stringify(value) : String(value));

/**
 * The `field` (`spaceId`, `userId`) of `store`: an id, or null when it has none. Throws for anything
 * else (undefined, NaN, a text), for `what` that needed it. The types keep such a value out, but not
 * from a store filled from what they do not check, such as a header: and Prisma drops a filter whose
 * value is undefined, so a query would run in every space (docs/multi-tenant.md 3.1).
 */
export function storedId(store: Pick<SpaceStore, 'spaceId' | 'userId'>, field: 'spaceId' | 'userId', what: string): number | null {
  const value: unknown = store[field];
  if (value === null) return null;
  if (!isId(value)) throw new Error(`${what}: el ${field} del contexto no es un id ni null (${shown(value)}), y nada corre con él.`);
  return value;
}

/** What the guard of a request knows once it checked who asks. */
export type RequestSpace = Pick<SpaceStore, 'spaceId' | 'userId' | 'superadmin' | 'permissions' | 'actor'>;

/**
 * Fills the store of the request in progress with `space`: `JwtGuard`, through `fillRequestStore`, and
 * the routes that only know who asks, or where they work, once they have done their part (the login,
 * the choice of a space), so that what they do next runs as any other request of that user. Throws when
 * there is no store: the request did not go through `spaceContextMiddleware`, and nothing it does could
 * be given a space. Throws too for a space or a user that is neither an id nor null (`storedId`),
 * before the store changes, and takes the five fields of `space` and nothing else.
 */
export function fillStore(space: RequestSpace): SpaceStore {
  const store = spaceContext.getStore();
  if (!store) {
    throw new Error(
      'La petición no tiene contexto de espacio: spaceContextMiddleware no corrió antes de la guarda. Registra configureApp (app.setup.ts) en la aplicación.',
    );
  }
  if (store.tx) throw new Error('No se puede cambiar el espacio de una petición dentro de tenantTransaction.');
  const spaceId = storedId(space, 'spaceId', 'fillStore');
  const userId = storedId(space, 'userId', 'fillStore');
  return Object.assign(store, { spaceId, userId, superadmin: space.superadmin, permissions: space.permissions, actor: space.actor });
}

/** The same, kept on `req` too (`req[STORE]`). For `JwtGuard`, after it checked the session, and for the stand-ins of the guard in the tests. */
export function fillRequestStore(req: RequestWithStore, space: RequestSpace): SpaceStore {
  const store = fillStore(space);
  req[STORE] = store;
  return store;
}

/** The store of the work in progress, or an error that says `what` needed one. */
export function requireStore(what: string): SpaceStore {
  const store = spaceContext.getStore();
  if (!store) {
    throw new Error(
      `${what} necesita el contexto de un espacio y aquí no hay ninguno: fuera de una petición se usa withSpace, allSpaces, forUser o asConsole (docs/multi-tenant.md 3.1).`,
    );
  }
  return store;
}

/**
 * Runs `work` in `store`, after the checks every helper shares: never inside a transaction, where the
 * work would leave it for another connection. Awaits `work` inside the context: a query of Prisma
 * reads the context when it is awaited, not when it is made (spike S1), so one returned as it is and
 * awaited outside would run without it.
 */
function enter<T>(helper: string, store: Omit<SpaceStore, keyof Origin>, work: () => T | Promise<T>): Promise<T> {
  const outer = spaceContext.getStore();
  if (outer?.tx) {
    return Promise.reject(new Error(`${helper} no se puede usar dentro de tenantTransaction: la transacción ya tiene su espacio y su conexión.`));
  }
  const origin: Origin = { ip: outer?.ip ?? null, userAgent: outer?.userAgent ?? null, actor: outer?.actor ?? null };
  return spaceContext.run({ ...store, ...origin }, async () => await work());
}

/** The helper that makes `store` one that only reads, as the errors name it: null when the work in it may write. */
export function readOnlyHelper(store: SpaceStore | undefined): 'allSpaces' | 'forUser' | null {
  if (store?.allSpaces) return 'allSpaces';
  return store?.ownUser ? 'forUser' : null;
}

/** A whole, positive id, or an error that names the helper. */
function checkedId(helper: string, id: number): number {
  if (!isId(id)) throw new Error(`${helper} recibió un id que no es válido: ${shown(id)}.`);
  return id;
}

/** What `withSpace` may be given besides the space. */
export interface WithSpaceOptions {
  /** The work is of the console too (`asConsole`): it writes the users, their flags included, as it writes the space. */
  console?: true;
}

/**
 * Runs `work` in the space `spaceId`, for code outside a request: the seed, the mover of the
 * attachments, the timers of the events, a public route that names its space. Reads and writes of
 * that space only. With `{ console: true }`, a write that needs the space and the console at once, in
 * one transaction, which `asConsole` alone cannot give: the seed, which marks the superadmin and the
 * assistant as it writes their memberships. Not inside `tenantTransaction`.
 */
export function withSpace<T>(spaceId: number, work: () => T | Promise<T>, options: WithSpaceOptions = {}): Promise<T> {
  const id = checkedId('withSpace', spaceId);
  return enter('withSpace', { ...emptyStore(), spaceId: id, console: options.console === true }, work);
}

/**
 * Runs `work` reading every space (docs/multi-tenant.md 3.5): the reads of tenant models go without
 * the filter of a space, and any write is refused, here and by the policies of the database. A read of
 * User may bring its memberships, each with its role and its space. For the login, which looks for a
 * user by name before it knows who it is, the mover of the attachments, the exporter and the readings
 * of the console: context-callers.spec.ts has the list of who may call it, and `forUser`, `asConsole`
 * and the console of `withSpace`. Not inside `tenantTransaction`.
 */
export function allSpaces<T>(work: () => T | Promise<T>): Promise<T> {
  return enter('allSpaces', { ...emptyStore(), allSpaces: true }, work);
}

/**
 * Runs `work` for the user `userId`, before a space is known: `JwtGuard`, and the login once the password
 * is the right one, read the user of a session and, in the same query, their memberships, each with its
 * role and its space. Every read of User and
 * of Membership finds only the rows of that user, whatever its `where` says. Gives no space: any other
 * tenant model refuses to run in it, and so does any write. Not inside `tenantTransaction`.
 */
export function forUser<T>(userId: number, work: () => T | Promise<T>): Promise<T> {
  const id = checkedId('forUser', userId);
  return enter('forUser', { ...emptyStore(), userId: id, ownUser: true }, work);
}

/**
 * Runs `work` as the console of the superadmin (phase 3), the seed and the importer: the global
 * models (users, spaces). Only here, and in `withSpace` with `{ console: true }`, does the database show
 * every user, delete one, and let who is a superadmin or the assistant change. Gives no space: what it
 * does in one goes inside `withSpace`. Not inside `tenantTransaction`.
 */
export function asConsole<T>(work: () => T | Promise<T>): Promise<T> {
  return enter('asConsole', { ...emptyStore(), console: true }, work);
}

/**
 * Runs `work` on its own, apart from the request and from the transaction it was started in, which may
 * end before it does: in the space `spaceId`, or in none. Nothing of them stays, the actor neither.
 * Only for what goes on after the answer: the rows of the audit of what is not a change (`AuditService`),
 * and the purge of a deleted space (`SpacePurge`).
 */
export function detached<T>(spaceId: number | null, work: () => T | Promise<T>): Promise<T> {
  const id = spaceId === null ? null : checkedId('detached', spaceId);
  return spaceContext.run({ ...emptyStore(), spaceId: id }, async () => await work());
}
