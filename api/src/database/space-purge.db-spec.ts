import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { hashSync } from 'bcryptjs';
import { AdminSpacesService } from '../admin/admin-spaces.service';
import { CASES_PER_BATCH, SpacePurge } from '../admin/space-purge.service';
import { AuditService } from '../audit/audit.service';
import { sessionUser } from '../common/auth';
import { inSpace, superadminSession } from '../common/testing';
import { EventsService } from '../events/events.service';
import { SeedService } from '../seed.service';
import { bootProblems } from '../spaces/boot-checks';
import { purgedFolders } from '../spaces/purged-folders';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { NEW_ROWS, SCHEMA, SPACE_TABLES, baseRows, createTestDatabase, describeDatabase, prismaCli, setSpace } from './testing';
import type { TestDatabase } from './testing';

// What a deleted space leaves behind (docs/multi-tenant.md, phase 3) on a real PostgreSQL, as the role the
// API connects as: nothing of its own, and everything of the others, whatever the purge is cut at. And the
// start of the API once the default space is another one. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

/** What goes with a space: its tables, and its alerts, which the database itself deletes (docs/multi-tenant.md 10.9). */
const PURGED_TABLES = [...SPACE_TABLES, 'Alert'] as const;

describeDatabase(__filename, 'the deletion of a space', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables, a superuser: prepares the data, and reads past any filter. */
  let owner: PrismaClient;
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let audit: AuditService;
  let uploads: string;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  const saved = { ...process.env };
  /** Somebody who is in space 1 and in each one the tests delete. */
  let eva: number;
  /** The same, as who asks for the deletions. */
  let superadmin: ReturnType<typeof superadminSession>;

  /** An API that has just started, as far as the spaces go. `stop` is what its process ending does. */
  const api = (prismaOf: TenantPrisma = prisma, events = new EventsService()) => {
    const closed: number[] = [];
    events.spaceClosed$.subscribe((id) => closed.push(id));
    const purge = new SpacePurge(prismaOf, events, audit);
    const spaces = new AdminSpacesService(prisma, new SpaceProvisioner(prisma), events, audit, purge);
    const resume = async (): Promise<void> => {
      purge.onApplicationBootstrap();
      await purge.settled();
    };
    return { purge, spaces, closed, resume, stop: () => purge.beforeApplicationShutdown() };
  };

  const asRoot = <T>(work: () => Promise<T>): Promise<T> =>
    inSpace(null, work, { userId: eva, superadmin: true, actor: { id: eva, username: 'eva', asSuperadmin: true }, ip: '198.51.100.7' });

  let made = 1;
  /** A space with something in every table, a module inside of another one inside of another one, its two system roles, and files. */
  const filledSpace = async (): Promise<{ id: number; slug: string; name: string }> => {
    const slug = `espacio-lleno-${++made}`;
    const { id } = await owner.space.create({ data: { id: 100 + made, slug, name: `Espacio lleno ${made}`, lastTicketNumber: 0 } });
    const rows = await baseRows(owner, id);
    for (const table of SPACE_TABLES) await owner.$transaction([setSpace(owner, String(id)), NEW_ROWS[table](owner, rows)]);
    await owner.alert.create({ data: { spaceId: id, kind: 'space.entered', details: {} } });
    await new SpaceProvisioner(prisma).provision(id, { modules: true });
    let parentId = (await owner.systemModule.findFirstOrThrow({ where: { spaceId: id } })).id;
    for (const name of ['nivel dos', 'nivel tres']) parentId = (await owner.systemModule.create({ data: { spaceId: id, parentId, name, nameKey: name } })).id;
    await owner.ticket.update({ where: { id: rows.ticket }, data: { moduleId: parentId } });
    const { id: roleId } = await owner.spaceRole.findFirstOrThrow({ where: { spaceId: id, systemKey: 'ADMIN' } });
    await owner.membership.create({ data: { spaceId: id, userId: eva, roleId } });
    await mkdir(join(uploads, String(id)));
    for (const { storedName } of await owner.attachment.findMany({ where: { spaceId: id } })) await writeFile(join(uploads, String(id), storedName), 'el archivo');
    return { id, slug, name: `Espacio lleno ${made}` };
  };

  /** Deletes the space as the console does, and waits for what goes after the answer. */
  const remove = async ({ id, name }: { id: number; name: string }, on = api()): Promise<void> => {
    expect(await asRoot(() => on.spaces.remove(id, name, superadmin))).toMatchObject({ id, deleting: true });
    await on.purge.settled();
  };

  /** How many rows of the space each table has, without the ones that have none. */
  const left = async (spaceId: number): Promise<Record<string, number>> => {
    const counts: [string, number][] = [];
    for (const table of PURGED_TABLES) {
      const [{ rows }] = await owner.$queryRaw<{ rows: number }[]>`
        SELECT (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I WHERE "spaceId" = %s', ${table}::text, ${spaceId}::int), false, true, '')))[1]::text::int AS rows`;
      if (rows > 0) counts.push([table, rows]);
    }
    return Object.fromEntries(counts);
  };

  /** Everything the database has of a space but its audit: every column of every row, and the transaction that wrote it (`xmin`). */
  const everythingOf = async (spaceId: number): Promise<Record<string, string>> => {
    const all: Record<string, string> = {};
    for (const table of PURGED_TABLES) {
      const [{ rows }] = await owner.$queryRaw<{ rows: string }[]>`
        SELECT query_to_xml(format('SELECT xmin, t.* FROM %I t WHERE "spaceId" = %s ORDER BY t::text', ${table}::text, ${spaceId}::int), true, false, '')::text AS rows`;
      all[table] = rows;
    }
    const [{ space }] = await owner.$queryRaw<{ space: string }[]>`SELECT s::text || ' ' || s.xmin::text AS space FROM "Space" s WHERE "id" = ${spaceId}::int`;
    const [{ users }] = await owner.$queryRaw<{ users: string }[]>`
      SELECT string_agg(u::text || ' ' || u.xmin::text, E'\n' ORDER BY u."id") AS users FROM "User" u JOIN "Membership" m ON m."userId" = u."id" WHERE m."spaceId" = ${spaceId}::int`;
    return { ...all, space, users };
  };

  const filesOf = async (folder: string): Promise<string[]> => readdir(join(uploads, folder)).catch(() => []);
  const auditOf = (spaceId: number) => owner.auditLog.findMany({ where: { spaceId }, orderBy: { id: 'asc' } });
  const gone = async ({ id }: { id: number }): Promise<void> => {
    expect(await left(id)).toEqual({});
    expect(await owner.space.findUnique({ where: { id } })).toBeNull();
    expect(await readdir(uploads)).not.toContain(String(id));
  };

  beforeAll(async () => {
    db = await createTestDatabase('spacepurge');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    root = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    audit = new AuditService(prisma);
    uploads = await mkdtemp(join(tmpdir(), 'soporte-purga-'));
    process.env.UPLOAD_DIR = uploads;
    eva = (await owner.user.create({ data: { username: 'eva', name: 'Eva', passwordHash: hashSync('clave-de-eva', 4), isSuperadmin: true } })).id;
    superadmin = superadminSession({ id: eva, username: 'eva' });
    // Space 1, the default one, with something in every table and its files.
    const rows = await baseRows(owner, 1);
    for (const table of SPACE_TABLES.filter((name) => name !== 'SlaPolicy')) await owner.$transaction([setSpace(owner, '1'), NEW_ROWS[table](owner, rows)]);
    const { id: roleId } = await owner.spaceRole.findFirstOrThrow({ where: { spaceId: 1, systemKey: 'ADMIN' } });
    await owner.membership.create({ data: { spaceId: 1, userId: eva, roleId } });
    await mkdir(join(uploads, '1'));
    await writeFile(join(uploads, '1', 'de-este.txt'), 'x');
  }, SLOW_MS);

  afterAll(async () => {
    process.env = { ...saved };
    await Promise.all([owner, root].map((client) => client?.$disconnect()));
    await db?.drop();
    if (uploads) await rm(uploads, { recursive: true, force: true });
  }, SLOW_MS);

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  // Fails for a table that a migration adds: it goes in SPACE_TABLES with its row in NEW_ROWS (database/testing.ts),
  // and in the STEPS of the purge, or the next test finds its rows left.
  it('is tried with every table of a space that the database has', async () => {
    const tables = await owner.$queryRaw<{ name: string }[]>`
      SELECT c.relname::text AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'spaceId' AND NOT a.attisdropped
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname <> 'AuditLog'`;
    expect(tables.map(({ name }) => name).sort()).toEqual([...PURGED_TABLES].sort());
  });

  it('takes everything of the space, its system roles and its files too, and nothing of another one', async () => {
    const space = await filledSpace();
    expect(Object.keys(await left(space.id)).sort()).toEqual([...PURGED_TABLES].sort());
    const other = await filledSpace();
    const before = { first: await everythingOf(1), other: await everythingOf(other.id) };
    const on = api();

    await remove(space, on);

    await gone(space);
    expect({ first: await everythingOf(1), other: await everythingOf(other.id) }).toEqual(before);
    expect([await filesOf('1'), (await filesOf(String(other.id))).length]).toEqual([['de-este.txt'], 1]);
    // Once as it is deleted, and once more when nothing of it is left to keep in memory.
    expect(on.closed).toEqual([space.id, space.id]);
    expect(error).not.toHaveBeenCalled();
    // Who was in it is still in the other ones.
    expect(await owner.membership.count({ where: { userId: eva } })).toBe(2);
  });

  it('keeps the audit of the space, and says by itself when it ended', async () => {
    const space = await filledSpace();
    const { id, slug, name } = space;
    await remove(space);

    const details = { slug, name };
    expect((await auditOf(id)).map(({ action, details: kept }) => [action, kept])).toEqual([['space.deleted', { ...details, members: 2, cases: 2 }]]);
    const global = await owner.auditLog.findMany({ where: { spaceId: null, targetType: 'space', targetId: String(id) }, orderBy: { id: 'asc' } });
    expect(global.map(({ action, actorUsername, actorUserId, asSuperadmin, ip }) => ({ action, actorUsername, actorUserId, asSuperadmin, ip }))).toEqual([
      { action: 'space.deleted', actorUsername: 'eva', actorUserId: eva, asSuperadmin: true, ip: '198.51.100.7' },
      // Nothing of the request that asked for it.
      { action: 'space.purged', actorUsername: 'system', actorUserId: null, asSuperadmin: false, ip: null },
    ]);
    expect(global[1].details).toEqual(details);
  });

  it('keeps the slug until the end, and gives it back then', async () => {
    const space = await filledSpace();
    const { spaces, purge } = api();
    const again = () => asRoot(() => spaces.create({ slug: space.slug, name: 'Otro equipo' }, superadmin));
    await owner.space.update({ where: { id: space.id }, data: { deletedAt: new Date() } });

    await expect(again()).rejects.toMatchObject({ status: 409 });
    purge.start(space.id);
    await purge.settled();

    const { id } = await again();
    expect(id).not.toBe(space.id);
    await owner.space.update({ where: { id }, data: { deletedAt: new Date() } });
    await api().resume();
  });

  // Each batch is a transaction of its own, so the other spaces never wait long for one.
  it(
    'takes thousands of cases in batches',
    async () => {
      const CASES = 5_000;
      const space = await filledSpace();
      const { id } = space;
      const companyId = (await owner.company.findFirstOrThrow({ where: { spaceId: id } })).id;
      await owner.$executeRaw`
      INSERT INTO "Ticket" ("spaceId", "number", "date", "companyId", "description", "searchText", "updatedAt")
      SELECT ${id}::int, 1000 + n, now(), ${companyId}::int, 'Caso ' || n, 'caso ' || n, now() FROM generate_series(1, ${CASES}::int) n`;
      await owner.$executeRaw`
      INSERT INTO "TicketNote" ("spaceId", "ticketId", "text", "searchText") SELECT "spaceId", "id", 'Nota', 'nota' FROM "Ticket" CROSS JOIN generate_series(1, 2) WHERE "spaceId" = ${id}::int`;
      await owner.$executeRaw`
      INSERT INTO "TicketHistory" ("spaceId", "ticketId", "field") SELECT "spaceId", "id", 'status' FROM "Ticket" CROSS JOIN generate_series(1, 3) WHERE "spaceId" = ${id}::int`;
      const before = await everythingOf(1);
      const transactions = jest.spyOn(prisma, 'tenantTransaction');

      await remove(space);

      await gone(space);
      expect(await everythingOf(1)).toEqual(before);
      expect(transactions.mock.calls.length).toBeGreaterThan(CASES / CASES_PER_BATCH);
    },
    SLOW_MS,
  );

  /** A TenantPrisma whose process dies as it asks for the transaction number `last + 1`. */
  const dyingAfter = (last: number): { client: TenantPrisma; asked: () => number } => {
    let asked = 0;
    const client = new Proxy(prisma, {
      get(target, property) {
        if (property !== 'tenantTransaction') return Reflect.get(target, property) as unknown;
        return (...args: Parameters<TenantPrisma['tenantTransaction']>) =>
          ++asked > last ? Promise.reject(new Error('el proceso terminó')) : target.tenantTransaction(...args);
      },
    });
    return { client, asked: () => asked };
  };

  it(
    'goes on at the next start from wherever it was cut, and the start never refuses what is left',
    async () => {
      const before = await everythingOf(1);
      let cuts = 0;
      for (let last = 0; ; last++) {
        const space = await filledSpace();
        await owner.space.update({ where: { id: space.id }, data: { deletedAt: new Date() } });
        const { client, asked } = dyingAfter(last);
        const cut = api(client);
        await cut.resume();
        await cut.stop();
        const finished = asked() <= last;
        if (!finished) {
          cuts++;
          expect(error).toHaveBeenCalledWith(expect.stringContaining(`No se pudo terminar de eliminar el espacio ${space.id}.`), expect.any(String));
          expect(await owner.space.findUnique({ where: { id: space.id } })).not.toBeNull();
        }
        expect(await bootProblems(prisma)).toEqual([]);

        await api().resume();

        await gone(space);
        if (finished) break;
      }
      // One for each table at least.
      expect(cuts).toBeGreaterThan(SPACE_TABLES.length);
      expect(await everythingOf(1)).toEqual(before);
      // Each one said once that it ended, however many starts it took.
      const purged = Array.from({ length: cuts + 1 }, (_, index) => String(100 + made - index));
      expect(await owner.auditLog.count({ where: { action: 'space.purged', targetId: { in: purged } } })).toBe(purged.length);
    },
    SLOW_MS,
  );

  it('is started, and not refused, between the space and its folder: that folder is of nobody, and the next start takes it', async () => {
    const space = await filledSpace();
    const events = new EventsService();
    // Told once when the space is marked, and again once its rows are gone: there the process ends.
    let told = 0;
    jest.spyOn(events, 'spaceClosed').mockImplementation(() => {
      if (++told === 2) throw new Error('el proceso terminó');
    });
    const cut = api(prisma, events);
    await remove(space, cut);
    await cut.stop();

    expect(await owner.space.findUnique({ where: { id: space.id } })).toBeNull();
    expect((await filesOf(String(space.id))).length).toBe(1);
    expect(await purgedFolders(prisma)).toContain(space.id);
    expect(await bootProblems(prisma)).toEqual([]);

    await api().resume();

    await gone(space);
    expect(await purgedFolders(prisma)).toEqual([]);
    // Without its note, the folder of a space that is not there is still one to refuse.
    await mkdir(join(uploads, String(space.id)));
    await writeFile(join(uploads, String(space.id), 'de-nadie.txt'), 'x');
    expect(await bootProblems(prisma)).toEqual([expect.stringContaining(`no están en la base de datos: ${space.id}.`)]);
    await rm(join(uploads, String(space.id)), { recursive: true });
  });

  it('never takes the folder of a space that is there, whatever its note says', async () => {
    const space = await filledSpace();
    await owner.instanceSetting.create({ data: { key: `purgedSpaceFolder:${space.id}`, value: space.slug } });
    const before = await everythingOf(space.id);

    await api().resume();

    expect((await filesOf(String(space.id))).length).toBe(1);
    expect(await everythingOf(space.id)).toEqual(before);
    expect(await purgedFolders(prisma)).toEqual([]);
    // Nor anything of a space that is not marked, if it is asked for.
    const { purge } = api();
    purge.start(space.id);
    await purge.settled();
    expect(await everythingOf(space.id)).toEqual(before);
    await remove(space);
  });

  // An import, or a case being registered: the request was already in when the space was deleted.
  describe('takes as well what a request that was already in stores meanwhile', () => {
    type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];
    interface Late {
      /** What it has written when the space is deleted. */
      before: (tx: Tx, spaceId: number) => Promise<unknown>;
      /** The table whose rows the purge waits to delete then. */
      waitsAt: string;
      /** What it writes while the purge waits, before its commit. */
      then?: (tx: Tx, spaceId: number) => Promise<unknown>;
    }
    const companyOf = async (tx: Tx, spaceId: number, name: string): Promise<number> => {
      const sortKey = name.toLowerCase();
      return (await tx.company.upsert({ where: { spaceId_sortKey: { spaceId, sortKey } }, create: { spaceId, name, sortKey }, update: {} })).id;
    };
    const caseOf = async (tx: Tx, spaceId: number, companyId: number): Promise<unknown> =>
      tx.ticket.create({ data: { spaceId, number: 5_000 + companyId, companyId, date: new Date(), description: 'Llegó tarde', searchText: 'llego tarde' } });

    const LATE: Record<string, Late> = {
      // Every table is empty by then, and the purge waits at the space itself.
      'a company, that nothing names': { before: (tx, spaceId) => companyOf(tx, spaceId, 'Tarde'), waitsAt: 'Space' },
      // The purge passed the cases and did not see it.
      'a case, of a company that there was': {
        before: async (tx, spaceId) => caseOf(tx, spaceId, (await tx.company.findFirstOrThrow({ where: { spaceId } })).id),
        waitsAt: 'Company',
      },
      // Each one waits for what the other one holds, and the database stops the purge.
      'a case, of a company that the purge was deleting': {
        before: async (tx, spaceId) => caseOf(tx, spaceId, (await tx.company.findFirstOrThrow({ where: { spaceId }, orderBy: { id: 'desc' } })).id),
        waitsAt: 'Company',
        then: async (tx, spaceId) => caseOf(tx, spaceId, (await tx.company.findFirstOrThrow({ where: { spaceId }, orderBy: { id: 'asc' } })).id),
      },
    };

    it.each(Object.entries(LATE))('%s', async (_what, { before, waitsAt, then }) => {
      const space = await filledSpace();
      const { id } = space;
      // Two companies, deleted in this order.
      for (const name of ['Una', 'Otra']) await companyOf(owner, id, name);
      let deleted!: () => void;
      let written!: () => void;
      const isWritten = new Promise<void>((resolve) => (written = resolve));
      const isDeleted = new Promise<void>((resolve) => (deleted = resolve));
      /** Whether the purge waits for the request. */
      const waits = async (): Promise<boolean> => {
        const [{ waiting }] = await owner.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE "wait_event_type" = 'Lock' AND "query" LIKE ${`DELETE FROM%"${waitsAt}"%`} AND "datname" = current_database()`;
        return waiting > 0;
      };
      const late = owner.$transaction(
        async (tx) => {
          await before(tx, id);
          written();
          await isDeleted;
          for (let i = 0; i < 1_000 && !(await waits()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
          expect(await waits()).toBe(true);
          await then?.(tx, id);
        },
        { timeout: 60_000 },
      );
      await isWritten;

      const purged = remove(space);
      deleted();
      await Promise.all([late, purged]);

      await gone(space);
      // In one go, without a failure to tell.
      expect(error).not.toHaveBeenCalled();
    });
  });

  // Prisma reads the memberships of a session first, and their roles in another statement.
  it('lets who was in the space go on working in the others, also in the middle of it', async () => {
    const space = await filledSpace();
    await owner.space.update({ where: { id: space.id }, data: { deletedAt: new Date() } });
    const waiting = async (): Promise<number> =>
      (await owner.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].waiting;
    let reading!: ReturnType<typeof sessionUser>;

    await owner.$transaction(
      async (tx) => {
        // The request stops between the two, and meanwhile the purge deletes what it has read.
        await tx.$executeRaw`LOCK TABLE "SpaceRole" IN ACCESS EXCLUSIVE MODE`;
        reading = sessionUser(prisma, superadmin, 'espacio-1');
        reading.catch(() => undefined);
        for (let i = 0; i < 1_000 && (await waiting()) === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        expect(await waiting()).toBe(1);
        await tx.membership.deleteMany({ where: { spaceId: space.id } });
        await tx.spaceRole.deleteMany({ where: { spaceId: space.id } });
      },
      { timeout: 60_000 },
    );

    expect(await reading).toMatchObject({ id: eva, space: { id: 1 }, role: 'ADMIN' });
    await api().resume();
    await gone(space);
  });

  it('takes the copies that v1 left at the root of the folder of the attachments, and only its own', async () => {
    const space = await filledSpace();
    const [own] = await owner.attachment.findMany({ where: { spaceId: space.id } });
    const [ofOther] = await owner.attachment.findMany({ where: { spaceId: 1 } });
    for (const { storedName } of [own, ofOther]) await writeFile(join(uploads, storedName), 'de la v1');

    await remove(space);

    await gone(space);
    const root = await readdir(uploads);
    expect([root.includes(own.storedName), root.includes(ofOther.storedName)]).toEqual([false, true]);
    await rm(join(uploads, ofOther.storedName));
  });

  // Last: from here on the installation is another one.
  it(
    'lets the first space go once another one is the default, and the next start works in that one',
    async () => {
      Object.assign(process.env, {
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'clave-del-administrador',
        MCP_USERNAME: 'asistente',
        MCP_PASSWORD: 'clave-del-asistente-1',
      });
      delete process.env.MCP_NAME;
      const events = new EventsService();
      const ended: number[] = [];
      events.sessionsEnded$.subscribe((id) => ended.push(id));
      /** What a start of the API does, in order. */
      const restart = async (): Promise<void> => {
        expect(await bootProblems(prisma)).toEqual([]);
        await new SeedService(prisma, events, new SpaceProvisioner(prisma), audit).onApplicationBootstrap();
        await api().resume();
      };
      await owner.space.updateMany({ where: { id: { not: 1 } }, data: { deletedAt: new Date() } });
      await restart();
      const { id: assistant } = await owner.user.findUniqueOrThrow({ where: { username: 'asistente' } });
      const homes = async () =>
        (await owner.membership.findMany({ where: { userId: assistant, removedAt: null }, orderBy: { spaceId: 'asc' } })).map(({ spaceId, active }) => [spaceId, active]);
      expect(await homes()).toEqual([[1, true]]);

      const { spaces, purge } = api();
      const second = await asRoot(() => spaces.create({ slug: 'equipo-dos', name: 'Equipo Dos' }, superadmin));
      await asRoot(() => spaces.setDefault(second.id, superadmin));
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

      // The assistant stays where its team is, with a notice.
      const before = [await everythingOf(1), await everythingOf(second.id)];
      await restart();
      expect(await homes()).toEqual([[1, true]]);
      expect(log).toHaveBeenCalledWith(
        'El asistente de MCP_USERNAME ("asistente") sigue en el espacio «Espacio 1», que no es el predeterminado: el arranque no lo mueve.',
      );
      expect([await everythingOf(1), await everythingOf(second.id)]).toEqual(before);
      // Deactivated there, it is there too, and stays so.
      await owner.membership.updateMany({ where: { userId: assistant }, data: { active: false } });
      await restart();
      expect(await homes()).toEqual([[1, false]]);

      const first = await owner.space.findUniqueOrThrow({ where: { id: 1 } });
      await asRoot(() => spaces.remove(1, first.name, superadmin));
      await purge.settled();
      await gone(first);
      warn.mockClear();
      for (let i = 0; i < 2; i++) await restart();

      expect((await owner.space.findMany()).map(({ id }) => id)).toEqual([second.id]);
      // Its first space is gone: now it is in the default one, as an agent.
      expect(await homes()).toEqual([[second.id, true]]);
      const member = { userId_spaceId: { userId: assistant, spaceId: second.id } };
      expect((await owner.membership.findUniqueOrThrow({ where: member, include: { role: true } })).role.systemKey).toBe('AGENT');
      // The superadmin is in no space now, and the start puts nobody in one; nor does it make the user of ADMIN_USERNAME.
      expect(await owner.membership.count({ where: { userId: eva } })).toBe(0);
      expect(await owner.user.findUnique({ where: { username: 'admin' } })).toBeNull();
      expect(await owner.systemModule.count()).toBe(0);
      expect([warn.mock.calls, error.mock.calls, ended]).toEqual([[], [], []]);
    },
    SLOW_MS,
  );
});
