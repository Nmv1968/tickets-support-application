import { PrismaClient } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { askerOf, inSpace, openQueue } from '../common/testing';
import { SPACE_READINGS } from '../dashboard/dashboard-readings';
import { DashboardService } from '../dashboard/dashboard.service';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import { SCHEMA, createTestDatabase, describeDatabase, failureOf, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The readings of the dashboard and the connections of the API, on a real PostgreSQL: each reading holds one
// until it ends, and the ones of one space must leave connections to everything else. Run with
// `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

describeDatabase(__filename, 'the dashboard and the connections to the database', () => {
  let db: TestDatabase | undefined;
  let owner: PrismaClient;
  /** The API, with few connections and little patience for one: what it may do at once is seen sooner. */
  let api: PrismaClient;

  beforeAll(async () => {
    db = await createTestDatabase('dashboard');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    owner = new PrismaClient({ datasourceUrl: db.url });
    await owner.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    for (const spaceId of [1, 2]) {
      const company = await owner.company.create({ data: { spaceId, name: `Empresa ${spaceId}`, sortKey: `empresa ${spaceId}` } });
      await owner.ticket.create({
        data: { spaceId, number: spaceId, companyId: company.id, date: new Date('2026-11-02'), description: 'No abre la factura', searchText: 'no abre la factura' },
      });
    }
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([owner, api].map((each) => each?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  /** The service as an API with `connections` makes it, which reads how many it has from its URL. */
  async function dashboardWith(connections: number) {
    const url = new URL(await db!.apiUrl());
    url.searchParams.set('connection_limit', String(connections));
    url.searchParams.set('pool_timeout', '2');
    api = new PrismaClient({ datasourceUrl: url.href });
    const prisma = createTenantPrisma(api, createScopedPrisma(api));
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url.href;
    try {
      return { prisma, dashboard: new DashboardService(prisma, new AuditService(prisma), openQueue()) };
    } finally {
      process.env.DATABASE_URL = saved;
    }
  }

  /** How many statements of this database wait for a lock. */
  const held = async (): Promise<number> => {
    const [{ waiting }] = await owner.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    return waiting;
  };

  it('leaves connections to the other spaces, however many readings one asks for at once', async () => {
    const { prisma, dashboard } = await dashboardWith(5);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    // No reading of the cases ends until `release`, as the ones of a space with very many of them.
    const holding = owner.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE "Ticket" IN ACCESS EXCLUSIVE MODE`;
        locked();
        await released;
      },
      { maxWait: 10_000, timeout: 120_000 },
    );
    await Promise.race([isLocked, holding]);

    // Twelve periods: the same one would be one reading for all of them.
    const readings = Array.from({ length: 12 }, (_, month) => inSpace(1, () => dashboard.summary({ from: `2026-${String(month + 1).padStart(2, '0')}-01` }, askerOf())));
    const ended = Promise.all(readings);
    try {
      while ((await held()) < SPACE_READINGS) await new Promise((resolve) => setTimeout(resolve, 20));

      const others = Array.from({ length: 5 }, () => inSpace(2, () => prisma.company.findMany({ select: { name: true } })));
      expect(await failureOf(Promise.all(others))).toEqual({ failed: false });
      expect(await Promise.all(others)).toEqual(Array(5).fill([{ name: 'Empresa 2' }]));
      expect(await held()).toBe(SPACE_READINGS);
    } finally {
      release();
      await holding;
      await ended.catch(() => undefined);
    }

    // And every one of them is answered, with the cases of its own period.
    expect((await ended).map(({ totals }) => totals.total)).toEqual([...Array<number>(11).fill(1), 0]);
  });
});
