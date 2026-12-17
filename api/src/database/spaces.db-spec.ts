import { Prisma, PrismaClient } from '@prisma/client';
import { readDefaultSpaceId } from '../spaces/default-space';
import { allocateTicketNumbers } from '../spaces/ticket-numbers';
import type { TicketSlot } from '../spaces/ticket-numbers';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import { SCHEMA, createTestDatabase, describeDatabase, expectTriggerRefusal, failureOf, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The spaces as the migration 20261209120000_spaces leaves the database (docs/multi-tenant.md, phase
// 1B and 3.7), on a real PostgreSQL with two spaces: what `prisma migrate diff` does not compare (the
// trigger that keeps a row in its space, NULLS NOT DISTINCT, the actions of the foreign keys of two
// columns), the keys that became unique per space, and the numbering of the cases
// (src/spaces/ticket-numbers.ts). Connected as the owner of the tables, whom no policy holds
// (rls.db-spec.ts): foreign keys and triggers are the same for any role. The roles and the memberships of
// 20261215120000_roles_memberships are tables of a space too; what only they have is in
// memberships.db-spec.ts. The migration over the backup of a v1 installation is in
// migrations.db-spec.ts. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

/** The 17 tables of a space (docs/multi-tenant.md 2): the 15 of a team's data, its roles and its memberships. */
const SPACE_TABLES = [
  'AiProviderConfig',
  'Assignee',
  'Attachment',
  'Company',
  'Membership',
  'Notice',
  'Setting',
  'SlaPolicy',
  'SpaceRole',
  'SupportType',
  'SystemModule',
  'Ticket',
  'TicketAssignee',
  'TicketHistory',
  'TicketNote',
  'TicketSupportType',
  'UserPreference',
] as const;

/** The rows of one space this spec writes in `beforeAll`, one of each table. */
interface SpaceRows {
  space: number;
  /** A user of the space, the same in both, with the role `role`. */
  user: number;
  /** A user of no space. */
  outsider: number;
  /** A role of the team, not one of the system. */
  role: number;
  company: number;
  assignee: number;
  supportType: number;
  /** A main module, the module of `ticket`. */
  module: number;
  /** A submodule of `module`. */
  submodule: number;
  ticket: number;
  note: number;
  attachment: number;
  history: number;
  notice: number;
}

/** The write fails on the foreign key `constraint`, P2003, which the API answers as a 400 (prisma-exception.filter.ts). */
async function expectForeignKeyRefusal(work: Promise<unknown>, constraint: string): Promise<void> {
  expect(await failureOf(work)).toMatchObject({ code: 'P2003', meta: { constraint } });
}

/** The write fails on a unique key, P2002. */
async function expectUniqueRefusal(work: Promise<unknown>): Promise<void> {
  expect(await failureOf(work)).toMatchObject({ code: 'P2002' });
}

/** The write fails on the trigger that keeps a row in its space. */
const expectSpaceKept = (work: Promise<unknown>, table: string): Promise<void> =>
  expectTriggerRefusal(work, `Una fila de "${table}" no puede cambiar de espacio (spaceId 1 a 2).`);

/** The data of a new case of `rows.space` with its own company, with the number `number` and no id. */
const newCase = (rows: SpaceRows, number: number): Prisma.TicketUncheckedCreateInput => ({
  spaceId: rows.space,
  number,
  date: new Date('2026-12-01T00:00:00Z'),
  companyId: rows.company,
  description: 'Caso de prueba de espacios',
  searchText: 'caso de prueba de espacios',
});

/** Creates, in one transaction as the API does, one case of `space` per slot `allocateTicketNumbers` gives. */
async function createCases(db: PrismaClient, rows: SpaceRows, count: number): Promise<{ id: number; number: number; slot: TicketSlot }[]> {
  return db.$transaction(
    async (tx) => {
      const slots = await allocateTicketNumbers(tx, rows.space, count);
      const created: { id: number; number: number; slot: TicketSlot }[] = [];
      for (const slot of slots) {
        const ticket = await tx.ticket.create({ data: { ...newCase(rows, 0), ...slot }, select: { id: true, number: true } });
        created.push({ ...ticket, slot });
      }
      return created;
    },
    { maxWait: 60_000, timeout: 60_000 },
  );
}

/**
 * One row of each table of a space in `space`, with the same names in every space: the keys that were
 * unique in the installation are unique in each space. The children of the case are created nested,
 * as the API creates them, without a `spaceId` of their own.
 */
async function seedSpace(db: PrismaClient, space: number, user: number, outsider: number): Promise<SpaceRows> {
  const company = await db.company.create({ data: { spaceId: space, name: 'Empresa Uno', sortKey: 'empresa uno' } });
  const assignee = await db.assignee.create({ data: { spaceId: space, name: 'Responsable Uno', nameKey: 'responsable uno' } });
  const supportType = await db.supportType.create({ data: { spaceId: space, name: 'Falla', nameKey: 'falla', color: '#aa0000' } });
  const module = await db.systemModule.create({ data: { spaceId: space, name: 'Ventas', nameKey: 'ventas' } });
  const submodule = await db.systemModule.create({ data: { spaceId: space, name: 'Facturas', nameKey: 'facturas', parentId: module.id } });
  await db.setting.create({ data: { spaceId: space, key: 'logo', value: 'data:image/png;base64,AAAA' } });
  await db.slaPolicy.create({ data: { spaceId: space, priority: 'HIGH', hours: 8 } });
  await db.aiProviderConfig.create({ data: { spaceId: space, provider: 'fake', model: 'modelo-falso' } });
  await db.userPreference.create({ data: { spaceId: space, userId: user, key: 'columnas', value: ['fecha'] } });

  const role = await db.spaceRole.create({ data: { spaceId: space, name: 'Consulta', nameKey: 'consulta', permissions: ['CASOS_VER'] } });
  await db.membership.create({ data: { spaceId: space, userId: user, roleId: role.id } });

  const rows = { space, user, outsider, role: role.id, company: company.id, assignee: assignee.id, supportType: supportType.id, module: module.id, submodule: submodule.id } as SpaceRows;
  const ticket = await db.$transaction(async (tx) => {
    const [slot] = await allocateTicketNumbers(tx, space, 1);
    return tx.ticket.create({
      data: {
        ...newCase(rows, 0),
        ...slot,
        moduleId: submodule.id,
        createdById: user,
        notes: { create: { text: 'Nota', searchText: 'nota', authorId: user } },
        attachments: { create: { filename: 'captura.png', storedName: `${'0'.repeat(35)}${space}.png`, mime: 'image/png', size: 10 } },
        history: { create: { field: 'status', oldValue: null, newValue: 'PENDING', userId: user } },
        assignees: { create: { assigneeId: assignee.id } },
        supportTypes: { create: { supportTypeId: supportType.id } },
      },
      include: { notes: true, attachments: true, history: true, assignees: true, supportTypes: true },
    });
  });

  // Each child took the space of its case, from the RETURNING of the case (spike S2).
  const children = [...ticket.notes, ...ticket.attachments, ...ticket.history, ...ticket.assignees, ...ticket.supportTypes];
  expect(children.map((child) => child.spaceId)).toEqual(children.map(() => space));
  // What the bell tells the user of the case: the API writes it next to the case, not nested in it.
  const notice = await db.notice.create({ data: { spaceId: space, userId: user, ticketId: ticket.id, actorId: outsider } });

  return { ...rows, ticket: ticket.id, note: ticket.notes[0].id, attachment: ticket.attachments[0].id, history: ticket.history[0].id, notice: notice.id };
}

/** A write from a row of the space `own` that points at a row of the space `other`. */
type CrossWrite = (db: PrismaClient, own: SpaceRows, other: SpaceRows) => Promise<unknown>;

/**
 * Each foreign key of two columns (docs/multi-tenant.md 3.7), with an insert and an update that point
 * from a row of one space at a row of another.
 */
const CROSS_SPACE: [constraint: string, insert: CrossWrite, update: CrossWrite][] = [
  [
    'Ticket_companyId_spaceId_fkey',
    (db, own, other) => db.ticket.create({ data: { ...newCase(own, 9001), companyId: other.company } }),
    (db, own, other) => db.ticket.update({ where: { id: own.ticket }, data: { companyId: other.company } }),
  ],
  [
    'Ticket_moduleId_spaceId_fkey',
    (db, own, other) => db.ticket.create({ data: { ...newCase(own, 9002), moduleId: other.module } }),
    (db, own, other) => db.ticket.update({ where: { id: own.ticket }, data: { moduleId: other.module } }),
  ],
  [
    'TicketNote_ticketId_spaceId_fkey',
    (db, own, other) => db.ticketNote.create({ data: { spaceId: own.space, ticketId: other.ticket, text: 'Nota', searchText: 'nota' } }),
    (db, own, other) => db.ticketNote.update({ where: { id: own.note }, data: { ticketId: other.ticket } }),
  ],
  [
    'Attachment_ticketId_spaceId_fkey',
    (db, own, other) =>
      db.attachment.create({
        data: { spaceId: own.space, ticketId: other.ticket, filename: 'a.txt', storedName: 'ffffffff-ffff-ffff-ffff-ffffffffffff.txt', mime: 'text/plain', size: 1 },
      }),
    (db, own, other) => db.attachment.update({ where: { id: own.attachment }, data: { ticketId: other.ticket } }),
  ],
  [
    'TicketHistory_ticketId_spaceId_fkey',
    (db, own, other) => db.ticketHistory.create({ data: { spaceId: own.space, ticketId: other.ticket, field: 'status' } }),
    (db, own, other) => db.ticketHistory.update({ where: { id: own.history }, data: { ticketId: other.ticket } }),
  ],
  [
    'TicketAssignee_ticketId_spaceId_fkey',
    (db, own, other) => db.ticketAssignee.create({ data: { spaceId: own.space, ticketId: other.ticket, assigneeId: own.assignee } }),
    (db, own, other) =>
      db.ticketAssignee.update({ where: { ticketId_assigneeId: { ticketId: own.ticket, assigneeId: own.assignee } }, data: { ticketId: other.ticket } }),
  ],
  [
    'TicketAssignee_assigneeId_spaceId_fkey',
    (db, own, other) => db.ticketAssignee.create({ data: { spaceId: own.space, ticketId: own.ticket, assigneeId: other.assignee } }),
    (db, own, other) =>
      db.ticketAssignee.update({ where: { ticketId_assigneeId: { ticketId: own.ticket, assigneeId: own.assignee } }, data: { assigneeId: other.assignee } }),
  ],
  [
    'TicketSupportType_ticketId_spaceId_fkey',
    (db, own, other) => db.ticketSupportType.create({ data: { spaceId: own.space, ticketId: other.ticket, supportTypeId: own.supportType } }),
    (db, own, other) =>
      db.ticketSupportType.update({
        where: { ticketId_supportTypeId: { ticketId: own.ticket, supportTypeId: own.supportType } },
        data: { ticketId: other.ticket },
      }),
  ],
  [
    'TicketSupportType_supportTypeId_spaceId_fkey',
    (db, own, other) => db.ticketSupportType.create({ data: { spaceId: own.space, ticketId: own.ticket, supportTypeId: other.supportType } }),
    (db, own, other) =>
      db.ticketSupportType.update({
        where: { ticketId_supportTypeId: { ticketId: own.ticket, supportTypeId: own.supportType } },
        data: { supportTypeId: other.supportType },
      }),
  ],
  [
    'SystemModule_parentId_spaceId_fkey',
    (db, own, other) => db.systemModule.create({ data: { spaceId: own.space, name: 'Notas de crédito', nameKey: 'notas de credito', parentId: other.module } }),
    (db, own, other) => db.systemModule.update({ where: { id: own.submodule }, data: { parentId: other.module } }),
  ],
  [
    'Membership_roleId_spaceId_fkey',
    (db, own, other) => db.membership.create({ data: { spaceId: own.space, userId: own.outsider, roleId: other.role } }),
    (db, own, other) => db.membership.update({ where: { userId_spaceId: { userId: own.user, spaceId: own.space } }, data: { roleId: other.role } }),
  ],
  [
    'Notice_ticketId_spaceId_fkey',
    (db, own, other) => db.notice.create({ data: { spaceId: own.space, userId: own.user, ticketId: other.ticket } }),
    (db, own, other) => db.notice.update({ where: { id: own.notice }, data: { ticketId: other.ticket } }),
  ],
  // A responsible linked to somebody who is a member of the other space only. The transaction that puts them in it
  // is undone with the refusal.
  [
    'Assignee_userId_spaceId_fkey',
    (db, own, other) =>
      db.$transaction(async (tx) => {
        await tx.membership.create({ data: { spaceId: other.space, userId: own.outsider, roleId: other.role } });
        await tx.assignee.create({ data: { spaceId: own.space, name: 'Responsable Dos', nameKey: 'responsable dos', userId: own.outsider } });
      }),
    (db, own, other) =>
      db.$transaction(async (tx) => {
        await tx.membership.create({ data: { spaceId: other.space, userId: own.outsider, roleId: other.role } });
        await tx.assignee.update({ where: { id: own.assignee }, data: { userId: own.outsider } });
      }),
  ],
];

/** The foreign keys of the tables of a space, as PostgreSQL writes them (pg_get_constraintdef). */
const FOREIGN_KEYS: Record<string, string> = {
  ...Object.fromEntries(
    SPACE_TABLES.map((table) => [`${table}.${table}_spaceId_fkey`, 'FOREIGN KEY ("spaceId") REFERENCES "Space"(id) ON UPDATE CASCADE ON DELETE RESTRICT']),
  ),
  'Assignee.Assignee_userId_spaceId_fkey': 'FOREIGN KEY ("userId", "spaceId") REFERENCES "Membership"("userId", "spaceId") ON UPDATE CASCADE ON DELETE RESTRICT',
  'Attachment.Attachment_ticketId_spaceId_fkey': 'FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"(id, "spaceId") ON UPDATE CASCADE ON DELETE CASCADE',
  'Membership.Membership_roleId_spaceId_fkey': 'FOREIGN KEY ("roleId", "spaceId") REFERENCES "SpaceRole"(id, "spaceId") ON UPDATE CASCADE ON DELETE RESTRICT',
  'Membership.Membership_userId_fkey': 'FOREIGN KEY ("userId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'Notice.Notice_actorId_fkey': 'FOREIGN KEY ("actorId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE SET NULL',
  'Notice.Notice_ticketId_spaceId_fkey': 'FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"(id, "spaceId") ON UPDATE CASCADE ON DELETE CASCADE',
  'Notice.Notice_userId_fkey': 'FOREIGN KEY ("userId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE CASCADE',
  'SystemModule.SystemModule_parentId_spaceId_fkey': 'FOREIGN KEY ("parentId", "spaceId") REFERENCES "SystemModule"(id, "spaceId") ON UPDATE CASCADE ON DELETE RESTRICT',
  'Ticket.Ticket_companyId_spaceId_fkey': 'FOREIGN KEY ("companyId", "spaceId") REFERENCES "Company"(id, "spaceId") ON UPDATE CASCADE ON DELETE RESTRICT',
  'Ticket.Ticket_createdById_fkey': 'FOREIGN KEY ("createdById") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE SET NULL',
  'Ticket.Ticket_moduleId_spaceId_fkey': 'FOREIGN KEY ("moduleId", "spaceId") REFERENCES "SystemModule"(id, "spaceId") ON UPDATE CASCADE ON DELETE RESTRICT',
  'TicketAssignee.TicketAssignee_assigneeId_spaceId_fkey':
    'FOREIGN KEY ("assigneeId", "spaceId") REFERENCES "Assignee"(id, "spaceId") ON UPDATE CASCADE ON DELETE RESTRICT',
  'TicketAssignee.TicketAssignee_ticketId_spaceId_fkey': 'FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"(id, "spaceId") ON UPDATE CASCADE ON DELETE CASCADE',
  'TicketHistory.TicketHistory_ticketId_spaceId_fkey': 'FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"(id, "spaceId") ON UPDATE CASCADE ON DELETE CASCADE',
  'TicketHistory.TicketHistory_userId_fkey': 'FOREIGN KEY ("userId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE SET NULL',
  'TicketNote.TicketNote_authorId_fkey': 'FOREIGN KEY ("authorId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE SET NULL',
  'TicketNote.TicketNote_ticketId_spaceId_fkey': 'FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"(id, "spaceId") ON UPDATE CASCADE ON DELETE CASCADE',
  'TicketSupportType.TicketSupportType_supportTypeId_spaceId_fkey':
    'FOREIGN KEY ("supportTypeId", "spaceId") REFERENCES "SupportType"(id, "spaceId") ON UPDATE CASCADE ON DELETE RESTRICT',
  'TicketSupportType.TicketSupportType_ticketId_spaceId_fkey':
    'FOREIGN KEY ("ticketId", "spaceId") REFERENCES "Ticket"(id, "spaceId") ON UPDATE CASCADE ON DELETE CASCADE',
  'UserPreference.UserPreference_userId_fkey': 'FOREIGN KEY ("userId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE CASCADE',
};

/** What this spec does the same way on every table of a space. */
interface SpaceTableClient {
  count(args: { where: { spaceId: number; systemKey?: null } }): Promise<number>;
  updateMany(args: { where: { spaceId: number; systemKey?: null }; data: { spaceId: number } }): Promise<{ count: number }>;
}

/** The client of the table `table` of a space (`db.ticketNote` for TicketNote). */
const delegate = (db: PrismaClient, table: (typeof SPACE_TABLES)[number]): SpaceTableClient =>
  (db as unknown as Record<string, SpaceTableClient>)[table.charAt(0).toLowerCase() + table.slice(1)];

describeDatabase(__filename, 'the spaces (migration 20261209120000_spaces)', () => {
  let db: TestDatabase | undefined;
  let client: PrismaClient;
  let user: number;
  /** Space 1, the one the migration makes, numbered by id. */
  let one: SpaceRows;
  /** Space 2, made here, numbered by its counter. */
  let two: SpaceRows;

  beforeAll(async () => {
    db = await createTestDatabase('spaces');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    // Enough connections for the transactions the numbering tests run at the same time.
    const url = new URL(db.url);
    url.searchParams.set('connection_limit', '25');
    url.searchParams.set('pool_timeout', '60');
    client = new PrismaClient({ datasourceUrl: url.href });

    await client.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    // The id given above did not move the sequence, as in the migration.
    await client.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
    user = (await client.user.create({ data: { username: 'usuario-espacios', name: 'Usuario Espacios' } })).id;
    const outsider = (await client.user.create({ data: { username: 'usuario-sin-espacio', name: 'Usuario Sin Espacio' } })).id;
    one = await seedSpace(client, 1, user, outsider);
    two = await seedSpace(client, 2, user, outsider);
  }, SLOW_MS);

  afterAll(async () => {
    await client?.$disconnect();
    await db?.drop();
  }, SLOW_MS);

  describe('a new installation', () => {
    it('has space 1, active and numbered by id, as its default space', async () => {
      const space = await client.space.findUniqueOrThrow({ where: { id: 1 } });
      expect(space).toMatchObject({ slug: 'espacio-1', name: 'Espacio 1', status: 'ACTIVE', lastTicketNumber: null, logoHash: null, deletedAt: null });
      expect(await client.instanceSetting.findMany()).toEqual([{ key: 'defaultSpaceId', value: 1 }]);
      await expect(readDefaultSpaceId(client)).resolves.toBe(1);
    });

    // As the seed reads it: through TenantPrisma, with no space. Both models are global.
    it('gives the API its default space with no context', async () => {
      await expect(readDefaultSpaceId(createTenantPrisma(client, createScopedPrisma(client)))).resolves.toBe(1);
    });

    // A row given no space takes the one its transaction names (app.space_id), and without one it is
    // refused: the default of phase 1C (guc-defaults.db-spec.ts). In phase 1B it went to space 1.
    it('writes a row given no space in the space its transaction names, space 1 here', async () => {
      const [, company] = await client.$transaction([
        client.$executeRaw`SELECT set_config('app.space_id', ${'1'}, true)`,
        client.company.create({ data: { name: 'Sin Espacio', sortKey: 'sin espacio' } }),
      ]);
      expect(company.spaceId).toBe(1);
      await client.company.delete({ where: { id: company.id } });
    });
  });

  describe('a row points only at rows of its own space', () => {
    it.each(CROSS_SPACE)('%s refuses an insert that points at another space (P2003)', async (constraint, insert) => {
      await expectForeignKeyRefusal(insert(client, two, one), constraint);
    });

    it.each(CROSS_SPACE)('%s refuses an update that points at another space (P2003)', async (constraint, _, update) => {
      await expectForeignKeyRefusal(update(client, two, one), constraint);
    });

    it('a row given no space, written where its transaction names space 1, cannot hang from a case of space 2', async () => {
      await expectForeignKeyRefusal(
        client.$transaction([
          client.$executeRaw`SELECT set_config('app.space_id', ${'1'}, true)`,
          client.ticketNote.create({ data: { ticketId: two.ticket, text: 'Nota', searchText: 'nota' } }),
        ]),
        'TicketNote_ticketId_spaceId_fkey',
      );
    });

    it('a module in use, or with submodules, cannot be deleted (Restrict, P2003)', async () => {
      const used = await client.systemModule.create({ data: { spaceId: 2, name: 'En uso', nameKey: 'en uso' } });
      const [created] = await createCases(client, two, 1);
      await client.ticket.update({ where: { id: created.id }, data: { moduleId: used.id } });
      await expectForeignKeyRefusal(client.systemModule.delete({ where: { id: used.id } }), 'Ticket_moduleId_spaceId_fkey');

      await expectForeignKeyRefusal(client.systemModule.delete({ where: { id: two.module } }), 'SystemModule_parentId_spaceId_fkey');
      expect(await client.systemModule.count({ where: { id: { in: [used.id, two.module] } } })).toBe(2);
      await client.ticket.delete({ where: { id: created.id } });
    });

    it('a role somebody has cannot be deleted (P2003)', async () => {
      await expectForeignKeyRefusal(client.spaceRole.delete({ where: { id: two.role } }), 'Membership_roleId_spaceId_fkey');
    });

    // The link of a responsible is undone in the catalog, never by taking somebody out: the API keeps the membership.
    it('the membership a responsible is linked to cannot be deleted, nor its user, and a user is one responsible at most in a space', async () => {
      await client.assignee.update({ where: { id: two.assignee }, data: { userId: two.user } });
      await expectForeignKeyRefusal(client.membership.delete({ where: { userId_spaceId: { userId: two.user, spaceId: two.space } } }), 'Assignee_userId_spaceId_fkey');
      await expectForeignKeyRefusal(client.user.delete({ where: { id: two.user } }), 'Assignee_userId_spaceId_fkey');
      await expectUniqueRefusal(client.assignee.create({ data: { spaceId: two.space, name: 'Responsable Tres', nameKey: 'responsable tres', userId: two.user } }));
      // The same user can be the responsible of another space.
      await client.assignee.update({ where: { id: one.assignee }, data: { userId: one.user } });
      await client.assignee.updateMany({ where: { id: { in: [one.assignee, two.assignee] } }, data: { userId: null } });
      expect(await client.membership.count({ where: { userId: two.user } })).toBe(2);
    });

    it('a company, a responsible or a support type with cases cannot be deleted (P2003)', async () => {
      await expectForeignKeyRefusal(client.company.delete({ where: { id: two.company } }), 'Ticket_companyId_spaceId_fkey');
      await expectForeignKeyRefusal(client.assignee.delete({ where: { id: two.assignee } }), 'TicketAssignee_assigneeId_spaceId_fkey');
      await expectForeignKeyRefusal(client.supportType.delete({ where: { id: two.supportType } }), 'TicketSupportType_supportTypeId_spaceId_fkey');
    });

    it('deleting a case deletes what hangs from it, through the keys of two columns', async () => {
      const [created] = await createCases(client, two, 1);
      await client.ticket.update({
        where: { id: created.id },
        data: {
          notes: { create: { text: 'Nota', searchText: 'nota' } },
          attachments: { create: { filename: 'b.txt', storedName: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee.txt', mime: 'text/plain', size: 1 } },
          history: { create: { field: 'priority' } },
          assignees: { create: { assigneeId: two.assignee } },
          supportTypes: { create: { supportTypeId: two.supportType } },
          notices: { create: { userId: two.user } },
        },
      });
      await client.ticket.delete({ where: { id: created.id } });
      const where = { ticketId: created.id };
      const left = await Promise.all([
        client.ticketNote.count({ where }),
        client.attachment.count({ where }),
        client.ticketHistory.count({ where }),
        client.ticketAssignee.count({ where }),
        client.ticketSupportType.count({ where }),
        client.notice.count({ where }),
      ]);
      expect(left).toEqual([0, 0, 0, 0, 0, 0]);
    });

    // migrate diff compares the actions of a foreign key but not a column list of SET NULL; this
    // compares the whole definition, so a key made again with SET NULL ("moduleId") shows here.
    it('pg_constraint has every foreign key of the tables of a space, with its columns and actions', async () => {
      const keys = await client.$queryRaw<{ name: string; definition: string }[]>`
        SELECT c.conrelid::regclass::text || '.' || c.conname AS name, pg_get_constraintdef(c.oid) AS definition
        FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public' AND c.contype = 'f' AND t.relname = ANY(${[...SPACE_TABLES]}::text[])`;
      const found = Object.fromEntries(keys.map((key) => [key.name.replace(/"/g, ''), key.definition]));
      expect(found).toEqual(FOREIGN_KEYS);
    });
  });

  describe('a row never changes space', () => {
    it('every table of a space has the trigger, enabled', async () => {
      const triggers = await client.$queryRaw<{ table: string; name: string; enabled: string; definition: string }[]>`
        SELECT t.tgrelid::regclass::text AS "table", t.tgname AS name, t.tgenabled AS enabled, pg_get_triggerdef(t.oid) AS definition
        FROM pg_trigger t
        WHERE NOT t.tgisinternal AND t.tgfoid = 'space_id_immutable'::regproc`;
      expect(triggers.map((trigger) => trigger.table.replace(/"/g, '')).sort()).toEqual([...SPACE_TABLES].sort());
      for (const trigger of triggers) {
        const table = trigger.table.replace(/"/g, '');
        expect(trigger).toEqual({
          table: trigger.table,
          name: `${table}_spaceId_immutable`,
          enabled: 'O',
          definition:
            `CREATE TRIGGER "${table}_spaceId_immutable" BEFORE UPDATE OF "spaceId" ON public.${trigger.table} FOR EACH ROW ` +
            `WHEN ((old."spaceId" IS DISTINCT FROM new."spaceId")) EXECUTE FUNCTION space_id_immutable()`,
        });
      }
    });

    it.each(SPACE_TABLES)('%s refuses a change of spaceId, and keeps the rows where they were', async (table) => {
      const rows = delegate(client, table);
      const before = await Promise.all([rows.count({ where: { spaceId: 1 } }), rows.count({ where: { spaceId: 2 } })]);
      await expectSpaceKept(rows.updateMany({ where: { spaceId: 1 }, data: { spaceId: 2 } }), table);
      expect(await Promise.all([rows.count({ where: { spaceId: 1 } }), rows.count({ where: { spaceId: 2 } })])).toEqual(before);
      // Writing the same space again is not a change. The system roles refuse any write (memberships.db-spec.ts).
      const where = table === 'SpaceRole' ? { spaceId: 1, systemKey: null } : { spaceId: 1 };
      const same = await rows.updateMany({ where, data: { spaceId: 1 } });
      expect(same.count).toBe(await rows.count({ where }));
      expect(same.count).toBeGreaterThan(0);
    });

    // What a `connect` of Prisma writes (spike S2): the id and the space of the row it connects. Without
    // the trigger the case, with its notes (ON UPDATE CASCADE), would move to space 2.
    it('refuses what a connect to a row of another space writes, as SQLSTATE 23514', async () => {
      expect(await failureOf(client.$executeRaw`UPDATE "Ticket" SET "companyId" = ${two.company}, "spaceId" = 2 WHERE "id" = ${one.ticket}`)).toMatchObject({
        code: 'P2010',
        meta: { code: '23514' },
      });
      expect(await client.ticket.findUniqueOrThrow({ where: { id: one.ticket }, select: { spaceId: true, companyId: true } })).toEqual({
        spaceId: 1,
        companyId: one.company,
      });
    });
  });

  describe('keys unique in each space', () => {
    it('the unique index of the modules is NULLS NOT DISTINCT', async () => {
      const [index] = await client.$queryRaw<{ nullsNotDistinct: boolean }[]>`
        SELECT i.indnullsnotdistinct AS "nullsNotDistinct" FROM pg_index i
        WHERE i.indexrelid = '"SystemModule_spaceId_parentId_nameKey_key"'::regclass`;
      expect(index).toEqual({ nullsNotDistinct: true });
    });

    it('two main modules of one space cannot share a name; of two spaces, or under different parents, they can', async () => {
      await expectUniqueRefusal(client.systemModule.create({ data: { spaceId: 2, name: 'VENTAS', nameKey: 'ventas' } }));
      await expectUniqueRefusal(client.systemModule.create({ data: { spaceId: 2, name: 'Facturas', nameKey: 'facturas', parentId: two.module } }));
      // Space 1 has a "Ventas" too (seedSpace), and both have a "Facturas" under it.
      const other = await client.systemModule.create({ data: { spaceId: 2, name: 'Compras', nameKey: 'compras' } });
      const sub = await client.systemModule.create({ data: { spaceId: 2, name: 'Facturas', nameKey: 'facturas', parentId: other.id } });
      await client.systemModule.deleteMany({ where: { id: { in: [sub.id, other.id] } } });
    });

    it('the names of the catalogs and the numbers of the cases repeat across spaces, never in one', async () => {
      // seedSpace gave both spaces the same company, responsible and support type.
      await expectUniqueRefusal(client.company.create({ data: { spaceId: 2, name: 'EMPRESA UNO', sortKey: 'empresa uno' } }));
      await expectUniqueRefusal(client.assignee.create({ data: { spaceId: 2, name: 'Responsable Uno', nameKey: 'responsable uno' } }));
      await expectUniqueRefusal(client.supportType.create({ data: { spaceId: 2, name: 'Falla', nameKey: 'falla', color: '#00aa00' } }));

      const [mine] = await createCases(client, one, 1);
      await expectUniqueRefusal(client.ticket.create({ data: newCase(one, mine.number) }));
      // Space 2 numbers by its counter, far below the ids space 1 takes its numbers from.
      const repeated = await client.ticket.create({ data: newCase(two, mine.number) });
      expect(await client.ticket.findUnique({ where: { spaceId_number: { spaceId: 2, number: mine.number } }, select: { id: true } })).toEqual({
        id: repeated.id,
      });
      await client.ticket.delete({ where: { id: repeated.id } });
    });

    it('the name of a role repeats across spaces, never in one, and a user has one membership in each', async () => {
      // seedSpace gave both spaces a role "Consulta", and the same user.
      await expectUniqueRefusal(client.spaceRole.create({ data: { spaceId: 2, name: 'CONSULTA', nameKey: 'consulta' } }));
      await expectUniqueRefusal(client.membership.create({ data: { spaceId: 2, userId: user, roleId: two.role } }));
      expect(await client.membership.findMany({ where: { userId: user }, select: { spaceId: true, roleId: true }, orderBy: { spaceId: 'asc' } })).toEqual([
        { spaceId: 1, roleId: one.role },
        { spaceId: 2, roleId: two.role },
      ]);
    });

    it('settings, SLA, AI providers and preferences have one row per key in each space', async () => {
      // seedSpace wrote the same key of each in both spaces.
      await expectUniqueRefusal(client.setting.create({ data: { spaceId: 2, key: 'logo', value: 'x' } }));
      await expectUniqueRefusal(client.slaPolicy.create({ data: { spaceId: 2, priority: 'HIGH', hours: 1 } }));
      await expectUniqueRefusal(client.aiProviderConfig.create({ data: { spaceId: 2, provider: 'fake' } }));
      await expectUniqueRefusal(client.userPreference.create({ data: { spaceId: 2, userId: user, key: 'columnas', value: [] } }));
      expect(await client.setting.findUnique({ where: { spaceId_key: { spaceId: 2, key: 'logo' } }, select: { spaceId: true } })).toEqual({ spaceId: 2 });
      expect(await client.slaPolicy.findUnique({ where: { spaceId_priority: { spaceId: 1, priority: 'HIGH' } }, select: { hours: true } })).toEqual({ hours: 8 });
      expect(await client.aiProviderConfig.count({ where: { provider: 'fake' } })).toBe(2);
      expect(await client.userPreference.count({ where: { userId: user, key: 'columnas' } })).toBe(2);
    });
  });

  describe('the numbers of the cases', () => {
    it('by id (space 1): each case gets the next id of the sequence as its number', async () => {
      const [{ next }] = await client.$queryRaw<{ next: number }[]>`
        SELECT (last_value + CASE WHEN is_called THEN 1 ELSE 0 END)::int AS next FROM "Ticket_id_seq"`;
      const created = await createCases(client, one, 3);
      expect(created.map((ticket) => ticket.slot)).toEqual([0, 1, 2].map((offset) => ({ id: next + offset, number: next + offset })));
      expect(created.map((ticket) => ticket.number)).toEqual(created.map((ticket) => ticket.id));
      expect((await client.space.findUniqueOrThrow({ where: { id: 1 } })).lastTicketNumber).toBeNull();
    });

    it('by id: cases created at the same time all keep number = id', async () => {
      const created = (await Promise.all(Array.from({ length: 20 }, (_, index) => createCases(client, one, 1 + (index % 3))))).flat();
      expect(created.filter((ticket) => ticket.number !== ticket.id)).toEqual([]);
      const all = await client.ticket.findMany({ where: { spaceId: 1 }, select: { id: true, number: true } });
      expect(all.filter((ticket) => ticket.number !== ticket.id)).toEqual([]);
    });

    it('with a counter (space 2): allocations at the same time get numbers that follow each other, never twice', async () => {
      const before = (await client.space.findUniqueOrThrow({ where: { id: 2 } })).lastTicketNumber!;
      const created = (await Promise.all(Array.from({ length: 20 }, () => createCases(client, two, 2)))).flat();
      const numbers = created.map((ticket) => ticket.number).sort((a, b) => a - b);
      expect(numbers).toEqual(Array.from({ length: 40 }, (_, index) => before + 1 + index));
      expect(created.filter((ticket) => ticket.slot.id !== undefined)).toEqual([]);
      expect((await client.space.findUniqueOrThrow({ where: { id: 2 } })).lastTicketNumber).toBe(before + 40);
    });

    it.each([
      ['by id', () => one],
      ['with a counter', () => two],
    ])('%s, the number of the last case is not given again once it is deleted', async (_, rows) => {
      const [last] = await createCases(client, rows(), 1);
      await client.ticket.delete({ where: { id: last.id } });
      const [next] = await createCases(client, rows(), 1);
      expect(next.number).toBeGreaterThan(last.number);
    });

    it('with a counter, a transaction that fails gives its numbers back', async () => {
      const before = (await client.space.findUniqueOrThrow({ where: { id: 2 } })).lastTicketNumber!;
      await expect(
        client.$transaction(async (tx) => {
          await allocateTicketNumbers(tx, 2, 5);
          throw new Error('falla a propósito');
        }),
      ).rejects.toThrow('falla a propósito');
      expect((await client.space.findUniqueOrThrow({ where: { id: 2 } })).lastTicketNumber).toBe(before);
    });

    it('refuses a space that does not exist and a count that is not a whole number from 0 up', async () => {
      await expect(allocateTicketNumbers(client, 999, 1)).rejects.toThrow('El espacio 999 no existe');
      await expect(allocateTicketNumbers(client, 1, -1)).rejects.toThrow('No se puede reservar -1 números de caso.');
      await expect(allocateTicketNumbers(client, 1, 1.5)).rejects.toThrow('No se puede reservar 1.5 números de caso.');
      await expect(allocateTicketNumbers(client, 1, 0)).resolves.toEqual([]);
    });
  });
});
