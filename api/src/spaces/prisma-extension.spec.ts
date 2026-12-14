import { Prisma, PrismaClient } from '@prisma/client';
import { WITH_CASES } from '../common/named-catalog';
import { inSpace, sqlText, testStore } from '../common/testing';
import { APP_ROLE_TIMEOUTS } from '../db-roles';
import { transactionMaxWait } from '../prisma.service';
import { detailInclude, listInclude } from '../tickets/ticket-mappers';
import { GLOBAL_MODELS, SAME_MODEL_KEYS, TENANT_MODELS, scopedArgs } from './prisma-extension';
import type { BatchRoot } from './prisma-extension';
import { STORE, allSpaces, asConsole, fillRequestStore, forUser, spaceContext, withSpace } from './space-context';
import type { RequestSpace, RequestWithStore, SpaceStore } from './space-context';
import {
  DEFAULT_TRANSACTION_TIMEOUT,
  NO_TRANSACTION_MESSAGE,
  ROLE_STATEMENT_TIMEOUT,
  createScopedPrisma,
  readTransaction,
  tenantExtension,
} from './tenant-prisma';
import type { ScopedPrisma, ScopedTx, TenantPrisma } from './tenant-prisma';

// The two clients of docs/multi-tenant.md 3.2 without a database: the hooks run before Prisma would
// reach one, and a last extension of the tests ("the engine" below) answers in its place, with what
// each query asked for. What only PostgreSQL can show (the same connection, the rollback, P2028) is
// in database/tenant-context.db-spec.ts.

/** A client of Prisma that never connects: nothing listens on that port, and no query gets there. */
const root = new PrismaClient({ datasourceUrl: 'postgresql://nadie:nada@127.0.0.1:9/extension_unit_test' });

afterAll(() => root.$disconnect());

/** A query that reached "the engine": what it asked, after every hook of the clients. */
interface Reached {
  model?: string;
  operation: string;
  args: unknown;
}

/** The last extension of a client of the tests: answers each query with `[]`, and keeps what it asked. */
function engine(reached: Reached[]) {
  return Prisma.defineExtension({
    query: {
      $allOperations: ({ model, operation, args }) => {
        reached.push({ model, operation, args: args as unknown });
        return Promise.resolve([]);
      },
    },
  });
}

/** The values of a statement of a tagged template (`$executeRaw\`…\``), and its text with a ? for each. */
interface Statement {
  text: string;
  values: unknown[];
}

/** A fake of the root client for the batch of TenantPrisma: runs the queries of the batch in order, and keeps each `set_config`. */
function fakeRoot() {
  const statements: Statement[] = [];
  const batches: number[] = [];
  const $executeRaw = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    statements.push({ text: sqlText(strings), values });
    return Promise.resolve(1);
  });
  const $transaction = jest.fn(async (queries: PromiseLike<unknown>[]) => {
    batches.push(queries.length);
    const results: unknown[] = [];
    for (const query of queries) results.push(await query);
    return results;
  });
  return { root: { $executeRaw, $transaction } as unknown as BatchRoot, statements, batches, $transaction };
}

/** A fake of a transaction of ScopedPrisma: every call a mock, and closed once its transaction ends. */
function fakeTransaction() {
  let closed = false;
  const call = (name: string) =>
    jest.fn((...args: unknown[]) => (closed ? Promise.reject(new Error(`Transaction already closed: ${name}`)) : Promise.resolve({ name, args })));
  const tx = {
    company: { findMany: call('company.findMany'), create: call('company.create') },
    user: { update: call('user.update') },
    space: { findFirst: call('space.findFirst') },
    $queryRaw: call('$queryRaw'),
    $executeRaw: call('$executeRaw'),
  };
  const opened: unknown[] = [];
  const scoped = {
    $transaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>, options: unknown) => {
      opened.push(options);
      try {
        return await work(tx);
      } finally {
        closed = true;
      }
    }),
  } as unknown as ScopedPrisma;
  return { tx, scoped, opened };
}

/** TenantPrisma over the fakes, with "the engine" after it. */
function tenantClient() {
  const reached: Reached[] = [];
  const batch = fakeRoot();
  const transaction = fakeTransaction();
  const client = root.$extends(tenantExtension(batch.root, transaction.scoped)).$extends(engine(reached)) as unknown as TenantPrisma;
  return { client, reached, ...batch, ...transaction };
}

/** A store whose space or user is `value`, which the types would not let in: what a header could give, from phase 2. */
const badStore = (field: 'spaceId' | 'userId', value: unknown): SpaceStore => ({ ...testStore(1), [field]: value as number });

/** What the types keep out of a space or a user, and a store filled from a header could still hold. */
const NOT_IDS: [string, unknown, string][] = [
  ['undefined', undefined, 'undefined'],
  ['NaN', Number.NaN, 'NaN'],
  ['a text', '1', '"1"'],
  ['zero', 0, '0'],
  ['a fraction', 1.5, '1.5'],
];

/** ScopedPrisma over the client that never connects, with "the engine" after it. */
function scopedClient() {
  const reached: Reached[] = [];
  const client = (createScopedPrisma(root) as unknown as PrismaClient).$extends(engine(reached)) as unknown as ScopedPrisma;
  return { client, reached };
}

describe('the models of the spaces', () => {
  const models = Prisma.dmmf.datamodel.models;

  // A model added to the schema and to neither list fails every query, and this test says which.
  it('are every model of the schema, each in one list: of a space or global', () => {
    const named = [...TENANT_MODELS, ...GLOBAL_MODELS];

    expect(new Set(named).size).toBe(named.length);
    expect([...named].sort()).toEqual(models.map((model) => model.name).sort());
  });

  it('of a space have a spaceId that cannot be empty, and the global ones have none', () => {
    for (const model of models) {
      const spaceId = model.fields.find((field) => field.name === 'spaceId');
      if (TENANT_MODELS.has(model.name as Prisma.ModelName)) expect({ model: model.name, required: spaceId?.isRequired }).toEqual({ model: model.name, required: true });
      else expect({ model: model.name, spaceId }).toEqual({ model: model.name, spaceId: undefined });
    }
  });

  // The walk of refuseGlobalToTenant tells a relation from a key of Prisma by the name alone.
  it('name no field as a key of the arguments of Prisma', () => {
    const clashes = models.flatMap((model) => model.fields.filter((field) => SAME_MODEL_KEYS.has(field.name)).map((field) => `${model.name}.${field.name}`));

    expect(clashes).toEqual([]);
  });
});

describe('scopedArgs, the filter of the space', () => {
  const store = testStore(4);

  it.each([
    'findUnique',
    'findUniqueOrThrow',
    'findFirst',
    'findFirstOrThrow',
    'findMany',
    'count',
    'aggregate',
    'groupBy',
    'update',
    'updateMany',
    'updateManyAndReturn',
    'delete',
    'deleteMany',
  ])('adds AND spaceId to the where of %s, and keeps the rest', (operation) => {
    const args = { where: { id: 7, AND: [{ active: true }] }, select: { id: true } };

    expect(scopedArgs('Company', operation, args, store)).toEqual({ where: { id: 7, AND: [{ active: true }, { spaceId: 4 }] }, select: { id: true } });
    // What the caller gave is not changed.
    expect(args.where.AND).toEqual([{ active: true }]);
  });

  it('gives a where to a query that had none, and keeps a single AND', () => {
    expect(scopedArgs('Ticket', 'count', undefined, store)).toEqual({ where: { spaceId: 4 } });
    expect(scopedArgs('Ticket', 'findMany', { orderBy: { number: 'asc' } }, store)).toEqual({ orderBy: { number: 'asc' }, where: { spaceId: 4 } });
    expect(scopedArgs('Ticket', 'deleteMany', { where: { AND: { companyId: 2 } } }, store)).toEqual({ where: { AND: [{ companyId: 2 }, { spaceId: 4 }] } });
  });

  // A query that names another space finds nothing: both conditions hold, never the one of the caller alone.
  it('keeps a space the query names, as one more condition', () => {
    expect(scopedArgs('Setting', 'findUnique', { where: { spaceId_key: { spaceId: 9, key: 'staleHours' } } }, store)).toEqual({
      where: { spaceId_key: { spaceId: 9, key: 'staleHours' }, AND: [{ spaceId: 4 }] },
    });
  });

  it('puts the space in every new row: create, createMany, createManyAndReturn and the create of upsert', () => {
    expect(scopedArgs('Company', 'create', { data: { name: 'Acme' }, select: { id: true } }, store)).toEqual({ data: { name: 'Acme', spaceId: 4 }, select: { id: true } });
    expect(scopedArgs('TicketNote', 'createMany', { data: [{ text: 'a' }, { text: 'b' }] }, store)).toEqual({
      data: [
        { text: 'a', spaceId: 4 },
        { text: 'b', spaceId: 4 },
      ],
    });
    expect(scopedArgs('TicketNote', 'createManyAndReturn', { data: { text: 'a' } }, store)).toEqual({ data: { text: 'a', spaceId: 4 } });
    expect(scopedArgs('Setting', 'upsert', { where: { key: 'k' }, create: { key: 'k', value: '1' }, update: { value: '1' } }, store)).toEqual({
      where: { key: 'k', AND: [{ spaceId: 4 }] },
      create: { key: 'k', value: '1', spaceId: 4 },
      update: { value: '1' },
    });
  });

  // Prisma runs such an upsert in the database (INSERT … ON CONFLICT), one statement: with one more
  // condition it would read first and write after, and two first writes of a key could clash (P2002).
  it('keeps the where of an upsert by a unique key that holds its space as it came, and refuses one of another space', () => {
    const upsert = (where: object) => ({ where, create: { key: 'k', value: '1' }, update: { value: '1' } });

    expect(scopedArgs('Setting', 'upsert', upsert({ spaceId_key: { spaceId: 4, key: 'k' } }), store)).toEqual({
      where: { spaceId_key: { spaceId: 4, key: 'k' } },
      create: { key: 'k', value: '1', spaceId: 4 },
      update: { value: '1' },
    });
    expect(scopedArgs('UserPreference', 'upsert', upsert({ userId_spaceId_key: { userId: 2, spaceId: 4, key: 'k' } }), store)).toMatchObject({
      where: { userId_spaceId_key: { userId: 2, spaceId: 4, key: 'k' } },
    });
    expect(() => scopedArgs('Setting', 'upsert', upsert({ spaceId_key: { spaceId: 9, key: 'k' } }), store)).toThrow(
      'El upsert de Setting nombra el espacio 9 desde el espacio 4',
    );
    // Anything more than the key gets the space as one more condition.
    expect(scopedArgs('Setting', 'upsert', upsert({ spaceId_key: { spaceId: 4, key: 'k' }, value: '0' }), store)).toMatchObject({
      where: { spaceId_key: { spaceId: 4, key: 'k' }, value: '0', AND: [{ spaceId: 4 }] },
    });
  });

  it('refuses a new row of another space, and takes one that names its own', () => {
    expect(() => scopedArgs('Company', 'create', { data: { name: 'Acme', spaceId: 2 } }, store)).toThrow('nombra el espacio 2 desde el espacio 4');
    expect(() => scopedArgs('Company', 'createMany', { data: [{ name: 'A' }, { name: 'B', spaceId: 2 }] }, store)).toThrow('nombra el espacio 2');
    expect(scopedArgs('Company', 'create', { data: { name: 'Acme', spaceId: 4 } }, store)).toEqual({ data: { name: 'Acme', spaceId: 4 } });
  });

  it('leaves the global models as they came, with or without a context, when they follow no relation into a tenant one', () => {
    const args = { where: { id: 1 } };
    for (const model of ['User', 'Space', 'InstanceSetting']) {
      expect(scopedArgs(model, 'findUnique', args, store)).toBe(args);
      expect(scopedArgs(model, 'update', args, undefined)).toBe(args);
    }
  });

  it('fails closed: without a context, without a space, with a model or an operation it does not know', () => {
    expect(() => scopedArgs('Company', 'findMany', {}, undefined)).toThrow('Company.findMany sin el contexto de un espacio');
    expect(() => scopedArgs('Company', 'findMany', {}, testStore(null))).toThrow('Company.findMany sin un espacio');
    expect(() => scopedArgs('Company', 'findMany', {}, testStore(null, { userId: 3 }))).toThrow('sin un espacio');
    expect(() => scopedArgs('Membership', 'findMany', {}, store)).toThrow('El modelo Membership no es de un espacio ni global');
    expect(() => scopedArgs('Company', 'findRaw', {}, store)).toThrow('La operación Company.findRaw no se conoce');
    expect(() => scopedArgs('Company', 'findMany', 'todo', store)).toThrow('argumentos que no son un objeto');
  });

  // Prisma drops a filter whose value is undefined: the query would run in every space (docs/multi-tenant.md 3.1).
  it.each(NOT_IDS)('fails closed with a space that is not an id: %s', (_case, value, shown) => {
    for (const operation of ['findMany', 'count', 'updateMany', 'deleteMany', 'create', 'upsert']) {
      expect(() => scopedArgs('Company', operation, { where: {}, data: {}, create: {} }, badStore('spaceId', value))).toThrow(
        `Company.${operation}: el spaceId del contexto no es un id ni null (${shown})`,
      );
    }
  });

  // Prisma finds the row of a cursor without the where: one of another space would say it exists, and where it sorts.
  it('puts the space in the cursor of a read, and refuses one of another space', () => {
    expect(scopedArgs('Ticket', 'findMany', { cursor: { id: 3 }, orderBy: { id: 'asc' }, take: 2 }, store)).toEqual({
      cursor: { id: 3, spaceId: 4 },
      orderBy: { id: 'asc' },
      take: 2,
      where: { spaceId: 4 },
    });
    expect(scopedArgs('Ticket', 'count', { cursor: { id: 3, spaceId: 4 }, where: { status: 'PENDING' } }, store)).toEqual({
      cursor: { id: 3, spaceId: 4 },
      where: { status: 'PENDING', AND: [{ spaceId: 4 }] },
    });
    expect(scopedArgs('TicketNote', 'aggregate', { cursor: { id: 8 }, _count: true }, store)).toEqual({ cursor: { id: 8, spaceId: 4 }, _count: true, where: { spaceId: 4 } });
    expect(() => scopedArgs('Ticket', 'findFirst', { cursor: { id: 3, spaceId: 9 } }, store)).toThrow('El cursor de Ticket.findFirst nombra el espacio 9 desde el espacio 4');
    expect(() => scopedArgs('Ticket', 'findMany', { cursor: 3 }, store)).toThrow('recibió un cursor que no es un objeto');
  });

  it('refuses a cursor inside a relation, which the space cannot reach, with or without a space', () => {
    const message = 'Ticket.findUnique pagina TicketNote con un cursor dentro de una relación';

    expect(() => scopedArgs('Ticket', 'findUnique', { where: { id: 1 }, include: { notes: { cursor: { id: 5 }, take: 2 } } }, store)).toThrow(message);
    expect(() => scopedArgs('Ticket', 'findUnique', { where: { id: 1 }, select: { id: true, notes: { cursor: { id: 5 } } } }, store)).toThrow(message);
    expect(() => scopedArgs('Ticket', 'findUnique', { where: { id: 1 }, include: { notes: { cursor: { id: 5 } } } }, testStore(null, { allSpaces: true }))).toThrow(message);
    expect(() => scopedArgs('Company', 'update', { where: { id: 1 }, data: { name: 'Acme' }, include: { tickets: { cursor: { id: 3 } } } }, store)).toThrow(
      'Company.update pagina Ticket con un cursor dentro de una relación',
    );
  });

  it('lets allSpaces read every space and write none', () => {
    const everywhere = testStore(null, { allSpaces: true });
    const args = { where: { active: true } };

    expect(scopedArgs('Attachment', 'findMany', args, everywhere)).toBe(args);
    expect(scopedArgs('Attachment', 'count', args, everywhere)).toBe(args);
    for (const operation of ['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']) {
      expect(() => scopedArgs('Attachment', operation, args, everywhere)).toThrow('allSpaces es solo de lectura');
    }
  });
});

// The filter goes on the model a query names, never on the rows a relation reaches from a global
// model: User.created or Space.tickets would bring, count or change the rows of every space.
describe('scopedArgs, the relations of the global models', () => {
  const store = testStore(1);

  it.each<[string, string, string, object, string]>([
    ['include', 'User', 'findUnique', { where: { id: 1 }, include: { created: true, notes: true } }, 'User.findUnique sigue la relación User.created hacia Ticket'],
    ['select', 'User', 'findMany', { select: { name: true, preferences: { where: { key: 'k' } } } }, 'User.preferences hacia UserPreference'],
    ['include of a space', 'Space', 'findUnique', { where: { id: 2 }, include: { settings: true } }, 'Space.settings hacia Setting'],
    ['_count of a relation', 'User', 'findMany', { select: { _count: { select: { notes: true } } } }, 'User.notes hacia TicketNote'],
    ['_count of every relation', 'Space', 'findFirst', { include: { _count: true } }, 'Space.assignees hacia Assignee'],
    ['a filter of a relation', 'User', 'count', { where: { OR: [{ active: false }, { created: { some: { description: { contains: 'Dos' } } } }] } }, 'User.created hacia Ticket'],
    ['a filter under NOT', 'Space', 'findMany', { where: { NOT: { tickets: { none: {} } } } }, 'Space.tickets hacia Ticket'],
    ['a filter of a unique where', 'User', 'findUnique', { where: { id: 1, history: { some: { spaceId: 2 } } } }, 'User.history hacia TicketHistory'],
    ['an order by a count', 'User', 'findMany', { orderBy: [{ name: 'asc' }, { history: { _count: 'desc' } }] }, 'User.history hacia TicketHistory'],
    ['a nested create', 'User', 'update', { where: { id: 1 }, data: { preferences: { create: { spaceId: 2, key: 'k', value: '1' } } } }, 'User.preferences hacia UserPreference'],
    ['a nested deleteMany', 'User', 'update', { where: { id: 1 }, data: { name: 'Ana', preferences: { deleteMany: { spaceId: 2 } } } }, 'User.preferences hacia UserPreference'],
    ['a new space with its rows', 'Space', 'create', { data: { slug: 'otro', name: 'Otro', companies: { create: [{ name: 'Acme', sortKey: 'acme' }] } } }, 'Space.companies hacia Company'],
  ])('refuses a global model that follows a relation into a tenant one: %s', (_case, model, operation, args, message) => {
    expect(() => scopedArgs(model, operation, args, store)).toThrow(message);
    // A global model needs no context, and running without one is no way around it.
    expect(() => scopedArgs(model, operation, args, undefined)).toThrow(message);
  });

  it('refuses the way back into the tenant models from a global model reached from a tenant one', () => {
    const refused = (model: string, operation: string, args: object) => () => scopedArgs(model, operation, args, store);

    expect(refused('Ticket', 'findUnique', { where: { id: 1001 }, include: { createdBy: { include: { created: true } } } })).toThrow(
      'Ticket.findUnique sigue la relación User.created hacia Ticket',
    );
    // The answer would say whether such a row exists in another space.
    expect(refused('Ticket', 'count', { where: { createdBy: { created: { some: { spaceId: 2, description: { contains: 'Dos' } } } } } })).toThrow('User.created hacia Ticket');
    expect(refused('Ticket', 'findMany', { include: { notes: { include: { author: { select: { _count: true } } } } } })).toThrow('User.created hacia Ticket');
    expect(refused('TicketNote', 'findMany', { where: { author: { is: { preferences: { some: {} } } } } })).toThrow('User.preferences hacia UserPreference');
    expect(refused('Company', 'findMany', { include: { space: { include: { tickets: true } } } })).toThrow('Space.tickets hacia Ticket');
    expect(refused('Ticket', 'update', { where: { id: 1 }, data: { createdBy: { update: { notes: { deleteMany: {} } } } } })).toThrow('User.notes hacia TicketNote');
    // Under allSpaces too: one rule for every query.
    expect(() => scopedArgs('Ticket', 'findMany', { include: { createdBy: { include: { notes: true } } } }, testStore(null, { allSpaces: true }))).toThrow(
      'User.notes hacia TicketNote',
    );
  });

  it('lets through what the API asks of them: their own fields, the global row of a tenant one, the relations between tenant models', () => {
    const allowed: [string, string, object][] = [
      ['User', 'findUnique', { where: { id: 1 }, select: { id: true, name: true, tokenVersion: true } }],
      ['User', 'update', { where: { id: 1 }, data: { tokenVersion: { increment: 1 } } }],
      // The count of its rows, not of its relations.
      ['User', 'aggregate', { _count: true, where: { active: true } }],
      ['Space', 'findFirst', { where: { logoHash: 'abc' }, select: { id: true } }],
      ['Ticket', 'findMany', { include: listInclude }],
      ['Ticket', 'findUnique', { where: { id: 1 }, include: detailInclude }],
      ['Company', 'findMany', { include: WITH_CASES, orderBy: { tickets: { _count: 'desc' } } }],
      ['Ticket', 'findMany', { where: { createdBy: { name: { contains: 'Ana' } } }, orderBy: { createdBy: { name: 'asc' } } }],
      ['Ticket', 'findFirst', { include: { space: { select: { slug: true } } } }],
    ];

    for (const [model, operation, args] of allowed) expect({ model, operation, error: errorOf(() => scopedArgs(model, operation, args, store)) }).toEqual({ model, operation, error: null });
  });
});

/** What `work` throws, or null. */
function errorOf(work: () => unknown): unknown {
  try {
    work();
    return null;
  } catch (error) {
    return error;
  }
}

describe('ScopedPrisma', () => {
  it('sends each query of a tenant model restricted to the space of the context, and a global one as it came', async () => {
    const { client, reached } = scopedClient();

    await inSpace(3, async () => {
      await client.company.findMany({ where: { active: true } });
      await client.company.create({ data: { name: 'Acme', sortKey: 'acme' } });
      await client.user.findMany({ where: { active: true } });
    });

    expect(reached).toEqual([
      { model: 'Company', operation: 'findMany', args: { where: { active: true, AND: [{ spaceId: 3 }] } } },
      { model: 'Company', operation: 'create', args: { data: { name: 'Acme', sortKey: 'acme', spaceId: 3 } } },
      { model: 'User', operation: 'findMany', args: { where: { active: true } } },
    ]);
  });

  it('never sends a call to the transaction of the context: it is where tenantTransaction opens it', async () => {
    const { client, reached } = scopedClient();
    const { tx } = fakeTransaction();

    await spaceContext.run({ ...testStore(3), tx: tx as unknown as ScopedTx }, async () => await client.company.findMany());

    expect(reached).toEqual([{ model: 'Company', operation: 'findMany', args: { where: { spaceId: 3 } } }]);
    expect(tx.company.findMany).not.toHaveBeenCalled();
  });

  it('throws without a context, before the query runs', async () => {
    const { client, reached } = scopedClient();

    await expect(client.company.findMany()).rejects.toThrow('Company.findMany sin el contexto de un espacio');
    expect(reached).toEqual([]);
  });

  // Its hook is the one that checks a call TenantPrisma sends to the transaction of tenantTransaction.
  it('refuses a global model that follows a relation into a tenant one, before the query runs', async () => {
    const { client, reached } = scopedClient();

    await expect(inSpace(1, () => client.user.update({ where: { id: 1 }, data: { preferences: { deleteMany: { spaceId: 2 } } } }))).rejects.toThrow(
      'User.preferences hacia UserPreference',
    );
    expect(reached).toEqual([]);
  });
});

describe('TenantPrisma, outside a transaction', () => {
  it('runs a query of a tenant model after set_config of its context, in one batch, with the filter', async () => {
    const { client, reached, statements, batches } = tenantClient();

    await inSpace(4, () => client.ticket.findMany({ where: { status: 'PENDING' } }), { userId: 9 });

    expect(batches).toEqual([2]);
    expect(statements).toEqual([
      {
        text: "SELECT set_config('app.space_id', ?, true), set_config('app.user_id', ?, true), set_config('app.all_spaces', ?, true), set_config('app.console', ?, true)",
        // As text, every one: a number of JS would go as a bigint (S4).
        values: ['4', '9', '', ''],
      },
    ]);
    expect(reached).toEqual([{ model: 'Ticket', operation: 'findMany', args: { where: { status: 'PENDING', AND: [{ spaceId: 4 }] } } }]);
  });

  it('names allSpaces and the console to the database, and refuses a write under allSpaces before it runs', async () => {
    const { client, reached, statements } = tenantClient();

    await allSpaces(() => client.attachment.findMany());
    await expect(allSpaces(() => client.attachment.deleteMany())).rejects.toThrow('allSpaces es solo de lectura');

    expect(statements.map((statement) => statement.values)).toEqual([['', '', 'on', '']]);
    expect(reached).toEqual([{ model: 'Attachment', operation: 'findMany', args: {} }]);
  });

  it('throws before anything runs without a context, and without a space', async () => {
    const { client, reached, $transaction } = tenantClient();

    await expect(client.company.findMany()).rejects.toThrow('Company.findMany sin el contexto de un espacio');
    await expect(forUser(2, () => client.company.count())).rejects.toThrow('Company.count sin un espacio');
    await expect(asConsole(() => client.setting.upsert({ where: { spaceId_key: { spaceId: 1, key: 'k' } }, create: { key: 'k', value: 'v' }, update: {} }))).rejects.toThrow(
      'Setting.upsert sin un espacio',
    );
    expect(reached).toEqual([]);
    expect($transaction).not.toHaveBeenCalled();
  });

  // set_config would name the space 'undefined', and a query of a model would run without its filter.
  it.each(NOT_IDS)('throws before anything runs with a space or a user that is not an id: %s', async (_case, value, shown) => {
    const { client, reached, $transaction } = tenantClient();

    await expect(spaceContext.run(badStore('spaceId', value), async () => await client.ticket.findMany())).rejects.toThrow(
      `Ticket.findMany: el spaceId del contexto no es un id ni null (${shown})`,
    );
    await expect(spaceContext.run(badStore('spaceId', value), async () => await client.$queryRaw`SELECT 1`)).rejects.toThrow(
      `set_config: el spaceId del contexto no es un id ni null (${shown})`,
    );
    await expect(spaceContext.run(badStore('userId', value), async () => await client.company.count())).rejects.toThrow(
      `set_config: el userId del contexto no es un id ni null (${shown})`,
    );
    expect(reached).toEqual([]);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('refuses raw SQL under allSpaces, which could write, before it runs', async () => {
    const { client, reached, statements, $transaction } = tenantClient();

    await expect(allSpaces(() => client.$executeRaw`UPDATE "Ticket" SET "customerReply" = ${'x'} WHERE "spaceId" = ${2}`)).rejects.toThrow(
      '$executeRaw corre SQL escrito a mano, que podría escribir, y allSpaces es solo de lectura',
    );
    await expect(allSpaces(() => client.$queryRaw`SELECT 1`)).rejects.toThrow('$queryRaw corre SQL escrito a mano');
    expect(reached).toEqual([]);
    expect(statements).toEqual([]);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('runs a global model as it came, without a batch, with or without a context', async () => {
    const { client, reached, $transaction } = tenantClient();

    await client.user.findUnique({ where: { id: 2 } });
    await inSpace(1, () => client.instanceSetting.findMany());

    expect(reached).toEqual([
      { model: 'User', operation: 'findUnique', args: { where: { id: 2 } } },
      { model: 'InstanceSetting', operation: 'findMany', args: {} },
    ]);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('refuses a global model that follows a relation into a tenant one, with or without a context, before it runs', async () => {
    const { client, reached, $transaction } = tenantClient();

    await expect(client.user.findMany({ select: { _count: { select: { created: true, preferences: true } }, created: { where: { spaceId: 2 } } } })).rejects.toThrow(
      'User.findMany sigue la relación User.created hacia Ticket',
    );
    await expect(inSpace(1, () => client.space.findUnique({ where: { id: 2 }, include: { tickets: true, settings: true, aiProviders: true } }))).rejects.toThrow(
      'Space.tickets hacia Ticket',
    );
    await expect(inSpace(1, () => client.ticket.findUnique({ where: { id: 1001 }, include: { createdBy: { include: { created: true } } } }))).rejects.toThrow(
      'User.created hacia Ticket',
    );
    expect(reached).toEqual([]);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('runs raw SQL after set_config, and not without a context', async () => {
    const { client, reached, statements } = tenantClient();

    await inSpace(6, () => client.$queryRaw`SELECT ${1}::int`);
    await expect(client.$executeRaw`SELECT 1`).rejects.toThrow('$executeRaw sin el contexto de un espacio');

    expect(statements.map((statement) => statement.values[0])).toEqual(['6']);
    expect(reached).toHaveLength(1);
    expect(reached[0]).toMatchObject({ operation: '$queryRaw' });
    expect((reached[0].args as Prisma.Sql).values).toEqual([1]);
  });

  it('has no $transaction, in either form', async () => {
    const { client } = tenantClient();
    const unsafe = client as unknown as PrismaClient;

    await inSpace(1, () => {
      expect(() => unsafe.$transaction([])).toThrow(NO_TRANSACTION_MESSAGE);
      expect(() => unsafe.$transaction(() => Promise.resolve())).toThrow(NO_TRANSACTION_MESSAGE);
    });
  });

  // Sent to a transaction, `findUnique(…).notes()` would answer `{ notes: […] }` instead of the list (S1).
  it('refuses a fluent call, before it runs', async () => {
    const { client, reached } = tenantClient();
    const fluent = client as unknown as PrismaClient;

    await expect(inSpace(1, () => fluent.ticket.findUnique({ where: { id: 1 } }).notes())).rejects.toThrow('TenantPrisma no admite llamadas encadenadas');
    expect(reached).toEqual([]);
  });
});

describe('TenantPrisma, inside tenantTransaction', () => {
  it('opens the transaction on ScopedPrisma, names its context once, and waits for a connection as long as a query', async () => {
    const { client, tx, opened, $transaction } = tenantClient();

    const answer = await inSpace(5, () => client.tenantTransaction(() => Promise.resolve('hecho')), { userId: 3 });

    expect(answer).toBe('hecho');
    expect(opened).toEqual([{ maxWait: transactionMaxWait(), timeout: DEFAULT_TRANSACTION_TIMEOUT }]);
    expect(DEFAULT_TRANSACTION_TIMEOUT).toBe(5_000);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = tx.$executeRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(sqlText(strings)).toBe(
      "SELECT set_config('app.space_id', ?, true), set_config('app.user_id', ?, true), set_config('app.all_spaces', ?, true), " +
        "set_config('app.console', ?, true), set_config('statement_timeout', ?, true)",
    );
    // Its statements are cut at its timeout: Prisma's alone would wait for a running one to end.
    expect(values).toEqual(['5', '3', '', '', '5000ms']);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('takes the timeout, the wait and the isolation level of each use, and cuts its statements at the 30 s of the role at most', async () => {
    /** How a transaction opened with `options` was opened, and the statement_timeout it gave its statements. */
    const openedWith = async (options: object) => {
      const { client, opened, tx } = tenantClient();
      await inSpace(1, () => client.tenantTransaction(() => Promise.resolve(), options));
      return { opened, statementTimeout: tx.$executeRaw.mock.calls[0].at(-1) };
    };

    expect(await openedWith({ timeout: 120_000, maxWait: 50, isolationLevel: 'Serializable' })).toEqual({
      opened: [{ maxWait: 50, timeout: 120_000, isolationLevel: 'Serializable' }],
      statementTimeout: '30000ms',
    });
    // Grouped reads: 30 s for each, as each had on its own, and each statement still cut at 30 s.
    expect(await openedWith(readTransaction(2))).toEqual({ opened: [{ maxWait: transactionMaxWait(), timeout: 60_000 }], statementTimeout: '30000ms' });
    expect(await openedWith({ timeout: 800 })).toEqual({ opened: [{ maxWait: transactionMaxWait(), timeout: 800 }], statementTimeout: '800ms' });
  });

  it('knows the statement_timeout of the role of the API, and gives grouped reads that time for each of them', () => {
    expect(APP_ROLE_TIMEOUTS.statementTimeout).toBe(`${ROLE_STATEMENT_TIMEOUT / 1000}s`);
    expect(readTransaction(1)).toEqual({ timeout: ROLE_STATEMENT_TIMEOUT });
    // They run one after the other on the one connection of the transaction.
    expect(readTransaction(3)).toEqual({ timeout: 3 * ROLE_STATEMENT_TIMEOUT });
  });

  it('sends every call of the injected client to the transaction: tenant and global models, $queryRaw and $executeRaw', async () => {
    const { client, tx, reached, $transaction } = tenantClient();

    await inSpace(5, () =>
      client.tenantTransaction(async (given) => {
        expect(given).toBe(tx);
        expect(spaceContext.getStore()).toMatchObject({ spaceId: 5, tx });
        await client.company.findMany({ where: { active: true } });
        await client.user.update({ where: { id: 1 }, data: { name: 'Ana' } });
        await client.space.findFirst({ where: { id: 5 } });
        await client.$queryRaw`SELECT ${2}::int`;
        await client.$executeRaw`SELECT ${3}::int`;
      }),
    );

    // As they came: the hook of the transaction's own client (ScopedPrisma) filters them.
    expect(tx.company.findMany.mock.calls).toEqual([[{ where: { active: true } }]]);
    expect(tx.user.update.mock.calls).toEqual([[{ where: { id: 1 }, data: { name: 'Ana' } }]]);
    expect(tx.space.findFirst.mock.calls).toEqual([[{ where: { id: 5 } }]]);
    expect((tx.$queryRaw.mock.calls[0][0] as Prisma.Sql).values).toEqual([2]);
    // The set_config of the start, then the one of the work.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect((tx.$executeRaw.mock.calls[1][0] as Prisma.Sql).values).toEqual([3]);
    // Nothing went to the pool apart from the transaction.
    expect(reached).toEqual([]);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('fails the work left running after the transaction ended, instead of running it on another connection', async () => {
    const { client, reached, $transaction } = tenantClient();
    let late: Promise<unknown> | undefined;

    await inSpace(1, () =>
      client.tenantTransaction(() => {
        late = new Promise((resolve) => setTimeout(resolve, 10)).then(() => client.company.findMany());
        return Promise.resolve();
      }),
    );

    await expect(late).rejects.toThrow('Transaction already closed');
    expect(reached).toEqual([]);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('refuses to nest, and the helpers that would change the space or the connection', async () => {
    const { client, scoped } = tenantClient();

    await inSpace(1, () =>
      client.tenantTransaction(async () => {
        await expect(client.tenantTransaction(() => Promise.resolve())).rejects.toThrow('tenantTransaction no se puede anidar');
        await expect(withSpace(2, () => undefined)).rejects.toThrow('withSpace no se puede usar dentro de tenantTransaction');
        await expect(allSpaces(() => undefined)).rejects.toThrow('allSpaces no se puede usar dentro de tenantTransaction');
        await expect(forUser(1, () => undefined)).rejects.toThrow('forUser no se puede usar dentro de tenantTransaction');
        await expect(asConsole(() => undefined)).rejects.toThrow('asConsole no se puede usar dentro de tenantTransaction');
      }),
    );
    // One transaction, never one inside it.
    expect(scoped.$transaction).toHaveBeenCalledTimes(1);
  });

  it('needs a context', async () => {
    const { client, scoped } = tenantClient();

    await expect(client.tenantTransaction(() => Promise.resolve())).rejects.toThrow('tenantTransaction necesita el contexto de un espacio');
    expect(scoped.$transaction).not.toHaveBeenCalled();
  });

  // Its fn could write with raw SQL on tx, which goes straight to the connection, past every hook.
  it('does not open under allSpaces, which only reads', async () => {
    const { client, scoped } = tenantClient();

    await expect(allSpaces(() => client.tenantTransaction(() => Promise.resolve()))).rejects.toThrow('tenantTransaction no se puede usar con allSpaces');
    expect(scoped.$transaction).not.toHaveBeenCalled();
  });

  it.each(NOT_IDS)('does not open with a space or a user that is not an id: %s', async (_case, value, shown) => {
    const { client, scoped } = tenantClient();

    await expect(spaceContext.run(badStore('spaceId', value), () => client.tenantTransaction(() => Promise.resolve()))).rejects.toThrow(
      `tenantTransaction: el spaceId del contexto no es un id ni null (${shown})`,
    );
    await expect(spaceContext.run(badStore('userId', value), () => client.tenantTransaction(() => Promise.resolve()))).rejects.toThrow(
      `tenantTransaction: el userId del contexto no es un id ni null (${shown})`,
    );
    expect(scoped.$transaction).not.toHaveBeenCalled();
  });

  it('keeps the context of the request apart from the one of the transaction', async () => {
    const { client } = tenantClient();
    const store: SpaceStore = testStore(2);

    await spaceContext.run(store, () => client.tenantTransaction(() => Promise.resolve()));

    expect(store.tx).toBeUndefined();
  });
});

describe('the helpers of the context', () => {
  it('give each its own store, and never the space of the default one', async () => {
    await expect(withSpace(3, () => spaceContext.getStore())).resolves.toEqual(testStore(3));
    await expect(allSpaces(() => spaceContext.getStore())).resolves.toEqual(testStore(null, { allSpaces: true }));
    await expect(forUser(7, () => spaceContext.getStore())).resolves.toEqual(testStore(null, { userId: 7 }));
    await expect(asConsole(() => spaceContext.getStore())).resolves.toEqual(testStore(null, { console: true }));
  });

  it('keep the address of the request they run in', async () => {
    await expect(spaceContext.run(testStore(null, { ip: '10.1.1.1' }), () => withSpace(1, () => spaceContext.getStore()?.ip))).resolves.toBe('10.1.1.1');
  });

  it('refuse an id that is not one', () => {
    for (const id of [0, -1, 1.5, Number.NaN, '1', undefined] as number[]) {
      expect(() => withSpace(id, () => undefined)).toThrow('withSpace recibió un id que no es válido');
      expect(() => forUser(id, () => undefined)).toThrow('forUser recibió un id que no es válido');
    }
  });

  // The way in of phase 2, which will take the space from a header: the types do not check that.
  it.each(NOT_IDS)('fillRequestStore refuses a space or a user that is not an id, before the store changes: %s', (_case, value, shown) => {
    const req = {} as RequestWithStore;
    const space = (field: 'spaceId' | 'userId'): RequestSpace => ({ spaceId: 1, userId: 2, superadmin: false, permissions: [], [field]: value as number });

    const store = spaceContext.run(testStore(null), () => {
      expect(() => fillRequestStore(req, space('spaceId'))).toThrow(`fillRequestStore: el spaceId del contexto no es un id ni null (${shown})`);
      expect(() => fillRequestStore(req, space('userId'))).toThrow(`fillRequestStore: el userId del contexto no es un id ni null (${shown})`);
      return spaceContext.getStore();
    });

    expect(store).toEqual(testStore(null));
    expect(req[STORE]).toBeUndefined();
  });

  it('fillRequestStore takes the four fields of the guard and nothing else', () => {
    const req = {} as RequestWithStore;
    const given = { spaceId: 2, userId: 3, superadmin: false, permissions: ['ver'], allSpaces: true, console: true } as RequestSpace;

    const store = spaceContext.run(testStore(null, { ip: '10.0.0.9' }), () => fillRequestStore(req, given));

    expect(store).toEqual(testStore(2, { userId: 3, permissions: ['ver'], ip: '10.0.0.9' }));
    expect(req[STORE]).toBe(store);
    // A null space and a null user are the ones of a store without them, as JwtGuard gives without a default space.
    expect(spaceContext.run(testStore(null), () => fillRequestStore(req, { spaceId: null, userId: null, superadmin: false, permissions: [] }))).toEqual(testStore(null));
  });

  // A query of Prisma reads the context when it is awaited: returned as it is, it still runs inside.
  it('await the work inside the context', async () => {
    const { client, reached } = tenantClient();

    await withSpace(8, () => client.company.findMany());

    expect(reached).toEqual([{ model: 'Company', operation: 'findMany', args: { where: { spaceId: 8 } } }]);
  });
});
