import { PrismaClient } from '@prisma/client';
import { AiService } from '../ai/ai.service';
import { AuditService } from '../audit/audit.service';
import { SlaService } from '../catalog/sla.service';
import { askerOf, inSpace, openQueue } from '../common/testing';
import { DashboardService } from '../dashboard/dashboard.service';
import { EventsService } from '../events/events.service';
import { SettingsService } from '../settings/settings.service';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import type { TicketsService } from '../tickets/tickets.service';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// What the settings of a space leave in the audit (docs/multi-tenant.md 5) on a real PostgreSQL: the
// reminders, the SLA and the AI, each row with what was there before and in the transaction of its
// change, so neither is there without the other. Also a file of the report, whose row goes apart. The
// logo is in branding.db-spec.ts; an import and the deletion of a case, in numbering.db-spec.ts. Run
// with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

// The key that encrypts the stored API keys. A value for these tests only.
process.env.APP_SECRET = 'solo-para-las-pruebas';
const AI_KEY = 'sk-de-prueba-4321';

describeDatabase(__filename, 'the settings of a space, in the audit', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and looks at what was written past any policy. */
  let client: PrismaClient;
  /** The API: its role of the database, which the policies hold. */
  let api: PrismaClient;
  let prisma: TenantPrisma;
  let audit: AuditService;

  /** A request of space 2, of someone the audit can name. */
  const asAna = <T>(work: () => T | Promise<T>): Promise<T> => inSpace(2, work, { actor: { id: 2, username: 'ana', asSuperadmin: false } });

  /** The rows `work` leaves in the audit, without the moment and the address. */
  async function rowsOf(work: () => Promise<unknown>): Promise<{ spaceId: number | null; action: string; targetId: string | null; details: unknown }[]> {
    const last = await client.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
    await work();
    return client.auditLog.findMany({
      where: { id: { gt: last?.id ?? 0 } },
      select: { spaceId: true, action: true, targetId: true, details: true },
      orderBy: { id: 'asc' },
    });
  }

  beforeAll(async () => {
    db = await createTestDatabase('configaudit');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    client = new PrismaClient({ datasourceUrl: db.url });
    api = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(api, createScopedPrisma(api));
    audit = new AuditService(prisma);
    await client.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    // Space 1 has settings of its own: none of them is what space 2 had.
    await client.setting.create({ data: { spaceId: 1, key: 'reminders.staleHours', value: '7' } });
    await client.slaPolicy.createMany({ data: [{ spaceId: 1, priority: 'HIGH', hours: 50 }, { spaceId: 2, priority: 'HIGH', hours: 8 }] });
    await client.aiProviderConfig.create({ data: { spaceId: 1, provider: 'openai', model: 'modelo-a', active: true } });
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([client, api].map((each) => each?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  it('leaves the reminders that changed', async () => {
    const settings = new SettingsService(prisma, audit, new EventsService());

    const rows = await rowsOf(async () => {
      await asAna(() => settings.saveReminders({ staleHours: 24, promiseSoonDays: 0 }));
      await asAna(() => settings.saveReminders({ staleHours: 24, promiseSoonDays: 2 }));
      // Nothing changes: no row.
      await asAna(() => settings.saveReminders({ staleHours: 24, promiseSoonDays: 2 }));
    });

    expect(rows).toEqual([
      { spaceId: 2, action: 'config.reminders.updated', targetId: null, details: { before: { staleHours: 48 }, after: { staleHours: 24 } } },
      { spaceId: 2, action: 'config.reminders.updated', targetId: null, details: { before: { promiseSoonDays: 0 }, after: { promiseSoonDays: 2 } } },
    ]);
  });

  it('leaves the priorities whose hours changed', async () => {
    const sla = new SlaService(prisma, audit);

    const rows = await rowsOf(() => asAna(() => sla.save([{ priority: 'HIGH', hours: 4 }, { priority: 'LOW', hours: 72 }, { priority: 'MEDIUM', hours: 0 }])));

    expect(rows).toEqual([{ spaceId: 2, action: 'config.sla.updated', targetId: null, details: { before: { HIGH: 8, LOW: 0 }, after: { HIGH: 4, LOW: 72 } } }]);
  });

  it('leaves what changed of a provider of the AI and the one it turned off, never the key', async () => {
    const ai = new AiService(prisma, {} as TicketsService, audit);

    const rows = await rowsOf(async () => {
      await asAna(() => ai.save('gemini', { apiKey: AI_KEY, model: 'modelo-b', active: true }));
      await asAna(() => ai.save('anthropic', { active: true }));
    });

    const common = { spaceId: 2, action: 'config.ai.updated' };
    expect(rows).toEqual([
      {
        ...common,
        targetId: 'gemini',
        details: { provider: 'gemini', before: { model: null, active: false }, after: { model: 'modelo-b', active: true }, keyChange: 'set', deactivatedProvider: null },
      },
      {
        ...common,
        targetId: 'anthropic',
        details: { provider: 'anthropic', before: { active: false }, after: { active: true }, keyChange: 'unchanged', deactivatedProvider: 'gemini' },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(AI_KEY.slice(-4));
    // The provider of space 1 is not the one space 2 turned off.
    expect(await client.aiProviderConfig.findMany({ where: { active: true }, select: { spaceId: true, provider: true }, orderBy: { spaceId: 'asc' } })).toEqual([
      { spaceId: 1, provider: 'openai' },
      { spaceId: 2, provider: 'anthropic' },
    ]);
  });

  // Without anyone to answer for the change, the audit refuses its row: the change goes back with it.
  it('stores nothing of a change whose row cannot be written', async () => {
    const stored = async (): Promise<unknown> => [
      await client.setting.findMany({ where: { spaceId: 2 }, orderBy: { key: 'asc' } }),
      await client.slaPolicy.findMany({ where: { spaceId: 2 }, orderBy: { priority: 'asc' } }),
      await client.aiProviderConfig.findMany({ where: { spaceId: 2 }, orderBy: { provider: 'asc' } }),
    ];
    const before = await stored();

    const rows = await rowsOf(async () => {
      const changes = [
        () => new SettingsService(prisma, audit, new EventsService()).saveReminders({ staleHours: 1, promiseSoonDays: 9 }),
        () => new SlaService(prisma, audit).save([{ priority: 'CRITICAL', hours: 1 }]),
        () => new AiService(prisma, {} as TicketsService, audit).save('gemini', { apiKey: '', active: true }),
      ];
      for (const change of changes) await expect(inSpace(2, change)).rejects.toThrow('no dice quién lo hizo');
    });

    expect(rows).toEqual([]);
    expect(await stored()).toEqual(before);
  });

  it('leaves the period of a file of the report, written apart', async () => {
    const dashboard = new DashboardService(prisma, audit, openQueue());

    const rows = await rowsOf(async () => {
      await asAna(() => dashboard.xlsx({ from: '2026-11-01', archived: 'exclude' }, askerOf()));
      // Waits for what is written after the answer.
      await audit.onApplicationShutdown();
    });

    expect(rows).toEqual([
      {
        spaceId: 2,
        action: 'export.dashboard_report',
        targetId: null,
        details: { format: 'xlsx', period: { from: '2026-11-01', to: null }, archived: 'exclude', count: 0 },
      },
    ]);
  });
});
