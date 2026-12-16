import { Prisma, PrismaClient } from '@prisma/client';
import { forUser, withSpace } from '../spaces/space-context';
import { createScopedPrisma, createTenantPrisma, readTransaction } from '../spaces/tenant-prisma';
import type { TenantPrisma, TenantTransactionOptions } from '../spaces/tenant-prisma';
import { TICKET_NUMBERING_LOCK, allocateTicketNumbers } from '../spaces/ticket-numbers';
import { IMPORT_READS } from '../transfer/sheet-import';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The clients of the spaces (docs/multi-tenant.md 3.2 and 3.3, spike S1) on a real PostgreSQL: inside
// tenantTransaction the injected TenantPrisma runs on the connection and in the transaction of its
// `tx`, sees what it has not committed, and is rolled back with it; work left running after the
// commit fails instead of running elsewhere; every call is redirected once (depth 1), so nothing
// waits for a second connection; a statement is cut at the time of its transaction; outside a
// transaction each query names its space to the database in a batch of its own; and the lock of the
// numbering does not make a registration wait for an import.
// The default of spaceId and set_config by themselves are in guc-defaults.db-spec.ts, and the policies,
// in rls.db-spec.ts. The clients are the ones of the API, through its role of the database. Run with
// `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

/** How long a registration made while an import holds its numbers may take: it must not wait for it. */
const NO_WAIT_MS = 5_000;

/** The root client of a pool, TenantPrisma over it, and the statements the pool ran, in order, each with its parameters in `params`. */
interface Clients {
  root: PrismaClient;
  prisma: TenantPrisma;
  statements: string[];
  params: string[];
}

/** The clients of the API over `url`, with the pool `pool` (connection_limit, pool_timeout). */
function clientsOf(url: string, pool: Record<string, string>): Clients {
  const withPool = new URL(url);
  for (const [key, value] of Object.entries(pool)) withPool.searchParams.set(key, value);
  const statements: string[] = [];
  const params: string[] = [];
  const logged = new PrismaClient({ datasourceUrl: withPool.href, log: [{ emit: 'event', level: 'query' }] });
  logged.$on('query', (event) => {
    statements.push(event.query);
    params.push(event.params);
  });
  const root = logged as unknown as PrismaClient;
  return { root, prisma: createTenantPrisma(root, createScopedPrisma(root)), statements, params };
}

/** Where a statement runs: its backend and its transaction. */
interface Place {
  pid: number;
  txid: string;
}

const placeOf = (db: Pick<TenantPrisma, '$queryRaw'>): Promise<Place> =>
  db.$queryRaw<Place[]>`SELECT pg_backend_pid() AS pid, txid_current()::text AS txid`.then(([place]) => place);

/** A new case of the company `companyId`, without its number nor its space. */
const newCase = (companyId: number, label: string) => ({
  date: new Date('2026-12-01T00:00:00Z'),
  companyId,
  description: `Caso ${label}`,
  searchText: `caso ${label}`,
});

/** What `work` rejected with, or undefined. */
const rejectionOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );

/** `work`, or a failure that names `what` when it takes longer than `ms`. */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

describeDatabase(__filename, 'TenantPrisma and tenantTransaction (docs/multi-tenant.md 3.2, spike S1)', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the rows, and looks at what was written past any policy. */
  let owner: PrismaClient;
  let main: Clients;
  let one: Clients;
  /** A space besides space 1, which the migration creates. */
  let space: number;

  beforeAll(async () => {
    db = await createTestDatabase('tenant');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    owner = new PrismaClient({ datasourceUrl: db.url });
    const apiUrl = await db.apiUrl();
    main = clientsOf(apiUrl, { connection_limit: '5', pool_timeout: '10' });
    // One connection, a short wait: a call that left the transaction would wait for a second one and fail (P2024).
    one = clientsOf(apiUrl, { connection_limit: '1', pool_timeout: '2' });

    space = (await owner.space.create({ data: { slug: 'espacio-contexto', name: 'Espacio Contexto' } })).id;
    await owner.company.create({ data: { spaceId: space, name: 'Empresa Del Espacio', sortKey: 'empresa del espacio' } });
    await owner.company.create({ data: { spaceId: 1, name: 'Empresa Del Uno', sortKey: 'empresa del uno' } });
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([owner, main?.root, one?.root].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  describe('inside tenantTransaction', () => {
    it('runs the injected client on the backend and in the transaction of tx', async () => {
      const [inTx, injected, root] = await withSpace(space, () =>
        main.prisma.tenantTransaction(async (tx) => [await placeOf(tx), await placeOf(main.prisma), await placeOf(main.root)]),
      );

      expect(injected).toEqual(inTx);
      // The root client is not redirected: it runs elsewhere (why only a few files may use it).
      expect(root.pid).not.toBe(inTx.pid);
    });

    it('sees what tx wrote and did not commit, and tx sees what it wrote; nobody else does', async () => {
      await withSpace(space, () =>
        main.prisma.tenantTransaction(async (tx) => {
          const byTx = await tx.company.create({ data: { name: 'Empresa Pendiente', sortKey: 'empresa pendiente' } });
          const byInjected = await main.prisma.company.create({ data: { name: 'Empresa Inyectada', sortKey: 'empresa inyectada' } });

          expect(await main.prisma.company.findUnique({ where: { id: byTx.id } })).toMatchObject({ spaceId: space });
          expect(await tx.company.findUnique({ where: { id: byInjected.id } })).toMatchObject({ spaceId: space });
          expect(await owner.company.count({ where: { id: { in: [byTx.id, byInjected.id] } } })).toBe(0);
        }),
      );
    });

    it('rolls back what the injected client wrote: a model of the space, a global one and raw SQL', async () => {
      const failure = withSpace(space, () =>
        main.prisma.tenantTransaction(async () => {
          await main.prisma.company.create({ data: { name: 'Empresa Deshecha', sortKey: 'empresa deshecha' } });
          // Not `create`, which answers the row: a user of no space is not seen from one.
          await main.prisma.user.createMany({ data: [{ username: 'usuario-deshecho', name: 'Usuario Deshecho' }] });
          await main.prisma.$executeRaw`INSERT INTO "Setting" ("key", "value", "updatedAt") VALUES ('deshecho', 'x', now())`;
          throw new Error('Se deshace todo');
        }),
      );

      await expect(failure).rejects.toThrow('Se deshace todo');
      expect(await owner.company.count({ where: { sortKey: 'empresa deshecha' } })).toBe(0);
      expect(await owner.user.count({ where: { username: 'usuario-deshecho' } })).toBe(0);
      expect(await owner.setting.count({ where: { key: 'deshecho' } })).toBe(0);
    });

    // The raw SQL takes its space from the default of spaceId, which reads the setting of the transaction.
    it('names its space to the database once, for every statement of the transaction', async () => {
      await withSpace(space, () =>
        main.prisma.tenantTransaction(async () => {
          await main.prisma.$executeRaw`INSERT INTO "Setting" ("key", "value", "updatedAt") VALUES ('espacio-de-la-transaccion', 'x', now())`;
        }),
      );

      expect(await owner.setting.findMany({ where: { key: 'espacio-de-la-transaccion' }, select: { spaceId: true } })).toEqual([{ spaceId: space }]);
    });

    it('fails the work left running after the commit with P2028, and runs it nowhere else', async () => {
      let late: Promise<unknown> | undefined;

      await withSpace(space, () =>
        main.prisma.tenantTransaction(() => {
          late = new Promise((resolve) => setTimeout(resolve, 100)).then(() =>
            main.prisma.company.create({ data: { name: 'Empresa Tardía', sortKey: 'empresa tardia' } }),
          );
          return Promise.resolve();
        }),
      );

      const error = await rejectionOf(late ?? Promise.resolve());
      expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect((error as Prisma.PrismaClientKnownRequestError).code).toBe('P2028');
      // What PrismaExceptionFilter tells from load, to log it as a bug (LATE_WORK).
      expect((error as Error).message).toContain('A query cannot be executed on a committed transaction');
      expect(await owner.company.count({ where: { sortKey: 'empresa tardia' } })).toBe(0);
    });

    // The hook of the transaction's own client (ScopedPrisma's) checks what TenantPrisma sends it.
    it('refuses a relation from a global model into a tenant one, sent to tx or by the injected client', async () => {
      const refused = await withSpace(space, () =>
        main.prisma.tenantTransaction(async (tx) => [
          await rejectionOf(main.prisma.user.findMany({ include: { created: true } })),
          await rejectionOf(tx.space.findUnique({ where: { id: 1 }, include: { companies: true } })),
        ]),
      );

      expect(refused.map((error) => (error as Error).message)).toEqual([
        expect.stringContaining('User.findMany sigue la relación User.created hacia Ticket'),
        expect.stringContaining('Space.findUnique sigue la relación Space.companies hacia Company'),
      ]);
    });

    // Prisma's timeout alone would wait for a running statement to end; statement_timeout cuts it.
    it('gives its statements the time of the transaction, up to the 30 s of the role, the import its own', async () => {
      const statementTimeout = (options?: TenantTransactionOptions) =>
        withSpace(space, () =>
          main.prisma.tenantTransaction(async (tx) => {
            const [setting] = await tx.$queryRaw<{ value: string }[]>`SELECT current_setting('statement_timeout') AS value`;
            return setting.value;
          }, options),
        );

      expect(await statementTimeout()).toBe('5s');
      expect(await statementTimeout(readTransaction(3))).toBe('30s');
      expect(await statementTimeout(IMPORT_READS)).toBe('30s');
      expect(await statementTimeout({ timeout: 1_500 })).toBe('1500ms');
      // Local to the transaction: the connection goes back to the pool with the setting of its role.
      const [after] = await main.root.$queryRaw<{ value: string }[]>`SELECT current_setting('statement_timeout') AS value`;
      expect(after.value).toBe('30s');
    });
  });

  describe('on a pool of one connection', () => {
    // Redirected once (depth 1): a call sent back to TenantPrisma would run again without end, and one
    // that left the transaction would wait for the only connection, the transaction's.
    it('runs every call of the injected client inside the transaction, once', async () => {
      one.statements.length = 0;

      const companies = await withSpace(space, () =>
        one.prisma.tenantTransaction(async () => {
          const found = await one.prisma.company.findMany({ select: { spaceId: true } });
          await one.prisma.user.findMany({ take: 1 });
          await one.prisma.space.findUnique({ where: { id: space } });
          await one.prisma.$queryRaw`SELECT 1`;
          await one.prisma.$executeRaw`SELECT set_config('test.marca', 'x', true)`;
          return found;
        }),
      );

      expect(companies.length).toBeGreaterThan(0);
      expect(new Set(companies.map((company) => company.spaceId))).toEqual(new Set([space]));
      expect(one.statements.filter((statement) => statement.includes('"Company"'))).toHaveLength(1);
    });

    it('names the space of a query outside a transaction for that query only', async () => {
      one.statements.length = 0;

      const [inBatch] = await withSpace(space, () => one.prisma.$queryRaw<{ space: string }[]>`SELECT current_setting('app.space_id', true) AS space`);
      const [after] = await one.root.$queryRaw<{ space: string | null }[]>`SELECT current_setting('app.space_id', true) AS space`;

      expect(inBatch.space).toBe(String(space));
      // The same backend, after the commit of the batch: empty, not NULL (why the default reads it through NULLIF).
      expect(after.space).toBe('');
      const order = one.statements.map((statement) => (statement.includes('set_config') ? 'set_config' : statement.includes('current_setting') ? 'query' : statement));
      expect(order.slice(0, 4)).toEqual(['BEGIN', 'set_config', 'query', 'COMMIT']);
    });

    it('reads and writes the models of a space in its space, outside a transaction', async () => {
      const created = await withSpace(space, () => one.prisma.company.create({ data: { name: 'Empresa Del Lote', sortKey: 'empresa del lote' } }));
      const seen = await withSpace(space, () => one.prisma.company.findMany({ select: { spaceId: true } }));
      const fromSpaceOne = await withSpace(1, () => one.prisma.company.findUnique({ where: { id: created.id } }));

      expect(created.spaceId).toBe(space);
      expect(new Set(seen.map((company) => company.spaceId))).toEqual(new Set([space]));
      expect(fromSpaceOne).toBeNull();
    });

    // Prisma finds the row of a cursor with a query of its own, without the where: without the space
    // in the cursor, one on a row of another space would answer the rows after it, and so tell it exists.
    it('finds no cursor on a row of another space, as one on a row that does not exist', async () => {
      // A row of the space after the one of space 1 that beforeAll wrote.
      await owner.company.create({ data: { spaceId: space, name: 'Empresa Del Cursor', sortKey: 'empresa del cursor' } });
      const mine = await withSpace(space, () => one.prisma.company.findMany({ orderBy: { id: 'asc' }, select: { id: true } }));
      const others = await owner.company.findMany({ where: { spaceId: { not: space } }, orderBy: { id: 'asc' }, select: { id: true } });
      const page = (id: number) => withSpace(space, () => one.prisma.company.findMany({ cursor: { id }, orderBy: { id: 'asc' }, select: { id: true } }));
      const count = (id: number) => withSpace(space, () => one.prisma.company.count({ cursor: { id }, orderBy: { id: 'asc' } }));

      expect(mine.length).toBeGreaterThan(0);
      // A row of another space before some of the space's own: unscoped, its cursor would answer them.
      expect(others.some((other) => mine.some((own) => own.id > other.id))).toBe(true);
      expect(await page(mine[0].id)).toEqual(mine);
      expect(await count(mine[0].id)).toBe(mine.length);
      for (const other of others) {
        expect(await page(other.id)).toEqual([]);
        expect(await count(other.id)).toBe(0);
      }
      expect(await page(999_999)).toEqual([]);
    });

    // As SettingsService (outside a transaction) and SlaService (inside one) write: by the key of the
    // space. Prisma runs it in the database, one statement, so two first writes of a key never clash.
    it('runs an upsert by a key that holds its space as one INSERT … ON CONFLICT, in and out of a transaction', async () => {
      one.statements.length = 0;
      const upsert = (value: string) =>
        one.prisma.setting.upsert({
          where: { spaceId_key: { spaceId: space, key: 'clave-del-espacio' } },
          create: { spaceId: space, key: 'clave-del-espacio', value },
          update: { value },
        });

      await withSpace(space, () => upsert('1'));
      await withSpace(space, () => one.prisma.tenantTransaction(() => upsert('2')));

      const writes = one.statements.filter((statement) => statement.includes('"Setting"'));
      expect(writes).toHaveLength(2);
      for (const write of writes) expect(write).toMatch(/^INSERT INTO [\s\S]* ON CONFLICT /);
      expect(await owner.setting.findMany({ where: { key: 'clave-del-espacio' }, select: { spaceId: true, value: true } })).toEqual([{ spaceId: space, value: '2' }]);
    });

    // Without statement_timeout the statement would run its 5 s, holding the only connection, and only
    // then would Prisma roll back: the query after it would wait as long.
    it('cuts a statement that outlasts its transaction at its timeout, and gives the connection back', async () => {
      const started = Date.now();

      const error = await rejectionOf(
        withSpace(space, () => one.prisma.tenantTransaction((tx) => tx.$executeRaw`SELECT pg_sleep(5)`, { timeout: 1_000 })),
      );
      const failedAfter = Date.now() - started;
      const [next] = await within(NO_WAIT_MS, 'the query after the cut statement', withSpace(space, () => one.prisma.$queryRaw<{ one: number }[]>`SELECT 1 AS one`));

      // P2028 when Prisma's timer ends first, the cancel of PostgreSQL (P2010, 57014) otherwise: a 503 either way.
      expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      const { code, meta } = error as Prisma.PrismaClientKnownRequestError;
      expect(code === 'P2028' || (code === 'P2010' && meta?.code === '57014')).toBe(true);
      expect(failedAfter).toBeLessThan(3_000);
      expect(next).toEqual({ one: 1 });
    });

    // The policies read them: app.space_id, app.user_id, app.all_spaces and app.console.
    it('names the user to the database with forUser, and no space, before it reads them', async () => {
      one.statements.length = 0;
      one.params.length = 0;

      await forUser(5, () => one.prisma.user.findMany({ select: { id: true } }));

      expect(one.statements.map((statement) => /set_config|"User"|^\w+$/.exec(statement)?.[0])).toEqual(['BEGIN', 'set_config', '"User"', 'COMMIT']);
      expect(one.params[1]).toBe('["","5","",""]');
    });
  });

  // The import holds its transaction, with its numbers reserved, for as long as it inserts its cases
  // (120 s at most); each allocation takes the lock of the numbering shared (spaces/ticket-numbers.ts).
  describe('the numbers of the cases', () => {
    it('let a case be registered while an import holds the numbers it reserved', async () => {
      const companyId = (await owner.company.findFirstOrThrow({ where: { spaceId: 1 } })).id;
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let reserved!: () => void;
      const isReserved = new Promise<void>((resolve) => (reserved = resolve));

      const importing = withSpace(1, () =>
        main.prisma.tenantTransaction(
          async (tx) => {
            const slots = await allocateTicketNumbers(tx, 1, 3);
            reserved();
            await released;
            await tx.ticket.createMany({ data: slots.map((slot, index) => ({ ...slot, ...newCase(companyId, `importado ${index + 1}`) })) });
            return slots;
          },
          { timeout: 120_000 },
        ),
      );

      let registered: { id: number; number: number };
      try {
        await Promise.race([isReserved, importing.then(() => Promise.reject(new Error('The import ended before it held its numbers')))]);
        const [held] = await main.root.$queryRaw<{ held: number }[]>`
          SELECT count(*)::int AS held FROM pg_locks
          WHERE locktype = 'advisory' AND classid::text = ${String(TICKET_NUMBERING_LOCK)} AND objid::text = '1' AND mode = 'ShareLock' AND granted`;
        expect(held.held).toBe(1);

        registered = await within(
          NO_WAIT_MS,
          'Registering a case during an import',
          withSpace(1, () =>
            main.prisma.tenantTransaction(async (tx) => {
              const [slot] = await allocateTicketNumbers(tx, 1, 1);
              return tx.ticket.create({ data: { ...slot, ...newCase(companyId, 'registrado') }, select: { id: true, number: true } });
            }),
          ),
        );
      } finally {
        release();
        await importing.catch(() => undefined);
      }

      const imported = await importing;
      expect(imported).toHaveLength(3);
      // Space 1 numbers by id: the case registered meanwhile too.
      expect(registered.number).toBe(registered.id);
      expect(Math.max(...imported.map((slot) => slot.number))).toBeLessThan(registered.number);
    });
  });
});
