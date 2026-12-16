import { Prisma, PrismaClient } from '@prisma/client';
import { AlertReader, MAX_LOGINS_SHOWN, MAX_SHOWN } from '../alerts/alert-reader';
import { AlertService, LOOKS_MS } from '../alerts/alert.service';
import type { AlertsAnswer } from '../alerts/alert-reader';
import type { AlertWebhook } from '../alerts/alert-webhook';
import { ANONYMOUS_ACTOR } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { inSpace, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import { PreferencesService } from '../preferences/preferences.service';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { SCHEMA, createTestDatabase, describeDatabase, expectTriggerRefusal, failureOf, prismaCli, urlWithContext } from './testing';
import type { ConnectionContext, TestDatabase } from './testing';

// The alerts (docs/multi-tenant.md 10.9) on a real PostgreSQL, as the role the API connects as: what it may do
// with their table and their functions, who sees each one, and the ones the audit leaves as it is written.
// Which event is an alert: alerts/alert.service.spec.ts. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

const IMMUTABLE = (operation: string) => `Una alerta no se puede cambiar ni borrar (${operation} en "Alert").`;

describeDatabase(__filename, 'the alerts', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables, a superuser. */
  let owner: PrismaClient;
  let apiUrl: string;
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let audit: AuditService;
  let reader: AlertReader;
  const noticed: (number | null)[] = [];
  const sent: number[] = [];

  /** Clients of the role of the API without TenantPrisma, one for each context. */
  const clients = new Map<string, PrismaClient>();
  const api = (context: ConnectionContext = {}): PrismaClient => {
    const key = JSON.stringify(context);
    const made = clients.get(key) ?? new PrismaClient({ datasourceUrl: urlWithContext(apiUrl, context) });
    clients.set(key, made);
    return made;
  };

  beforeAll(async () => {
    db = await createTestDatabase('alerts');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    apiUrl = await db.apiUrl();
    root = new PrismaClient({ datasourceUrl: apiUrl });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    audit = new AuditService(prisma);
    reader = new AlertReader(prisma, new PreferencesService(prisma));
    const events = new EventsService();
    events.alerts$.subscribe(({ spaceId }) => noticed.push(spaceId));
    const webhook = { send: ({ id }: { id: number }) => void sent.push(id) } as unknown as AlertWebhook;
    new AlertService(prisma, audit, events, webhook).onModuleInit();

    for (const id of [2, 3]) await owner.space.create({ data: { id, slug: `espacio-${id}`, name: `Espacio ${id}`, lastTicketNumber: 0 } });
    for (const [id, username] of [
      [51, 'ana'],
      [52, 'beto'],
    ] as const) {
      await owner.user.create({ data: { id, username, name: username, isSuperadmin: true } });
    }
  }, SLOW_MS);

  afterAll(async () => {
    // The last alerts are still looked for, also the one of a transaction that was undone.
    await new Promise((resolve) => setTimeout(resolve, LOOKS_MS.reduce((sum, wait) => sum + wait, 500)));
    await Promise.all([owner, root, ...clients.values()].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  const add = (spaceId: number | null, more: Partial<Prisma.AlertUncheckedCreateInput> = {}) =>
    owner.alert.create({ data: { spaceId, kind: 'space.entered', details: {}, ...more } });
  const insertGlobal = (client: Pick<PrismaClient, '$queryRaw'>, kind: string, dedupeKey: string | null = null) =>
    client.$queryRaw<{ id: number | null }[]>`SELECT app_alert_insert(${kind}::text, NULL, NULL, '{"a": 1}'::jsonb, ${dedupeKey}::text) AS id`;
  const purge = (client: Pick<PrismaClient, '$queryRaw'>) => client.$queryRaw<{ purged: number }[]>`SELECT app_alert_purge() AS purged`;
  /** The SQLSTATE of PostgreSQL a raw statement failed with. */
  const sqlState = async (work: Promise<unknown>): Promise<unknown> => ((await failureOf(work)).meta as { code?: string } | undefined)?.code;
  /** Until `done` answers true: the alerts are told of once their transaction is over, apart from everything. */
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(done()).toBe(true);
  };

  describe('a row', () => {
    it('is not changed, deleted nor truncated by the role of the API, whatever the space', async () => {
      const { id } = await add(1);

      for (const statement of [
        Prisma.sql`UPDATE "Alert" SET "kind" = 'otro' WHERE "id" = ${id}`,
        Prisma.sql`DELETE FROM "Alert" WHERE "id" = ${id}`,
        Prisma.sql`TRUNCATE "Alert"`,
      ]) {
        expect(await sqlState(api({ spaceId: 1 }).$executeRaw(statement))).toBe('42501');
      }
      expect(await owner.alert.findUniqueOrThrow({ where: { id } })).toMatchObject({ kind: 'space.entered' });
    });

    it('nor by the owner of the table, who skips no trigger as a replica either', async () => {
      const { id } = await add(1);

      await expectTriggerRefusal(owner.alert.update({ where: { id }, data: { kind: 'otro' } }), IMMUTABLE('UPDATE'));
      await expectTriggerRefusal(owner.alert.deleteMany({ where: { id } }), IMMUTABLE('DELETE'));
      const asReplica = owner.$transaction([owner.$executeRaw`SET LOCAL session_replication_role = replica`, owner.$executeRaw`DELETE FROM "Alert"`]);
      expect(await sqlState(asReplica)).toBe('23514');
      expect(await failureOf(owner.$executeRaw`TRUNCATE "Alert"`)).toMatchObject({ meta: { code: '23514', message: `ERROR: ${IMMUTABLE('TRUNCATE')}` } });
    });
  });

  describe('a row of the whole installation', () => {
    it('is refused to the role of the API by itself, from anywhere', async () => {
      for (const context of [{}, { spaceId: 1 }, { console: true }, { allSpaces: true }] as const) {
        expect(await sqlState(api(context).$executeRaw`INSERT INTO "Alert" ("kind", "details") VALUES ('superadmin.granted', '{}')`)).toBe('42501');
      }
    });

    it('enters through app_alert_insert, once for each dedupeKey, and is in UTC', async () => {
      const before = await owner.alert.count();

      const [{ id }] = await insertGlobal(api(), 'superadmin.granted', 'una-vez');
      const [again] = await insertGlobal(api({ spaceId: 2 }), 'superadmin.granted', 'una-vez');

      expect(again.id).toBeNull();
      expect(await owner.alert.count()).toBe(before + 1);
      const row = await owner.alert.findUniqueOrThrow({ where: { id: id! } });
      expect(row).toMatchObject({ spaceId: null, kind: 'superadmin.granted', actorUserId: null, details: { a: 1 }, dedupeKey: 'una-vez' });
      expect(Math.abs(row.createdAt.getTime() - Date.now())).toBeLessThan(60_000);
    });

    // SECURITY DEFINER: it runs with the rights of the owner, on the table of the installation and no other.
    it('goes to the real table, although who calls it puts another Alert before it', async () => {
      const before = await owner.alert.count();

      const inTheirs = await api().$transaction(async (tx) => {
        await tx.$executeRaw`CREATE TEMPORARY TABLE "Alert" (LIKE public."Alert" INCLUDING ALL) ON COMMIT DROP`;
        await insertGlobal(tx, 'superadmin.granted');
        return tx.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count FROM pg_temp."Alert"`;
      });

      expect(inTheirs).toEqual([{ count: 0 }]);
      expect(await owner.alert.count()).toBe(before + 1);
    });
  });

  describe('the policies', () => {
    it('show a space its own, every one to a read of all of them, and none without a context', async () => {
      await add(1);
      await add(2);
      const everything = await owner.alert.count();

      expect(new Set((await api({ spaceId: 1 }).alert.findMany()).map(({ spaceId }) => spaceId))).toEqual(new Set([1]));
      expect(await api({ spaceId: 1 }).alert.count()).toBe(await owner.alert.count({ where: { spaceId: 1 } }));
      expect(await api({ allSpaces: true }).alert.count()).toBe(everything);
      for (const context of [{}, { console: true }, { userId: 51 }] as const) expect(await api(context).alert.count()).toBe(0);
    });

    it('let a space add its own and no other', async () => {
      const data = { kind: 'space.entered', details: {} };

      await api({ spaceId: 1 }).alert.createMany({ data: [{ ...data, spaceId: 1 }] });
      for (const context of [{ spaceId: 1 }, {}, { allSpaces: true }, { console: true }] as const) {
        expect(JSON.stringify(await failureOf(api(context).alert.createMany({ data: [{ ...data, spaceId: 2 }] })))).toContain('42501');
      }
    });
  });

  describe('app_alert_purge', () => {
    it('takes the ones of a deleted space, the one of the context, and of no other', async () => {
      await add(3);
      await add(3);
      await add(2);
      await owner.space.update({ where: { id: 3 }, data: { deletedAt: new Date() } });
      const others = await owner.alert.count({ where: { OR: [{ spaceId: null }, { spaceId: { not: 3 } }] } });

      expect(await purge(api())).toEqual([{ purged: 0 }]);
      expect(await purge(api({ allSpaces: true }))).toEqual([{ purged: 0 }]);
      expect(await purge(api({ spaceId: 3 }))).toEqual([{ purged: 2 }]);

      expect(await owner.alert.count()).toBe(others);
    });

    it('takes none of a space in use', async () => {
      await add(2);
      const before = await owner.alert.count();

      expect(await failureOf(purge(api({ spaceId: 2 })))).toMatchObject({ meta: { code: '23514' } });

      expect(await owner.alert.count()).toBe(before);
    });
  });

  describe('AlertService, through the role of the API', () => {
    const ana = { id: 51, username: 'ana', asSuperadmin: true };

    it('leaves the alert of a change in its transaction: there with it, and gone with it', async () => {
      const last = (await owner.alert.findFirst({ orderBy: { id: 'desc' } }))!.id;
      const suspend = (after: () => Promise<unknown>) =>
        inSpace(
          2,
          () =>
            prisma.tenantTransaction(async (tx) => {
              await audit.record(tx, { action: 'space.suspended', target: { type: 'space', id: 2 }, details: { slug: 'espacio-2', name: 'Espacio 2' } });
              return after();
            }),
          { console: true, actor: ana },
        );

      await expect(suspend(() => Promise.reject(new Error('el cambio no se guardó')))).rejects.toThrow('el cambio no se guardó');
      expect(await owner.alert.count({ where: { id: { gt: last } } })).toBe(0);

      noticed.length = 0;
      await suspend(() => Promise.resolve());
      const rows = await owner.alert.findMany({ where: { id: { gt: last } }, orderBy: { id: 'asc' } });
      expect(rows.map(({ spaceId, kind, actorUserId, details }) => ({ spaceId, kind, actorUserId, details }))).toEqual([
        { spaceId: null, kind: 'space.suspended', actorUserId: 51, details: { slug: 'espacio-2', name: 'Espacio 2' } },
        { spaceId: 2, kind: 'space.suspended', actorUserId: 51, details: { slug: 'espacio-2', name: 'Espacio 2' } },
      ]);
      // Told once they are stored: the one undone before is not.
      await until(() => noticed.length === 2);
      expect([...noticed].sort()).toEqual([2, null]);
      expect(sent).toEqual([rows[0].id]);
    });

    it('leaves one of the failed logins of a user for the installation and one in each of their spaces', async () => {
      noticed.length = 0;
      const last = (await owner.alert.findFirst({ orderBy: { id: 'desc' } }))!.id;

      for (let i = 0; i < 14; i++) {
        await inSpace(
          null,
          () =>
            audit.recordDetached(
              { action: 'auth.login_failed', actor: ANONYMOUS_ACTOR, target: { type: 'user', id: 52 }, details: { username: 'beto', reason: 'wrong_password' } },
              () => Promise.resolve([1, 2]),
            ),
          { ip: `203.0.113.${i}` },
        );
      }
      await audit.onApplicationShutdown();

      const rows = await owner.alert.findMany({ where: { id: { gt: last } }, orderBy: { id: 'asc' } });
      expect(rows.map(({ spaceId, kind, details }) => ({ spaceId, kind, details }))).toEqual(
        [null, 1, 2].map((spaceId) => ({ spaceId, kind: 'login.user_failures', details: { failures: 10, minutes: 15, username: 'beto' } })),
      );
      await until(() => noticed.length === 3);
    });
  });

  describe('AlertReader', () => {
    const ana = testUser({ id: 51, username: 'ana', superadmin: true });
    const beto = testUser({ id: 52, username: 'beto', superadmin: true });
    const here = <T>(work: () => Promise<T>, spaceId: number | null = 4): Promise<T> => inSpace(spaceId, work, { userId: 51, superadmin: true });
    let first: number;
    let last: number;

    beforeAll(async () => {
      await owner.space.create({ data: { id: 4, slug: 'espacio-4', name: 'Espacio 4', lastTicketNumber: 0 } });
      await add(4, { createdAt: new Date(Date.now() - 40 * 86_400_000), kind: 'login.user_failures', details: { failures: 10, minutes: 15, username: 'viejo' } });
      first = (await add(4, { actorUserId: 51, actorUsername: 'ana' })).id;
      await add(4, { kind: 'login.user_failures', details: { failures: 10, minutes: 15, username: 'carla' } });
      last = (await add(4, { actorUserId: 52, actorUsername: 'beto' })).id;
    });

    it('answers the ones of the space of the last days, the newest first, and what somebody did is no news to them', async () => {
      const answer = await here(() => reader.ofSpace(ana));

      expect(answer.items.map(({ text, unread }) => [text, unread])).toEqual([
        ['«beto» entró como superadmin al espacio «Espacio 4», del que no es miembro.', true],
        ['10 ingresos fallidos en 15 minutos con el usuario «carla».', true],
        ['«ana» entró como superadmin al espacio «Espacio 4», del que no es miembro.', false],
      ]);
      expect(answer.unread).toBe(2);
      expect((await here(() => reader.ofSpace(beto))).unread).toBe(2);
      expect(answer.items[0].space).toEqual({ id: 4, slug: 'espacio-4', name: 'Espacio 4' });
    });

    it('keeps what each one has read, in each space, up to the alert they saw and never back', async () => {
      const middle = first + 1;
      expect((await here(() => reader.markInSpace(ana, middle))).unread).toBe(1);
      expect((await here(() => reader.markInSpace(ana, first))).unread).toBe(1);
      expect((await here(() => reader.ofSpace(beto))).unread).toBe(2);

      // As if it were read up to one that does not exist yet: only the ones there are.
      expect((await here(() => reader.markInSpace(ana, 2_000_000_000))).unread).toBe(0);
      const { id } = await add(4, { actorUserId: 52, actorUsername: 'beto' });
      const after = await here(() => reader.ofSpace(ana));
      expect(after).toMatchObject({ unread: 1, items: [{ id, unread: true }, { id: last, unread: false }, { unread: false }, { unread: false }] });
    });

    it('answers the console the ones of the installation and of every space, without the copies, with a mark of its own', async () => {
      const everything = await here(() => reader.ofConsole(beto), null);

      const stored = await owner.alert.findMany({ where: { id: { in: everything.items.map(({ id }) => id) } } });
      expect(stored.every(({ spaceId, kind }) => spaceId === null || kind === 'space.entered')).toBe(true);
      expect(everything.items.some(({ space }) => space === null)).toBe(true);
      expect(everything.items.some(({ space }) => space?.id === 4)).toBe(true);
      expect(everything.items.length).toBeLessThanOrEqual(MAX_SHOWN + MAX_LOGINS_SHOWN);
      expect(everything.unread).toBeGreaterThan(0);

      const read = await inSpace(null, () => reader.markInConsole(beto, 2_000_000_000), { userId: 52, superadmin: true });
      expect(read.unread).toBe(0);
      expect(read.items.every(({ unread }) => !unread)).toBe(true);
      // Nobody else's, nor the one of the same person in a space.
      expect((await here(() => reader.ofConsole(ana), null)).unread).toBeGreaterThan(0);
      expect((await here(() => reader.ofSpace(beto))).unread).toBe(2);
    });

    // Anybody can make as many of these as they want, without an account.
    it('shows the last failed logins apart from the others, which none of them push out', async () => {
      const others = (answer: AlertsAnswer) => answer.items.filter(({ kind }) => !kind.startsWith('login.')).map(({ id }) => id);
      const before = await here(() => reader.ofConsole(beto), null);
      expect(others(before).length).toBeGreaterThan(0);

      const details = { failures: 10, minutes: 15, address: '203.0.113.9' };
      await owner.alert.createMany({ data: Array.from({ length: MAX_SHOWN * 2 }, () => ({ kind: 'login.address_failures', details })) });
      const after = await here(() => reader.ofConsole(beto), null);

      expect(others(after)).toEqual(others(before));
      expect(after.items).toHaveLength(others(before).length + MAX_LOGINS_SHOWN);
      expect(after.items.map(({ id }) => id)).toEqual([...after.items.map(({ id }) => id)].sort((a, b) => b - a));
      // The count says that there are more than the ones on the list.
      expect(after.unread).toBe(before.unread + MAX_SHOWN * 2);
    });
  });
});
