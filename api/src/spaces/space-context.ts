import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import type { PermissionKey } from '../common/permissions';
import type { ScopedTx } from './tenant-prisma';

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
   * when it has none: a public route (JwtGuard leaves before giving one), `forUser`, `asConsole`,
   * `allSpaces`, an installation without a default space. Then a tenant model refuses to run.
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
  /** `allSpaces`: reads of tenant models see every space, writes to them are refused. */
  allSpaces: boolean;
  /**
   * `forUser`: the reads of User and Membership see only the rows of `userId`, and nothing is written.
   * Set only by that helper: a request has a `userId` too, and reads the users and memberships of its space.
   */
  ownUser?: true;
  /** `asConsole`: the console of the superadmin. Gives no space by itself. */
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

/** A store with nothing in it yet: no space, no user, nothing more. */
function emptyStore(ip: string | null): SpaceStore {
  return { spaceId: null, userId: null, superadmin: false, permissions: [], ip, allSpaces: false, console: false };
}

/**
 * Global middleware (`configureApp`, after the parsers of the body): the rest of the request runs
 * inside a store of its own, empty until `JwtGuard` fills it. `run` and not `enterWith`, so the store
 * ends with the request and never reaches another one.
 */
export function spaceContextMiddleware(req: Request, _res: Response, next: NextFunction): void {
  spaceContext.run(emptyStore(req.ip ?? null), next);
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
export type RequestSpace = Pick<SpaceStore, 'spaceId' | 'userId' | 'superadmin' | 'permissions'>;

/**
 * Fills the store of the request with `space` and keeps it on `req` (`req[STORE]`). For `JwtGuard`,
 * after it checked the session, and for the stand-ins of the guard in the tests. Throws when there is
 * no store: the request did not go through `spaceContextMiddleware`, and nothing it does could be
 * given a space. Throws too for a space or a user that is neither an id nor null (`storedId`), before
 * the store changes, and takes the four fields of `space` and nothing else.
 */
export function fillRequestStore(req: RequestWithStore, space: RequestSpace): SpaceStore {
  const store = spaceContext.getStore();
  if (!store) {
    throw new Error(
      'La petición no tiene contexto de espacio: spaceContextMiddleware no corrió antes de la guarda. Registra configureApp (app.setup.ts) en la aplicación.',
    );
  }
  if (store.tx) throw new Error('No se puede cambiar el espacio de una petición dentro de tenantTransaction.');
  const spaceId = storedId(space, 'spaceId', 'fillRequestStore');
  const userId = storedId(space, 'userId', 'fillRequestStore');
  Object.assign(store, { spaceId, userId, superadmin: space.superadmin, permissions: space.permissions });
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
function enter<T>(helper: string, store: Omit<SpaceStore, 'ip'>, work: () => T | Promise<T>): Promise<T> {
  const outer = spaceContext.getStore();
  if (outer?.tx) {
    return Promise.reject(new Error(`${helper} no se puede usar dentro de tenantTransaction: la transacción ya tiene su espacio y su conexión.`));
  }
  return spaceContext.run({ ...store, ip: outer?.ip ?? null }, async () => await work());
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

/**
 * Runs `work` in the space `spaceId`, for code outside a request: the seed, the mover of the
 * attachments, the timers of the events, a public route that names its space. Reads and writes of
 * that space only. Not inside `tenantTransaction`.
 */
export function withSpace<T>(spaceId: number, work: () => T | Promise<T>): Promise<T> {
  const id = checkedId('withSpace', spaceId);
  return enter('withSpace', { ...emptyStore(null), spaceId: id }, work);
}

/**
 * Runs `work` reading every space (docs/multi-tenant.md 3.5): the reads of tenant models go without
 * the filter of a space, and any write is refused. A read of User may bring its memberships, each with
 * its role and its space. For the login, which looks for a user by name before it knows who it is, the
 * mover of the attachments, the exporter and the readings of the console. Not inside
 * `tenantTransaction`.
 */
export function allSpaces<T>(work: () => T | Promise<T>): Promise<T> {
  return enter('allSpaces', { ...emptyStore(null), allSpaces: true }, work);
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
  return enter('forUser', { ...emptyStore(null), userId: id, ownUser: true }, work);
}

/**
 * Runs `work` as the console of the superadmin (phase 3), the seed and the importer: the global
 * models (users, spaces). Gives no space: what it does in one goes inside `withSpace`. Not inside
 * `tenantTransaction`.
 */
export function asConsole<T>(work: () => T | Promise<T>): Promise<T> {
  return enter('asConsole', { ...emptyStore(null), console: true }, work);
}
