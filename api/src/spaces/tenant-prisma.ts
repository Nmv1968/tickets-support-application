import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { transactionMaxWait } from '../prisma.service';
import { scopedOperation, setConfigStatement, tenantOperation } from './prisma-extension';
import type { BatchRoot, OperationParams } from './prisma-extension';
import { readOnlyHelper, requireStore, spaceContext, storedId } from './space-context';
import type { SpaceStore } from './space-context';

// The two clients of the database that the code of the API uses (docs/multi-tenant.md 3.2 and 3.3),
// over the one pool of the root client (PrismaService):
// - TenantPrisma, the one every service injects: each query of a team's data goes to the space of
//   the context, and inside `tenantTransaction` every call goes to its transaction.
// - ScopedPrisma, only the filter of the space: `tenantTransaction` opens its transactions on it.
// The root client is left to the files the guard of the clients allows (client-guard.spec.ts).

/** The models of the client: `company`, `ticket`... */
type ModelKey = Uncapitalize<Prisma.ModelName>;

/**
 * A client a function receives as a parameter (docs/multi-tenant.md 3.3): the models and the SQL
 * templates, nothing else. TenantPrisma is one, and so is the transaction `tenantTransaction` gives.
 * For a function that works the same in or out of a transaction (`xlsxExport(prisma)`).
 */
export type ScopedClient = Pick<Prisma.TransactionClient, ModelKey | '$queryRaw' | '$executeRaw'>;

/**
 * What tells a transaction from TenantPrisma: it has no `tenantTransaction` of its own. TenantPrisma
 * runs each statement in a transaction of its own, so a function that needs several to share one
 * (an advisory lock and the insert it guards) asks for this, and TenantPrisma does not compile there.
 */
export interface InTransaction {
  readonly tenantTransaction?: never;
}

/**
 * The client of a transaction of `tenantTransaction` (its `tx`), for a function that must run inside
 * one: `storeCases(tx)`, `allocateTicketNumbers(tx)`.
 */
export type ScopedTx = ScopedClient & InTransaction;

/** How a `tenantTransaction` runs. */
export interface TenantTransactionOptions {
  /**
   * How long it may run before Prisma rolls it back (P2028, a 503): 5 000 ms unless given. Each of
   * its statements is cut at that time too, or at the 30 s of the role if that is less
   * (`statement_timeout`, see `transactionsOn`). The reads of a request give `readTransaction`, and
   * the import of a sheet its 120 s.
   */
  timeout?: number;
  /** How long it may wait for a connection of the pool: the `pool_timeout` of DATABASE_URL unless given (`transactionMaxWait`). */
  maxWait?: number;
  isolationLevel?: Prisma.TransactionIsolationLevel;
}

/** The `timeout` of a `tenantTransaction` that gives none (spike S4). */
export const DEFAULT_TRANSACTION_TIMEOUT = 5_000;

/**
 * The `statement_timeout` of the role the API connects as, in ms: `APP_ROLE_TIMEOUTS` of db-roles.ts
 * (30s), which the spec of the extension compares with this.
 */
export const ROLE_STATEMENT_TIMEOUT = 30_000;

/**
 * The options of a transaction that only groups `reads` reads of a request (the list of cases, the
 * bell, the template of the import, the names of the filters of the PDF): 30 s for each, what each had
 * as a query of its own, before they shared a transaction. They share its one connection, so they run
 * one after the other: with 30 s for them all, a search that took 20 s and a count that took 15 s
 * would answer a 503 where they used to load slowly, side by side. Each statement is still cut at
 * the 30 s of the role (`transactionsOn`).
 */
export function readTransaction(reads: number): TenantTransactionOptions {
  return { timeout: reads * ROLE_STATEMENT_TIMEOUT };
}

/**
 * The client of the database every service injects (`constructor(private readonly prisma:
 * TenantPrisma)`). Each query of a tenant model goes to the space of the context, with `AND spaceId`
 * in its `where` and `spaceId` in its new rows, after `set_config` of that space in the same batch.
 * Without a context, or without a space, it throws before anything runs. The global models (User,
 * Space, InstanceSetting) go without a filter, after `set_config` too, and follow no relation into the
 * models of a space. The policies of the database say the same of every query, and of User which ones the
 * context may read and write (docs/multi-tenant.md 3.5). The one exception is who is logging in: under `forUser` a read finds only that user and their
 * memberships, and there, as under `allSpaces`, a read of User may bring its memberships, each with its
 * role and its space (`ACCESS_RELATIONS` of prisma-extension.ts).
 *
 * No `$transaction`: use `tenantTransaction`, which gives the work one connection and one space. No
 * fluent calls (`findUnique(…).notes()`): use `include` or `select`.
 */
export interface TenantPrisma extends ScopedClient {
  /**
   * Runs `fn` in one interactive transaction of the space of the context (docs/multi-tenant.md 3.3),
   * with `set_config` once at its start. Inside `fn`, every call of TenantPrisma, from any service,
   * goes to `tx`: the same connection and the same rollback. `fn` awaits every query it starts: work
   * left running after `fn` ends fails, the transaction is closed by then. Not inside another one: a
   * nested call throws. Nor under `allSpaces` or `forUser`, which only read: `fn` could write with raw
   * SQL on `tx`.
   */
  tenantTransaction<T>(fn: (tx: ScopedTx) => Promise<T>, options?: TenantTransactionOptions): Promise<T>;
}

/**
 * The token of TenantPrisma for Nest: `PrismaModule` provides the client under it, and a parameter of
 * a constructor typed `TenantPrisma` gets it, without `@Inject`.
 */
export const TenantPrisma = class TenantPrisma {} as unknown as abstract new () => TenantPrisma;

/** The client `tenantTransaction` opens its transactions on: the filter of the space, no redirection, no `set_config`. */
export interface ScopedPrisma extends ScopedClient, Pick<PrismaClient, '$transaction'> {}

/**
 * The token of ScopedPrisma for Nest. Only `tenantTransaction` uses it: the services inject
 * TenantPrisma. Its `$transaction` opens without `set_config`, and the calls of TenantPrisma made
 * inside it would go to another connection: `PrismaModule` does not export it, and
 * `client-guard.spec.ts` refuses its name outside the files that build the clients.
 */
export const ScopedPrisma = class ScopedPrisma {} as unknown as abstract new () => ScopedPrisma;

/** What `createScopedPrisma` and `createTenantPrisma` need of the root client. */
export type RootClient = Pick<PrismaClient, '$extends' | '$transaction' | '$executeRaw'>;

/** Refuses a root that is not a client of Prisma, such as a fake of PrismaService left in a test. */
function checkedRoot(root: RootClient): RootClient {
  if (typeof (root as Partial<RootClient>).$extends !== 'function') {
    throw new Error('PrismaService no es un cliente de Prisma. En una prueba, reemplaza TenantPrisma (fakeTenantPrisma de common/testing.ts), no PrismaService.');
  }
  return root;
}

/** The query extension of ScopedPrisma: `scopedOperation` on every model. */
const scopedExtension = Prisma.defineExtension({
  name: 'scoped-prisma',
  query: { $allModels: { $allOperations: (params) => scopedOperation(params as unknown as OperationParams) } },
});

/** ScopedPrisma over `root`: its pool, its engine. */
export function createScopedPrisma(root: RootClient): ScopedPrisma {
  return checkedRoot(root).$extends(scopedExtension) as unknown as ScopedPrisma;
}

/**
 * Opens a transaction for `tenantTransaction`: on a client that only filters, with the context
 * named once at its start. Never on the root client, whose transaction has no `$extends` and so no
 * filter, nor on TenantPrisma, whose calls would go back into its redirection without end (S1).
 */
export type TransactionOpener = <T>(store: SpaceStore, work: (tx: ScopedTx) => Promise<T>, options: TenantTransactionOptions) => Promise<T>;

/**
 * The `TransactionOpener` of ScopedPrisma. Its first statement names the context and cuts each
 * statement of the transaction at its `timeout`, or at the 30 s of the role if that is less
 * (`statement_timeout`, local to the transaction). Prisma's `timeout` alone does not stop a statement
 * that is running: the connection would stay busy, and the answer would wait, until the statement
 * ends, up to those 30 s, and only then would Prisma roll back. A transaction that needs longer
 * statements raises it itself, as the import does (`IMPORT_STATEMENT_TIMEOUT`).
 */
export function transactionsOn(scoped: ScopedPrisma): TransactionOpener {
  return (store, work, options) => {
    const timeout = options.timeout ?? DEFAULT_TRANSACTION_TIMEOUT;
    return scoped.$transaction(
      async (tx) => {
        await setConfigStatement(tx, store, Math.min(timeout, ROLE_STATEMENT_TIMEOUT));
        return work(tx);
      },
      {
        maxWait: options.maxWait ?? transactionMaxWait(),
        timeout,
        ...(options.isolationLevel ? { isolationLevel: options.isolationLevel } : {}),
      },
    );
  };
}

/**
 * The body of `tenantTransaction`, over any opener: the real one and the fake of the tests share
 * it. Needs a context, refuses to nest and to run under `allSpaces` or `forUser`, and runs `fn` in a
 * copy of the store with `tx`, awaited inside it (a query of Prisma reads the context when it is
 * awaited). Those two only read: the hooks refuse their writes through the models and the raw SQL of
 * TenantPrisma, but not the raw SQL `fn` would run on `tx`, which goes straight to the connection.
 */
export async function runTenantTransaction<T>(open: TransactionOpener, fn: (tx: ScopedTx) => Promise<T>, options: TenantTransactionOptions = {}): Promise<T> {
  const store = requireStore('tenantTransaction');
  if (store.tx) {
    throw new Error('tenantTransaction no se puede anidar: la función ya corre dentro de una transacción. Usa el tx que recibió, o TenantPrisma, que ya va a ella.');
  }
  const readOnly = readOnlyHelper(store);
  if (readOnly) {
    throw new Error(`tenantTransaction no se puede usar con ${readOnly}, que es solo de lectura: lee con consultas sueltas, o escribe con withSpace, un espacio a la vez.`);
  }
  // Before a connection is taken: its set_config would refuse them anyway (`setConfigStatement`).
  storedId(store, 'spaceId', 'tenantTransaction');
  storedId(store, 'userId', 'tenantTransaction');
  return open(store, (tx) => spaceContext.run({ ...store, tx }, async () => await fn(tx)), options);
}

/**
 * Runs `work` in the space `spaceId` inside the transaction `tx` in progress, which then goes on in the
 * space it had, or in none. Only for the copies of the audit (`AuditService.record`), which have to be
 * written with a change that is of no space: anything else has a transaction for each space
 * (`withSpace`). context-callers.spec.ts has the list of who may call it.
 */
export async function inOtherSpace<T>(tx: ScopedTx, spaceId: number, work: () => Promise<T>): Promise<T> {
  const store = requireStore('inOtherSpace');
  if (store.tx !== tx) throw new Error('inOtherSpace va dentro de la tenantTransaction en curso, con su tx.');
  const there = { ...store, spaceId };
  await setConfigStatement(tx, there);
  let result: T;
  try {
    result = await spaceContext.run(there, async () => await work());
  } catch (error) {
    // After a statement that failed PostgreSQL takes no other, and undoes the transaction: the failure to tell is that one.
    await setConfigStatement(tx, store).catch(() => undefined);
    throw error;
  }
  await setConfigStatement(tx, store);
  return result;
}

/** The message of a `$transaction` on TenantPrisma. */
export const NO_TRANSACTION_MESSAGE =
  'TenantPrisma no tiene $transaction: sobre este cliente, la forma interactiva correría en otra conexión y la de lote no sería atómica. Usa tenantTransaction.';

/**
 * The query extension of TenantPrisma over `root`: `tenantOperation` on every call, `$transaction`
 * replaced by an error, and `tenantTransaction` on `scoped`.
 */
export function tenantExtension(root: BatchRoot, scoped: ScopedPrisma) {
  const open = transactionsOn(scoped);
  return Prisma.defineExtension({
    name: 'tenant-prisma',
    query: { $allOperations: (params) => tenantOperation(root, params as unknown as OperationParams) },
    client: {
      $transaction: (): never => {
        throw new Error(NO_TRANSACTION_MESSAGE);
      },
      tenantTransaction: <T>(fn: (tx: ScopedTx) => Promise<T>, options?: TenantTransactionOptions): Promise<T> => runTenantTransaction(open, fn, options),
    },
  });
}

/** TenantPrisma over `root` (its pool) and `scoped` (where its transactions open). */
export function createTenantPrisma(root: RootClient, scoped: ScopedPrisma): TenantPrisma {
  const checked = checkedRoot(root);
  return checked.$extends(tenantExtension(checked as unknown as BatchRoot, scoped)) as unknown as TenantPrisma;
}
