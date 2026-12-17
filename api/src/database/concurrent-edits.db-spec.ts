import { PrismaClient } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { AdminSpacesService } from '../admin/admin-spaces.service';
import { SpacePurge } from '../admin/space-purge.service';
import { AiService } from '../ai/ai.service';
import { AssigneesService } from '../assignees/assignees.service';
import type { AuditEvent } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { BrandingService } from '../branding/branding.service';
import { ModulesService } from '../catalog/modules.service';
import { SlaService } from '../catalog/sla.service';
import { requestSpace } from '../common/auth';
import { inSpace, superadminSession, testUser } from '../common/testing';
import { CompaniesService } from '../companies/companies.service';
import { EventsService } from '../events/events.service';
import { SettingsService } from '../settings/settings.service';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { SupportTypesService } from '../support-types/support-types.service';
import { TicketsService } from '../tickets/tickets.service';
import { RolesService } from '../users/roles.service';
import { UsersService } from '../users/users.service';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// Two edits of the same thing at the same moment, on a real PostgreSQL: each one leaves its row of the
// audit, and the last row says what the database has (docs/multi-tenant.md, 1E). The second edit puts back
// what the first one found, so one that looked at it before the first was done would see no change.
// `lockEdit` (spaces/edit-lock.ts) is what keeps them apart. Run with `npm run test:db` (see
// database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

process.env.APP_SECRET = 'solo-para-las-pruebas';

const SPACE = 1;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('un logo de prueba')]);

/** Something that can be edited, from `from` to `to` and back. */
interface Edited {
  what: string;
  action: AuditEvent['action'];
  from: unknown;
  to: unknown;
  edit: (value: never) => Promise<unknown>;
  /** Holds in `tx` the row the edits write, so that the first one stops before its write, once it has read. */
  hold: (tx: Prisma.TransactionClient) => Promise<unknown>;
  /** What the database has. */
  stored: () => Promise<unknown>;
  /** The field of the row of the audit that says it. */
  field: string;
}

describeDatabase(__filename, 'two edits at the same moment, in the audit', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and looks at what was written past any policy. */
  let owner: PrismaClient;
  /** The API: its role of the database, which the policies hold. */
  let api: PrismaClient;
  let prisma: TenantPrisma;
  let audit: AuditService;
  let edited: Edited[];

  const me = superadminSession({ id: 900, username: 'jefa' });
  const asMe = <T>(work: () => T | Promise<T>): Promise<T> => inSpace(SPACE, work, requestSpace(me));

  beforeAll(async () => {
    db = await createTestDatabase('edits');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    owner = new PrismaClient({ datasourceUrl: db.url });
    api = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(api, createScopedPrisma(api));
    audit = new AuditService(prisma);

    const only = { select: { id: true } } as const;
    const company = await owner.company.create({ data: { spaceId: SPACE, name: 'Acme', sortKey: 'acme' }, ...only });
    const assignee = await owner.assignee.create({ data: { spaceId: SPACE, name: 'Beto', nameKey: 'beto' }, ...only });
    const type = await owner.supportType.create({ data: { spaceId: SPACE, name: 'Falla de prueba', nameKey: 'falla de prueba', color: '#aa0000' }, ...only });
    const module = await owner.systemModule.create({ data: { spaceId: SPACE, name: 'Bodega', nameKey: 'bodega' }, ...only });
    const role = await owner.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId: SPACE, systemKey: 'AGENT' } }, ...only });
    const user = await owner.user.create({ data: { username: 'ana', name: 'Ana' }, ...only });
    await owner.user.create({ data: { id: me.id, username: me.username, name: 'Jefa', isSuperadmin: true } });
    await owner.membership.create({ data: { userId: user.id, spaceId: SPACE, roleId: role.id } });
    await owner.setting.create({ data: { spaceId: SPACE, key: 'reminders.staleHours', value: '24' } });
    await owner.slaPolicy.upsert({
      where: { spaceId_priority: { spaceId: SPACE, priority: 'HIGH' } },
      create: { spaceId: SPACE, priority: 'HIGH', hours: 8 },
      update: { hours: 8 },
    });
    await owner.aiProviderConfig.create({ data: { spaceId: SPACE, provider: 'gemini', model: 'modelo-a' } });

    const companies = new CompaniesService(prisma, audit);
    const assignees = new AssigneesService(prisma, audit, new EventsService());
    const types = new SupportTypesService(prisma, audit);
    const modules = new ModulesService(prisma, audit);
    const team = await owner.spaceRole.create({ data: { spaceId: SPACE, name: 'Mesa', nameKey: 'mesa', permissions: ['CASOS_VER', 'CASOS_EDITAR'] }, ...only });
    const roles = new RolesService(prisma, new EventsService(), audit);
    const users = new UsersService(prisma, new EventsService(), audit);
    const settings = new SettingsService(prisma, audit, new EventsService());
    const sla = new SlaService(prisma, audit);
    const ai = new AiService(prisma, {} as TicketsService, audit);
    const events = new EventsService();
    const spaces = new AdminSpacesService(prisma, new SpaceProvisioner(prisma), events, audit, new SpacePurge(prisma, events, audit));
    edited = [
      {
        what: 'the name of a company',
        action: 'catalog.company.updated',
        from: 'Acme',
        to: 'Beta',
        edit: (name: string) => companies.update(company.id, { name }),
        hold: (tx) => tx.$queryRaw`SELECT 1 FROM "Company" WHERE "id" = ${company.id} FOR UPDATE`,
        stored: async () => (await owner.company.findUniqueOrThrow({ where: { id: company.id } })).name,
        field: 'name',
      },
      {
        what: 'the state of a responsible',
        action: 'catalog.assignee.updated',
        from: true,
        to: false,
        edit: (active: boolean) => assignees.update(assignee.id, { active }),
        hold: (tx) => tx.$queryRaw`SELECT 1 FROM "Assignee" WHERE "id" = ${assignee.id} FOR UPDATE`,
        stored: async () => (await owner.assignee.findUniqueOrThrow({ where: { id: assignee.id } })).active,
        field: 'active',
      },
      {
        what: 'the colour of a support type',
        action: 'catalog.supportType.updated',
        from: '#aa0000',
        to: '#00aa00',
        edit: (color: string) => types.update(type.id, { color }),
        hold: (tx) => tx.$queryRaw`SELECT 1 FROM "SupportType" WHERE "id" = ${type.id} FOR UPDATE`,
        stored: async () => (await owner.supportType.findUniqueOrThrow({ where: { id: type.id } })).color,
        field: 'color',
      },
      {
        what: 'the name of a module',
        action: 'catalog.module.updated',
        from: 'Bodega',
        to: 'Bodegas',
        edit: (name: string) => modules.update(module.id, { name }),
        hold: (tx) => tx.$queryRaw`SELECT 1 FROM "SystemModule" WHERE "id" = ${module.id} FOR UPDATE`,
        stored: async () => (await owner.systemModule.findUniqueOrThrow({ where: { id: module.id } })).name,
        field: 'name',
      },
      {
        // The one edit of a user that takes no lock of the administrators.
        what: 'the name of a user',
        action: 'users.updated',
        from: 'Ana',
        to: 'Ana María',
        edit: (name: string) => users.update(user.id, { name }, me, me),
        hold: (tx) => tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${user.id} FOR UPDATE`,
        stored: async () => (await owner.user.findUniqueOrThrow({ where: { id: user.id } })).name,
        field: 'name',
      },
      {
        what: 'the name of a role',
        action: 'roles.updated',
        from: 'Mesa',
        to: 'Mesa de ayuda',
        edit: (name: string) => roles.update(team.id, { name }, me),
        hold: (tx) => tx.$queryRaw`SELECT 1 FROM "SpaceRole" WHERE "id" = ${team.id} FOR UPDATE`,
        stored: async () => (await owner.spaceRole.findUniqueOrThrow({ where: { id: team.id } })).name,
        field: 'name',
      },
      {
        what: 'a reminder',
        action: 'config.reminders.updated',
        from: 24,
        to: 72,
        edit: (staleHours: number) => settings.saveReminders({ staleHours }),
        hold: (tx) => tx.$queryRaw`SELECT 1 FROM "Setting" WHERE "spaceId" = ${SPACE} FOR UPDATE`,
        stored: async () => Number((await owner.setting.findUniqueOrThrow({ where: { spaceId_key: { spaceId: SPACE, key: 'reminders.staleHours' } } })).value),
        field: 'staleHours',
      },
      {
        what: 'the hours of a priority',
        action: 'config.sla.updated',
        from: 8,
        to: 4,
        edit: (hours: number) => sla.save([{ priority: 'HIGH', hours }]),
        hold: (tx) => tx.$queryRaw`SELECT 1 FROM "SlaPolicy" WHERE "spaceId" = ${SPACE} FOR UPDATE`,
        stored: async () => (await owner.slaPolicy.findUniqueOrThrow({ where: { spaceId_priority: { spaceId: SPACE, priority: 'HIGH' } } })).hours,
        field: 'HIGH',
      },
      {
        what: 'the model of a provider of the AI',
        action: 'config.ai.updated',
        from: 'modelo-a',
        to: 'modelo-b',
        edit: (model: string) => ai.save('gemini', { model }),
        hold: (tx) => tx.$queryRaw`SELECT 1 FROM "AiProviderConfig" WHERE "spaceId" = ${SPACE} FOR UPDATE`,
        stored: async () => (await owner.aiProviderConfig.findUniqueOrThrow({ where: { spaceId_provider: { spaceId: SPACE, provider: 'gemini' } } })).model,
        field: 'model',
      },
      {
        what: 'the name of the space',
        action: 'space.renamed',
        from: 'Espacio 1',
        to: 'Equipo Norte',
        edit: (name: string) => spaces.update(SPACE, { name }, me),
        hold: (tx) => tx.$queryRaw`SELECT 1 FROM "Space" WHERE "id" = ${SPACE} FOR UPDATE`,
        stored: async () => (await owner.space.findUniqueOrThrow({ where: { id: SPACE } })).name,
        field: 'name',
      },
    ];
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([owner, api].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  /** Waits until `count` connections of the test database wait for a lock. */
  async function untilWaiting(count: number): Promise<void> {
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const [{ waiting }] = await owner.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (waiting >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`There were never ${count} connections waiting for a lock`);
  }

  /** Starts `first`, and `second` once the first one has read what is there and waits to write, with the rows of `hold` held meanwhile. */
  async function overlapped(hold: Edited['hold'], first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<void> {
    const edits: Promise<unknown>[] = [];
    await owner
      .$transaction(
        async (tx) => {
          await hold(tx);
          for (const edit of [first, second]) {
            edits.push(asMe(edit));
            await untilWaiting(edits.length);
          }
        },
        { timeout: 20_000 },
      )
      .finally(() => Promise.allSettled(edits));
    await Promise.all(edits);
  }

  /** The rows `work` leaves in the audit of the space, in order. */
  async function rowsOf(work: () => Promise<unknown>): Promise<{ action: string; details: unknown }[]> {
    const last = await owner.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
    await work();
    return owner.auditLog.findMany({ where: { id: { gt: last?.id ?? 0 }, spaceId: SPACE }, select: { action: true, details: true }, orderBy: { id: 'asc' } });
  }

  it('leave a row each, and the last one says what the database has', async () => {
    const answers: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const { what, action, from, to, edit, hold, stored, field } of edited) {
      const rows = await rowsOf(() =>
        overlapped(
          hold,
          () => edit(to as never),
          () => edit(from as never),
        ),
      );
      answers[what] = { stored: await stored(), rows: rows.map(({ action: did, details }) => ({ did, ...(details as object) })) };
      expected[what] = {
        stored: from,
        rows: [
          { did: action, before: { [field]: from }, after: { [field]: to } },
          { did: action, before: { [field]: to }, after: { [field]: from } },
        ].map((row) => expect.objectContaining(row) as unknown),
      };
    }

    expect(answers).toEqual(expected);
  }, SLOW_MS);

  // To move a pending case to "Sin resolver" is an edit; to do the same with one that somebody has just closed opens
  // it again, which is another permission.
  it('of a case ask for the permission of what they change by then, not of what there was when they began', async () => {
    const tickets = new TicketsService(prisma, new SettingsService(prisma, audit, new EventsService()), audit, new EventsService());
    const { id: companyId } = await owner.company.findFirstOrThrow({ where: { spaceId: SPACE } });
    const asked = { companyId, description: 'No imprime' };
    const { id } = await asMe(() => tickets.create(asked, me));
    const { id: userId } = await owner.user.findUniqueOrThrow({ where: { username: 'ana' } });
    const editor = testUser({ id: userId, username: 'ana', role: null, spaceRole: { id: 7, name: 'Mesa', systemKey: null }, permissions: ['casos.ver', 'casos.editar'] });

    await overlapped(
      (tx) => tx.$queryRaw`SELECT 1 FROM "Ticket" WHERE "id" = ${id} FOR UPDATE`,
      () => tickets.update(id, { status: 'RESOLVED' }, me),
      () => expect(tickets.update(id, { status: 'UNRESOLVED' }, editor)).rejects.toMatchObject({ status: 403, message: 'No tienes permiso para hacer esto.' }),
    );

    expect(await owner.ticket.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'RESOLVED', resolvedAt: expect.any(Date) as Date });
  });

  // Each one finds the user free when it looks; without the lock of the user, the second would end in the unique
  // index, which under the policies says no more than "a name that is taken".
  it('link one user to two responsibles, and the second is told which one has them', async () => {
    const assignees = new AssigneesService(prisma, audit, new EventsService());
    const { id: userId } = await owner.user.findUniqueOrThrow({ where: { username: 'ana' } });
    const [first, second] = [
      await owner.assignee.create({ data: { spaceId: SPACE, name: 'Carla', nameKey: 'carla' } }),
      await owner.assignee.create({ data: { spaceId: SPACE, name: 'Dario', nameKey: 'dario' } }),
    ];

    await overlapped(
      (tx) => tx.$queryRaw`SELECT 1 FROM "Assignee" WHERE "id" = ${first.id} FOR UPDATE`,
      () => assignees.update(first.id, { userId }),
      () => expect(assignees.update(second.id, { userId })).rejects.toMatchObject({ status: 409, message: 'Ese usuario ya es el responsable «Carla».' }),
    );

    const linked = await owner.assignee.findMany({ where: { id: { in: [first.id, second.id] } }, select: { name: true, userId: true }, orderBy: { id: 'asc' } });
    expect(linked).toEqual([
      { name: 'Carla', userId },
      { name: 'Dario', userId: null },
    ]);
  });

  // A logo that was never saved has no row to lock, and a delete finds nothing to wait for.
  it('take away the logo that the other one has just saved, with the row of each', async () => {
    const branding = new BrandingService(prisma, audit, new EventsService());

    const rows = await rowsOf(() =>
      overlapped(
        (tx) => tx.$queryRaw`SELECT 1 FROM "Space" WHERE "id" = ${SPACE} FOR UPDATE`,
        () => branding.setLogo(PNG),
        () => branding.removeLogo(),
      ),
    );

    const version = expect.stringMatching(/^[0-9a-f]{16}$/) as unknown;
    expect(rows).toEqual([
      { action: 'config.branding.logo_changed', details: { before: null, after: version } },
      { action: 'config.branding.logo_removed', details: { before: version } },
    ]);
    expect(await owner.setting.count({ where: { spaceId: SPACE, key: 'logo' } })).toBe(0);
    expect((await owner.space.findUniqueOrThrow({ where: { id: SPACE } })).logoHash).toBeNull();
  });

  it('turn on two providers of the AI and leave one on, the one of the last row', async () => {
    const ai = new AiService(prisma, {} as TicketsService, audit);

    // Neither provider has a row yet: each edit would turn off only the ones it sees.
    await Promise.all(['openai', 'anthropic'].map((provider) => asMe(() => ai.save(provider as 'openai', { active: true }))));

    const on = await owner.aiProviderConfig.findMany({ where: { spaceId: SPACE, active: true }, select: { provider: true } });
    const last = await owner.auditLog.findFirstOrThrow({ where: { action: 'config.ai.updated' }, orderBy: { id: 'desc' }, select: { targetId: true } });
    expect(on).toEqual([{ provider: last.targetId }]);
  });
});
