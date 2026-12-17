import { Prisma } from '@prisma/client';
import { readOnlyHelper, spaceContext, storedId } from './space-context';
import type { SpaceStore } from './space-context';
import type { ScopedClient, ScopedTx } from './tenant-prisma';

// The hooks of the two extended clients of docs/multi-tenant.md 3.2, as plain functions over the
// parameters Prisma gives a query extension, so the tests reach them without a database:
// - `scopedOperation`, the hook of ScopedPrisma: the filter of the space, nothing else;
// - `tenantOperation`, the hook of TenantPrisma: the same filter, `set_config` in a batch with the
//   query, and inside `tenantTransaction` every call sent to its transaction.
// tenant-prisma.ts builds the clients with them.

/**
 * The models of a team's data (docs/multi-tenant.md 2): every row has `spaceId`, and every query of
 * them goes to one space. A new model goes in one of the two lists, or every query of it fails: the
 * spec of the extension checks both against the schema. AuditLog is the one whose `spaceId` may be
 * null, in the rows of the whole installation: no query in a space finds one of those, and none writes
 * one either (they enter through a function of the database, `AuditService`).
 */
export const TENANT_MODELS: ReadonlySet<Prisma.ModelName> = new Set<Prisma.ModelName>([
  'Assignee',
  'TicketAssignee',
  'Company',
  'SupportType',
  'TicketSupportType',
  'SystemModule',
  'SlaPolicy',
  'Ticket',
  'TicketNote',
  'Attachment',
  'TicketHistory',
  'Setting',
  'UserPreference',
  'AiProviderConfig',
  'Notice',
  'SpaceRole',
  'Membership',
  'AuditLog',
  'Alert',
]);

/**
 * The models whose rows are written once and stay (docs/multi-tenant.md, 1E and 10.9): they are read and added
 * to, nothing else, in any context. The database refuses the rest too, to whatever role: here it fails
 * before it runs, and says why.
 */
export const APPEND_ONLY_MODELS: ReadonlySet<Prisma.ModelName> = new Set<Prisma.ModelName>(['AuditLog', 'Alert']);

/**
 * The models of the whole installation: no `spaceId`, no filter here but the one of `forUser`; which
 * users a query sees and changes, the policies of the database say (docs/multi-tenant.md 3.5). Inside
 * `tenantTransaction` they still go to its transaction. A query never follows a relation of theirs
 * into a tenant model (`refuseGlobalToTenant`): `User.created` or `Space.tickets` would reach the rows
 * of every space. The one exception is `User.memberships`, for `JwtGuard` and the login
 * (`ACCESS_RELATIONS`).
 */
export const GLOBAL_MODELS: ReadonlySet<Prisma.ModelName> = new Set<Prisma.ModelName>(['Space', 'InstanceSetting', 'User']);

/** Each relation of each model of the schema, by the name of its field: `User` → `created` → `Ticket`. */
const RELATIONS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(
  Prisma.dmmf.datamodel.models.map((model) => [
    model.name,
    new Map(model.fields.filter((field) => field.kind === 'object').map((field) => [field.name, field.type])),
  ]),
);

/**
 * The keys of the arguments of a query whose value is still about the same model: Prisma's own,
 * never the name of a field (the spec checks the schema for it). `where` and its logic, the filters
 * of a relation, `include`, `select`, `orderBy`, `_count`, and the nested writes.
 */
export const SAME_MODEL_KEYS: ReadonlySet<string> = new Set([
  'where',
  'cursor',
  'having',
  'AND',
  'OR',
  'NOT',
  'some',
  'every',
  'none',
  'is',
  'isNot',
  'include',
  'select',
  'orderBy',
  '_count',
  'data',
  'create',
  'createMany',
  'connectOrCreate',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
  'set',
  'connect',
  'disconnect',
]);

/**
 * What a read of the access of a user may follow (docs/multi-tenant.md 3.5 and 1D), by model: from the
 * user to their memberships, and from each one to its role and its space, no further. `JwtGuard` and
 * the login read all of it in one query, before there is a space, under `forUser` (`SESSION_USER`).
 * `allSpaces`, which reads every space, may do it for any user. From the role or the space, a relation
 * back (`SpaceRole.memberships`) would reach the memberships of other users.
 */
const ACCESS_RELATIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['User', new Set(['memberships'])],
  ['Membership', new Set(['role', 'space'])],
]);

const leadsGlobalToTenant = (from: string, to: string): boolean => GLOBAL_MODELS.has(from as Prisma.ModelName) && TENANT_MODELS.has(to as Prisma.ModelName);

/** The error of a query that reaches a tenant model through a relation of a global one. */
const globalToTenantError = (what: string, from: string, field: string, to: string): Error =>
  new Error(
    `${what} sigue la relación ${from}.${field} hacia ${to}: desde un modelo global llegaría a las filas de cualquier espacio, sin el filtro del suyo. ` +
      `Consulta ${to} por su cuenta.`,
  );

/** Why a query may not follow the relation `field` of `from`, or null when it may. `access`: it reads the access of a user (`ACCESS_RELATIONS`). */
function relationRefusal(what: string, from: string, field: string, to: string, access: boolean): Error | null {
  if (access && ACCESS_RELATIONS.get(from)?.has(field)) return null;
  if (leadsGlobalToTenant(from, to)) return globalToTenantError(what, from, field, to);
  if (!access) return null;
  return new Error(
    `${what} sigue la relación ${from}.${field} hacia ${to}: al leer el acceso de un usuario (allSpaces o forUser) solo se llega a sus membresías, y de cada una a su rol y a su espacio.`,
  );
}

/**
 * Throws when the arguments of a query of `model` follow a relation from a global model to a tenant
 * one, at any depth and in any part of them: `include`, `select`, `_count` (also `_count: true`,
 * which counts every relation), `where` and the filters of a relation, `orderBy`, and the nested
 * writes of `data`. The extension only filters the model a query names: the rows a relation reaches
 * from a global model (`User.created`, `Space.tickets`) would come from every space, and even a filter
 * on them would tell whether a row of another space exists. From a tenant model, its relations to
 * other tenant models stay in its space (their keys hold `spaceId`, docs/multi-tenant.md 3.7), and the
 * one to a global model is walked the same way: `Ticket.createdBy.created` is refused too.
 *
 * With `access`, for a read of the access of a user, the query may follow `User.memberships` from the
 * user it names, and from there only what `ACCESS_RELATIONS` lists.
 *
 * Throws as well for a `cursor` below the top level of the arguments, the page of a relation in an
 * `include` or a `select`: Prisma finds the row a cursor names with a query of its own, without the
 * `where` the extension adds, so whether it finds one, and where its values sort, would tell about a
 * row of another space. No query of the API pages a relation; the top-level cursor gets the space in
 * `scopedArgs`.
 */
function refuseGlobalToTenant(what: string, model: string, args: unknown, access = false): void {
  walkRelations(what, model, args, undefined, access);
}

function walkRelations(what: string, model: string, value: unknown, parentKey: string | undefined, access: boolean): void {
  if (Array.isArray(value)) {
    for (const item of value) walkRelations(what, model, item, parentKey, access);
    return;
  }
  if (!isObject(value)) return;
  const relations = RELATIONS.get(model);
  for (const [key, child] of Object.entries(value)) {
    const target = relations?.get(key);
    if (key === 'cursor' && parentKey !== undefined) {
      throw new Error(
        `${what} pagina ${model} con un cursor dentro de una relación: Prisma busca la fila del cursor sin el filtro del espacio. ` +
          `Usa cursor solo en el nivel superior de la consulta, o consulta ${model} por su cuenta.`,
      );
    }
    if (target !== undefined) {
      const refusal = relationRefusal(what, model, key, target, access);
      if (refusal) throw refusal;
      walkRelations(what, target, child, key, access);
    } else if (key === '_count' && child === true && (parentKey === 'select' || parentKey === 'include')) {
      // Every relation of the model: the count of each one that leads to a tenant model would cross spaces.
      for (const [field, to] of relations ?? []) {
        const refusal = relationRefusal(what, model, field, to, access);
        if (refusal) throw refusal;
      }
    } else if (SAME_MODEL_KEYS.has(key)) {
      walkRelations(what, model, child, key, access);
    }
  }
}

/** The operations that only read: under `allSpaces` they see every space. */
const READS = new Set(['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy']);

/** The writes whose `where` gets the space. */
const FILTERED_WRITES = new Set(['update', 'updateMany', 'updateManyAndReturn', 'delete', 'deleteMany']);

/** The writes whose new rows get the space. */
const CREATES = new Set(['create', 'createMany', 'createManyAndReturn']);

/** The SQL a TenantPrisma may run: the templates, never the Unsafe variants (docs/multi-tenant.md 10.6). */
const RAW = new Set(['$queryRaw', '$executeRaw']);

/** What Prisma gives the hook of a query extension (`query.$allOperations`). */
export interface OperationParams {
  /** The model, as the schema names it (`Company`); undefined for raw SQL. */
  model?: string;
  operation: string;
  args: unknown;
  query: (args: unknown) => Prisma.PrismaPromise<unknown>;
  /** Undocumented: only its `dataPath`, which says a call is fluent (`findUnique(…).notes()`). */
  __internalParams?: { dataPath?: unknown };
}

type Row = Record<string, unknown>;

const isObject = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `where` restricted by `condition`, as one more condition (AND): what the query already asks stays, and finds nothing when it asks for another. */
function whereAlso(where: unknown, condition: Row): Row {
  if (where === undefined) return condition;
  if (!isObject(where)) throw new Error('La consulta tiene un where que no es un objeto.');
  const and: unknown[] = where.AND === undefined ? [] : Array.isArray(where.AND) ? where.AND : [where.AND];
  return { ...where, AND: [...and, condition] };
}

/** `where` restricted to `spaceId`: a space the query already names stays, and a different one finds nothing. */
const whereInSpace = (where: unknown, spaceId: number): Row => whereAlso(where, { spaceId });

/** `args` as the arguments of a query, which is an object or nothing. */
function givenArgs(args: unknown, what: string): Row {
  if (args !== undefined && !isObject(args)) throw new Error(`${what} recibió argumentos que no son un objeto.`);
  return args ?? {};
}

/**
 * The arguments of a read under `forUser` restricted to the rows of its user: `column` is the one that
 * says whose a row is. No cursor: Prisma finds its row without the `where` (see `cursorInSpace`), and
 * it would tell about another user.
 */
function readOfOwnUser(args: unknown, column: 'id' | 'userId', store: SpaceStore, what: string): Row {
  const userId = storedId(store, 'userId', what);
  if (userId === null) throw new Error(`${what} con forUser y sin un usuario en el contexto.`);
  const given = givenArgs(args, what);
  if (given.cursor !== undefined) {
    throw new Error(`${what} pagina con un cursor bajo forUser: Prisma busca la fila del cursor sin el filtro del usuario.`);
  }
  return { ...given, where: whereAlso(given.where, { [column]: userId }) };
}

/** The error of a write under `allSpaces` or `forUser` (`helper`), which only read. */
const readOnlyError = (what: string, helper: string, global: boolean): Error =>
  new Error(
    `${what} escribe, y ${helper} es solo de lectura: ` +
      (global ? 'un modelo global se escribe en la petición o con asConsole.' : 'las escrituras van con withSpace, un espacio a la vez.'),
  );

/** One new row in `spaceId`. A row that names another space is a bug of the caller: it fails, and nothing is written. */
function rowInSpace(row: unknown, spaceId: number, model: string): Row {
  if (!isObject(row)) throw new Error(`Una fila nueva de ${model} no es un objeto.`);
  if (row.spaceId !== undefined && row.spaceId !== spaceId) {
    throw new Error(`Una fila nueva de ${model} nombra el espacio ${JSON.stringify(row.spaceId)} desde el espacio ${spaceId}: no se escribió nada.`);
  }
  return { ...row, spaceId };
}

/** `data` of a create: one row, or a list of them (`createMany`). */
function dataInSpace(data: unknown, spaceId: number, model: string): Row | Row[] {
  return Array.isArray(data) ? data.map((row) => rowInSpace(row, spaceId, model)) : rowInSpace(data, spaceId, model);
}

/**
 * `where` of an upsert in `spaceId`. One that is only a unique key holding the space
 * (`{ spaceId_key: { spaceId, key } }`, the way every upsert of the API is written) already finds
 * rows of one space: it stays as it is, so Prisma still runs the upsert in the database, one
 * INSERT … ON CONFLICT. With one more condition Prisma would read first and write after, and two
 * first writes of the same key at the same time could fail (P2002). A key that names another space
 * is a bug of the caller: it fails, and nothing is written. Any other `where` gets the space as one
 * more condition, as the rest of the queries.
 */
function upsertWhereInSpace(where: unknown, spaceId: number, model: string): Row {
  const entries = isObject(where) ? Object.entries(where) : [];
  if (entries.length === 1) {
    const [name, key] = entries[0];
    if (name.split('_').includes('spaceId') && isObject(key) && key.spaceId !== undefined) {
      if (key.spaceId !== spaceId) {
        throw new Error(`El upsert de ${model} nombra el espacio ${JSON.stringify(key.spaceId)} desde el espacio ${spaceId}: no se escribió nada.`);
      }
      return where as Row;
    }
  }
  return whereInSpace(where, spaceId);
}

/**
 * The `cursor` of a read in `spaceId`. Prisma finds the row a cursor names with a query of its own,
 * without the `where`: a cursor on a row of another space would tell whether it exists, and where its
 * values sort among the rows of the space. With the space in it, that row is not found, as a cursor
 * on a row that does not exist. One that names another space is a bug of the caller: it fails.
 */
function cursorInSpace(cursor: unknown, spaceId: number, what: string): Row {
  if (!isObject(cursor)) throw new Error(`${what} recibió un cursor que no es un objeto.`);
  if (cursor.spaceId !== undefined && cursor.spaceId !== spaceId) {
    throw new Error(`El cursor de ${what} nombra el espacio ${JSON.stringify(cursor.spaceId)} desde el espacio ${spaceId}.`);
  }
  return { ...cursor, spaceId };
}

/**
 * The arguments of a query of `model` restricted to the space of `store` (docs/multi-tenant.md 3.2):
 * `AND spaceId` in the `where` of every read, update, delete, count, aggregate, groupBy and upsert
 * (an upsert by a unique key that already holds the space keeps it as it is: `upsertWhereInSpace`),
 * `spaceId` in the `cursor` of a read (`cursorInSpace`), and `spaceId` in every new row (create, the
 * create of upsert, each row of createMany and createManyAndReturn). Unchecked inputs only
 * (`companyId`, not `company: { connect }`). A global model goes as it came, with or without a store.
 *
 * Under `forUser` there is no space: a read of User gets `AND id`, and one of Membership `AND userId`,
 * with the user of `store`. No other tenant model runs there, SpaceRole neither: the role of each
 * membership comes with it.
 *
 * Fails closed, never runs a query of a team's data it is not sure of: without a store, without a
 * space, with a space that is not an id (undefined, NaN, a text: `storedId`), with a model or an
 * operation it does not know, with a change or a delete of a model whose rows stay
 * (`APPEND_ONLY_MODELS`), and, for every model, with a write under `allSpaces` or `forUser`, a
 * relation followed from a global model into a tenant one or a cursor inside a relation
 * (`refuseGlobalToTenant`). Only a read of User under those two, or of Membership under `forUser`, may
 * follow the relations of `ACCESS_RELATIONS`.
 */
export function scopedArgs(model: string, operation: string, args: unknown, store: SpaceStore | undefined): unknown {
  const global = GLOBAL_MODELS.has(model as Prisma.ModelName);
  if (!global && !TENANT_MODELS.has(model as Prisma.ModelName)) {
    throw new Error(`El modelo ${model} no es de un espacio ni global (TENANT_MODELS y GLOBAL_MODELS de spaces/prisma-extension.ts): no se consulta.`);
  }
  const what = `${model}.${operation}`;
  const reads = READS.has(operation);
  const readOnly = readOnlyHelper(store);
  if (!reads && !CREATES.has(operation) && APPEND_ONLY_MODELS.has(model as Prisma.ModelName)) {
    throw new Error(`${what} cambiaría filas de ${model}, que solo se agregan y se leen: ni se cambian ni se borran.`);
  }
  const ownRows = readOnly === 'forUser' && model === 'Membership';
  refuseGlobalToTenant(what, model, args, reads && (ownRows || (readOnly !== null && model === 'User')));
  if (global) {
    if (!store || !readOnly) return args;
    if (!reads) throw readOnlyError(what, readOnly, true);
    return readOnly === 'forUser' && model === 'User' ? readOfOwnUser(args, 'id', store, what) : args;
  }
  if (!store) {
    throw new Error(`${what} sin el contexto de un espacio: fuera de una petición se usa withSpace, allSpaces, forUser o asConsole (docs/multi-tenant.md 3.1).`);
  }
  if (!reads && !FILTERED_WRITES.has(operation) && !CREATES.has(operation) && operation !== 'upsert') {
    throw new Error(`La operación ${what} no se conoce: no se sabe cómo acotarla a un espacio.`);
  }
  if (readOnly && !reads) throw readOnlyError(what, readOnly, false);
  if (readOnly === 'allSpaces') return args;
  if (ownRows) return readOfOwnUser(args, 'userId', store, what);
  const spaceId = storedId(store, 'spaceId', what);
  if (spaceId === null) {
    throw new Error(
      `${what} sin un espacio: la ruta es pública, o el trabajo corre con forUser o asConsole, o la instalación no tiene espacio por defecto. Usa withSpace(id, …).`,
    );
  }

  const given = givenArgs(args, what);
  if (CREATES.has(operation)) return { ...given, data: dataInSpace(given.data, spaceId, model) };
  if (operation === 'upsert') return { ...given, where: upsertWhereInSpace(given.where, spaceId, model), create: rowInSpace(given.create, spaceId, model) };
  const where = whereInSpace(given.where, spaceId);
  return given.cursor === undefined ? { ...given, where } : { ...given, where, cursor: cursorInSpace(given.cursor, spaceId, what) };
}

/**
 * The statement that names the context of `store` to PostgreSQL, for the transaction it runs in
 * (`set_config(…, true)`): the space, the user, and the flags of `allSpaces` and `asConsole`, which
 * the defaults of `spaceId` and the policies read (docs/multi-tenant.md 3.4 and 3.5). Every
 * value goes as text: a number of JS is sent as a bigint, and `set_config` refuses it (P2010, S4).
 * What the store does not have goes as '' (the defaults read it with NULLIF). A space or a user that
 * is neither an id nor null throws (`storedId`): String(undefined) would name the space 'undefined'.
 *
 * With `statementTimeout` (ms), the start of a `tenantTransaction` also sets the `statement_timeout`
 * of its statements in the same statement, one round trip.
 */
export function setConfigStatement(db: Pick<ScopedClient, '$executeRaw'>, store: SpaceStore, statementTimeout?: number): Prisma.PrismaPromise<number> {
  const spaceId = storedId(store, 'spaceId', 'set_config');
  const userId = storedId(store, 'userId', 'set_config');
  const space = spaceId === null ? '' : String(spaceId);
  const user = userId === null ? '' : String(userId);
  const all = store.allSpaces ? 'on' : '';
  const asConsole = store.console ? 'on' : '';
  if (statementTimeout === undefined) {
    return db.$executeRaw`SELECT set_config('app.space_id', ${space}, true), set_config('app.user_id', ${user}, true),
      set_config('app.all_spaces', ${all}, true), set_config('app.console', ${asConsole}, true)`;
  }
  return db.$executeRaw`SELECT set_config('app.space_id', ${space}, true), set_config('app.user_id', ${user}, true),
    set_config('app.all_spaces', ${all}, true), set_config('app.console', ${asConsole}, true),
    set_config('statement_timeout', ${`${statementTimeout}ms`}, true)`;
}

/** The hook of ScopedPrisma: the arguments restricted to the space of the context, and the query as Prisma would run it. */
export function scopedOperation({ model, operation, args, query }: OperationParams): Prisma.PrismaPromise<unknown> {
  if (model === undefined) return query(args);
  return query(scopedArgs(model, operation, args, spaceContext.getStore()));
}

/** What a TenantPrisma needs of the root client: a batch, and the statement of the context in it. */
export interface BatchRoot {
  $transaction(queries: Prisma.PrismaPromise<unknown>[]): Promise<unknown[]>;
  $executeRaw: ScopedClient['$executeRaw'];
}

/** A method of a model of a client, as `redirect` calls it. */
type ModelMethod = (args: unknown) => Promise<unknown>;

/** `Company` as the client names its model: `company`. */
const delegateName = (model: string): string => model.charAt(0).toLowerCase() + model.slice(1);

/**
 * The call sent, as it came, to the transaction of `tenantTransaction`: the same connection, the same
 * transaction, its rollback (prisma#20678). Its own hook (ScopedPrisma's) applies the filter, so a
 * redirected call goes through two hooks and no more (depth 1, spike S1).
 */
function redirect(tx: ScopedTx, model: string | undefined, operation: string, args: unknown): Promise<unknown> {
  if (model === undefined) {
    if (operation === '$queryRaw') return tx.$queryRaw(args as Prisma.Sql);
    if (operation === '$executeRaw') return tx.$executeRaw(args as Prisma.Sql);
    throw new Error(`${operation} no se permite en TenantPrisma: el SQL va con las plantillas de $queryRaw o $executeRaw.`);
  }
  const delegate = (tx as unknown as Record<string, Record<string, ModelMethod> | undefined>)[delegateName(model)];
  const method = delegate?.[operation];
  if (typeof method !== 'function') throw new Error(`La transacción no tiene ${model}.${operation}.`);
  return method.call(delegate, args);
}

/**
 * Whether a read found a row whose relation was gone by the time it looked for it. Prisma reads each relation in a
 * statement of its own: between the two, somebody else may have changed the row and deleted what it pointed at, as
 * with a role that its members no longer have. Prisma gives this error no code.
 */
const goneMeanwhile = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientUnknownRequestError && error.message.includes('Inconsistent query result');

/** `query` after `set_config` of `store`, in one batch of the root client: the context lasts for this query only. */
async function inBatch(root: BatchRoot, store: SpaceStore, query: Prisma.PrismaPromise<unknown>): Promise<unknown> {
  const [, result] = await root.$transaction([setConfigStatement(root, store), query]);
  return result;
}

/**
 * The hook of TenantPrisma (docs/multi-tenant.md 3.2), for every call of the client, models and raw
 * SQL alike:
 * - inside `tenantTransaction` (the store has `tx`), the call goes to that transaction, global models
 *   and raw SQL included;
 * - a tenant model gets the filter of `scopedArgs` and runs after `set_config`, in a batch of its own;
 * - raw SQL runs after `set_config` too, and needs a context, and one that is neither `allSpaces` nor
 *   `forUser`: SQL written by hand could write, and those two only read;
 * - a global model gets no filter, and is refused when it follows a relation into a tenant model
 *   (`scopedArgs`, as inside the transaction). It runs after `set_config` as well: the policies of User
 *   (docs/multi-tenant.md 3.5) ask who reads and writes it, and from where. It is the one that may run
 *   without a context, as it came: the spaces and the default one are read as the API starts, before there
 *   is one. With none, the database shows the superadmins and no other user.
 * Outside a transaction, a read that something deleted broke in the middle is done once more (`goneMeanwhile`).
 *
 * A fluent call (`findUnique(…).notes()`) fails: sent to the transaction it would answer the wrapper
 * `{ notes: […] }` instead of the list (spike S1). Inside the transaction, the hook of its own
 * client (ScopedPrisma's, `scopedOperation`) checks the arguments of the call.
 */
export async function tenantOperation(root: BatchRoot, params: OperationParams): Promise<unknown> {
  const { model, operation, args, query } = params;
  const dataPath = params.__internalParams?.dataPath;
  if (Array.isArray(dataPath) && dataPath.length > 0) {
    throw new Error(`TenantPrisma no admite llamadas encadenadas (${model ?? ''}.${operation}(…).${dataPath.filter((step) => step !== 'select').join('.')}()): usa include o select.`);
  }

  const store = spaceContext.getStore();
  const readOnly = readOnlyHelper(store);
  if (model === undefined && readOnly) {
    throw new Error(`${operation} corre SQL escrito a mano, que podría escribir, y ${readOnly} es solo de lectura: las escrituras van con withSpace, un espacio a la vez.`);
  }
  if (store?.tx) return redirect(store.tx, model, operation, args);

  if (model === undefined) {
    if (!RAW.has(operation)) throw new Error(`${operation} no se permite en TenantPrisma: el SQL va con las plantillas de $queryRaw o $executeRaw.`);
    if (!store) {
      throw new Error(`${operation} sin el contexto de un espacio: fuera de una petición se usa withSpace, allSpaces, forUser o asConsole (docs/multi-tenant.md 3.1).`);
    }
    return inBatch(root, store, query(args));
  }
  // Throws before anything runs when the context or the arguments do not allow the query.
  const scoped = scopedArgs(model, operation, args, store);
  const run = async (): Promise<unknown> => (store ? inBatch(root, store, query(scoped)) : query(scoped));
  try {
    return await run();
  } catch (error) {
    if (READS.has(operation) && goneMeanwhile(error)) return run();
    throw error;
  }
}
