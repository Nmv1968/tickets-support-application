import { ConflictException, HttpException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { ASSISTANT_REFUSED, AssigneesService, NOT_A_MEMBER } from '../assignees/assignees.service';
import { AuditService } from '../audit/audit.service';
import { ModulesService } from '../catalog/modules.service';
import { ADMIN_USER, inSpace } from '../common/testing';
import { CompaniesService } from '../companies/companies.service';
import { EventsService } from '../events/events.service';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { allocateTicketNumbers } from '../spaces/ticket-numbers';
import { SupportTypesService } from '../support-types/support-types.service';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The catalogs of names (companies, responsibles, support types) against a real PostgreSQL, with the
// unique indexes of the migration 20261209120000_spaces, which made each name unique per space: a
// name another entry of the space has, however it is written, is refused by the index, and the API
// answers it with the 409 of its catalog, never a 500 (src/common/named-catalog.ts). The unit tests
// fake the error of the index; here PostgreSQL gives it, also from inside the transaction that renames
// a company with cases (a tenantTransaction, which the refusal rolls back). So with the modules, and
// with the row of the audit each change leaves in its transaction (docs/multi-tenant.md 5), and with the
// user a responsible is linked to, a member of its space (migration 20261217100000_assignee_user). The
// services run as the API runs them, over TenantPrisma, each call in the space of a request. Run with
// `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

/** The 409 a write of `work` ends in: its message, or what it ended in instead. */
async function conflictOf(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (error instanceof ConflictException && error.getStatus() === 409) return error.message;
  return `no fue un 409: ${error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error)}`;
}

/** What the test of one catalog needs: its service, how a new entry is sent, its two messages, and a case of an entry. */
interface Catalog {
  name: string;
  /** How the audit calls an entry. */
  entity: string;
  service: (db: TenantPrisma, audit: AuditService) => CompaniesService | AssigneesService | SupportTypesService;
  /** What a create sends with `name`: a support type needs its colour. */
  input: (name: string) => { name: string; color?: string };
  taken: string;
  takenInactive: string;
  /** What makes a case one of the entry `id`. */
  caseOf: (id: number) => Partial<Prisma.TicketUncheckedCreateInput>;
  /** Whether a rename rewrites the search key of the cases of the entry: the name of a company starts it. */
  searched: boolean;
  /** What the audit says of a new or deleted entry besides its name and its state, for one sent as `input` makes it. */
  own: object;
}

const CATALOGS: Catalog[] = [
  {
    name: 'a company',
    entity: 'company',
    service: (db, audit) => new CompaniesService(db, audit),
    input: (name) => ({ name }),
    taken: 'Ya existe una empresa con ese nombre',
    takenInactive: 'Ya existe una empresa con ese nombre, pero está inactiva. Actívala en Configuración > Empresas.',
    caseOf: (id) => ({ companyId: id }),
    searched: true,
    own: {},
  },
  {
    name: 'a responsible',
    entity: 'assignee',
    service: (db, audit) => new AssigneesService(db, audit, new EventsService()),
    input: (name) => ({ name }),
    taken: 'Ya existe un responsable con ese nombre',
    takenInactive: 'Ya existe un responsable con ese nombre, pero está inactivo. Actívalo en Configuración > Responsables.',
    caseOf: (id) => ({ assignees: { create: { assigneeId: id } } }),
    searched: false,
    own: { userId: null, userName: null },
  },
  {
    name: 'a support type',
    entity: 'supportType',
    service: (db, audit) => new SupportTypesService(db, audit),
    input: (name) => ({ name, color: '#336699' }),
    taken: 'Ya existe un tipo de soporte con ese nombre',
    takenInactive: 'Ya existe un tipo de soporte con ese nombre, pero está inactivo. Actívalo en Configuración > Tipos de soporte.',
    caseOf: (id) => ({ supportTypes: { create: { supportTypeId: id } } }),
    searched: false,
    own: { color: '#336699' },
  },
];

describeDatabase(__filename, 'the names of the catalogs on a real database', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and looks at what was written past any policy. */
  let client: PrismaClient;
  /** The API: its role of the database, which the policies hold. */
  let api: PrismaClient;
  /** TenantPrisma over `api`, as PrismaModule makes it: the client of the services. */
  let prisma: TenantPrisma;
  let audit: AuditService;
  /** One that writes nothing, and says so. */
  const brokenAudit = { record: () => Promise.reject(new Error('sin auditoría')) } as unknown as AuditService;
  /** The company of the cases of the responsibles and the support types. */
  let caseCompany: number;

  beforeAll(async () => {
    db = await createTestDatabase('catalogs');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    client = new PrismaClient({ datasourceUrl: db.url });
    api = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(api, createScopedPrisma(api));
    audit = new AuditService(prisma);
    // A second space, whose names are its own.
    await client.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    await client.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
    caseCompany = (await client.company.create({ data: { spaceId: 1, name: 'Empresa Delta', sortKey: 'empresa delta' } })).id;
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([client, api].map((each) => each?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  /** Runs `work` as a request of Ana in the space `spaceId`. */
  const request = <T>(spaceId: number, work: () => Promise<T>): Promise<T> =>
    inSpace(spaceId, work, { userId: 2, actor: { id: 2, username: 'ana', asSuperadmin: false } });
  // The requests of these tests work in space 1, the default one, unless one says otherwise.
  const inSpace1 = <T>(work: () => Promise<T>): Promise<T> => request(1, work);

  /** The rows the audit got while `work` ran: what each one says was done, to what, and how. */
  async function auditOf(work: () => Promise<unknown>): Promise<unknown[]> {
    const last = await client.auditLog.findFirst({ orderBy: { id: 'desc' } });
    await work();
    const rows = await client.auditLog.findMany({ where: { id: { gt: last?.id ?? 0n } }, orderBy: { id: 'asc' } });
    for (const row of rows) expect(row).toMatchObject({ spaceId: 1, spaceSlug: 'espacio-1', actorUserId: 2, actorUsername: 'ana' });
    return rows.map(({ action, targetType, targetId, details }) => ({ action, target: `${targetType} ${targetId}`, details }));
  }

  describe.each(CATALOGS)('$name', ({ entity, service: make, input, taken, takenInactive, caseOf, searched, own }) => {
    let service: ReturnType<Catalog['service']>;
    /** An active entry, an inactive one, and one with a case, which the tests try to rename. */
    let renamed: number;
    /** The case of the entry renamed. */
    let caseId: number;

    beforeAll(async () => {
      service = make(prisma, audit);
      await inSpace1(async () => {
        await service.create(input('Alfa Norte'));
        const inactive = await service.create(input('Beta Sur'));
        await service.update(inactive.id, { active: false });
        renamed = (await service.create(input('Gamma Este'))).id;
      });

      // A case of the entry renamed: renaming a company with cases also rewrites them, in one transaction.
      caseId = await client.$transaction(async (tx) => {
        const [slot] = await allocateTicketNumbers(tx, 1, 1);
        const created = await tx.ticket.create({
          data: {
            spaceId: 1,
            ...slot,
            date: new Date('2026-12-01T00:00:00Z'),
            companyId: caseCompany,
            description: 'Caso de prueba',
            searchText: 'caso de prueba',
            ...caseOf(renamed),
          },
        });
        return created.id;
      });
      expect((await inSpace1(() => service.list(ADMIN_USER))).find((entry) => entry.id === renamed)).toMatchObject({ name: 'Gamma Este', tickets: 1 });
    }, SLOW_MS);

    /** The search key of the case of the entry renamed, as the search box of the list reads it. */
    const searchTextOfCase = async (): Promise<string> => (await client.ticket.findUniqueOrThrow({ where: { id: caseId }, select: { searchText: true } })).searchText;

    it('answers a new entry with the name of an active one, written another way, with "taken"', async () => {
      expect(await conflictOf(inSpace1(() => service.create(input('ALFA norte'))))).toBe(taken);
    });

    it('answers a new entry with the name of an inactive one with "takenInactive", which says where it is', async () => {
      expect(await conflictOf(inSpace1(() => service.create(input('BETA sur'))))).toBe(takenInactive);
    });

    // For a company, the rename and the search keys of its cases go in one transaction, which the
    // refusal rolls back: the case keeps the key of the old name.
    it('answers a rename to the name of an active entry with "taken", and the entry keeps its name', async () => {
      expect(await conflictOf(inSpace1(() => service.update(renamed, { name: 'Alfa Norte' })))).toBe(taken);
      expect((await inSpace1(() => service.list(ADMIN_USER))).find((entry) => entry.id === renamed)?.name).toBe('Gamma Este');
      expect(await searchTextOfCase()).toBe('caso de prueba');
    });

    it('answers a rename to the name of an inactive entry with "takenInactive"', async () => {
      expect(await conflictOf(inSpace1(() => service.update(renamed, { name: 'Beta Sur' })))).toBe(takenInactive);
    });

    // The index is per space: the names of space 1 are free in space 2.
    it('lets another space have the same names', async () => {
      const created = await request(2, () => service.create(input('Alfa Norte')));
      expect(created).toMatchObject({ name: 'Alfa Norte', active: true });
      expect(await conflictOf(request(2, () => service.create(input('alfa norte'))))).toBe(taken);
    });

    // The search key of a case starts with the name of its company: the rename rewrites it, in its transaction.
    it('renames, and a company gives its cases the search key of the new name', async () => {
      expect(await inSpace1(() => service.update(renamed, { name: 'Gamma  Oeste' }))).toMatchObject({ id: renamed, name: 'Gamma Oeste', tickets: 1 });
      expect(await searchTextOfCase()).toBe(searched ? 'gamma oeste caso de prueba' : 'caso de prueba');
    });

    it('leaves a row of the audit for each change, and none for what was refused or changed nothing', async () => {
      let id = 0;

      const rows = await auditOf(async () => {
        id = (await inSpace1(() => service.create(input('Delta Uno')))).id;
        expect(await conflictOf(inSpace1(() => service.create(input('DELTA uno'))))).toBe(taken);
        expect(await conflictOf(inSpace1(() => service.update(id, { name: 'Alfa Norte', active: false })))).toBe(taken);
        await inSpace1(() => service.update(id, { name: 'Delta Dos', active: false }));
        await inSpace1(() => service.update(id, { name: 'Delta Dos', active: false }));
        expect(await conflictOf(inSpace1(() => service.remove(renamed)))).toContain('1 caso');
        // Two people at once: one deletes it, the other is told it is not there.
        const deleted = await Promise.allSettled([inSpace1(() => service.remove(id)), inSpace1(() => service.remove(id))]);
        expect(deleted.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      });

      expect(rows).toEqual([
        { action: `catalog.${entity}.created`, target: `${entity} ${id}`, details: { name: 'Delta Uno', active: true, ...own } },
        {
          action: `catalog.${entity}.updated`,
          target: `${entity} ${id}`,
          details: { before: { name: 'Delta Uno', active: true }, after: { name: 'Delta Dos', active: false }, ...(searched ? { reindexedCases: 0 } : {}) },
        },
        { action: `catalog.${entity}.deleted`, target: `${entity} ${id}`, details: { name: 'Delta Dos', active: false, ...own } },
      ]);
    });

    it('is changed together with its row of the audit, or not at all', async () => {
      const broken = make(prisma, brokenAudit);
      const before = [await inSpace1(() => service.list(ADMIN_USER)), await searchTextOfCase()];
      const unused = (await inSpace1(() => service.list(ADMIN_USER))).find((entry) => entry.tickets === 0)!;

      for (const change of [() => broken.create(input('Epsilon')), () => broken.update(renamed, { name: 'Epsilon' }), () => broken.remove(unused.id)]) {
        await expect(inSpace1<unknown>(change)).rejects.toThrow('sin auditoría');
      }

      expect([await inSpace1(() => service.list(ADMIN_USER)), await searchTextOfCase()]).toEqual(before);
      const [{ details }] = (await auditOf(() => inSpace1(() => service.update(renamed, { name: 'Epsilon' })))) as { details: unknown }[];
      expect(details).toEqual({ before: { name: expect.any(String) as string }, after: { name: 'Epsilon' }, ...(searched ? { reindexedCases: 1 } : {}) });
    });
  });

  // The API checks who can be one under the lock of that user; the key of the database goes to the membership, so
  // no link leaves the space.
  describe('a responsible linked to a user', () => {
    let assignees: AssigneesService;
    /** The users, by what each one is in space 1. */
    const people: Record<string, number> = {};

    /** What a write that is refused ends in: its status and its message. */
    async function refusalOf(work: Promise<unknown>): Promise<string> {
      const error = await work.then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      return error instanceof HttpException ? `${error.getStatus()} ${error.message}` : `no fue un rechazo: ${String(error)}`;
    }

    beforeAll(async () => {
      assignees = new AssigneesService(prisma, audit, new EventsService());
      const agent = await client.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId: 1, systemKey: 'AGENT' } } });
      const elsewhere = await client.spaceRole.create({ data: { spaceId: 2, name: 'Agentes', nameKey: 'agentes' } });
      const person = async (key: string, name: string, user: Partial<Prisma.UserCreateInput>, membership?: Partial<Prisma.MembershipUncheckedCreateInput>) => {
        people[key] = (await client.user.create({ data: { username: `enlace-${key}`, name, ...user } })).id;
        if (membership) await client.membership.create({ data: { userId: people[key], spaceId: 1, roleId: agent.id, ...membership } });
      };
      await person('lucia', 'Lucía Activa', {}, {});
      await person('teo', 'Teo Activo', {}, {});
      await person('quitado', 'Mario Quitado', {}, { removedAt: new Date('2026-12-01T00:00:00Z') });
      await person('pausado', 'Nora Pausada', {}, { active: false });
      await person('bloqueado', 'Óscar Bloqueado', { active: false }, {});
      await person('asistente', 'Asistente', { isAssistant: true }, {});
      await person('otro', 'Pía de Otro Espacio', {});
      await client.membership.create({ data: { userId: people.otro, spaceId: 2, roleId: elsewhere.id } });
    }, SLOW_MS);

    it('links one to an active member of the space, refuses anybody else in Spanish, and unlinks it', async () => {
      const linked = await inSpace1(() => assignees.create({ name: 'Enlace Uno', userId: people.lucia }));
      expect(linked).toMatchObject({ name: 'Enlace Uno', userId: people.lucia, userName: 'Lucía Activa', active: true });
      const other = await inSpace1(() => assignees.create({ name: 'Enlace Dos' }));
      expect(other).toMatchObject({ userId: null, userName: null });

      // Taken out, paused in the space, without access, a member of another space only, and nobody.
      for (const key of ['quitado', 'pausado', 'bloqueado', 'otro']) {
        expect([key, await refusalOf(inSpace1(() => assignees.update(other.id, { userId: people[key] })))]).toEqual([key, `400 ${NOT_A_MEMBER}`]);
        expect([key, await refusalOf(inSpace1(() => assignees.create({ name: `Enlace ${key}`, userId: people[key] })))]).toEqual([key, `400 ${NOT_A_MEMBER}`]);
      }
      expect(await refusalOf(inSpace1(() => assignees.update(other.id, { userId: 2_000_000_000 })))).toBe(`400 ${NOT_A_MEMBER}`);
      expect(await refusalOf(inSpace1(() => assignees.update(other.id, { userId: people.asistente })))).toBe(`400 ${ASSISTANT_REFUSED}`);
      expect(ASSISTANT_REFUSED).toBe('El usuario asistente no puede ser responsable.');
      expect(await refusalOf(inSpace1(() => assignees.update(other.id, { userId: people.lucia })))).toBe('409 Ese usuario ya es el responsable «Enlace Uno».');
      expect(await refusalOf(inSpace1(() => assignees.create({ name: 'Enlace Tres', userId: people.lucia })))).toBe('409 Ese usuario ya es el responsable «Enlace Uno».');
      const stored = () => client.assignee.findMany({ where: { name: { startsWith: 'Enlace' } }, select: { name: true, userId: true }, orderBy: { name: 'asc' } });
      expect(await stored()).toEqual([
        { name: 'Enlace Dos', userId: null },
        { name: 'Enlace Uno', userId: people.lucia },
      ]);

      // A rename leaves the link as it is; the user goes from one to the other once the first one lets them go.
      expect(await inSpace1(() => assignees.update(linked.id, { name: 'Enlace Uno A' }))).toMatchObject({ userId: people.lucia, userName: 'Lucía Activa' });
      expect(await inSpace1(() => assignees.update(linked.id, { userId: people.teo }))).toMatchObject({ userId: people.teo, userName: 'Teo Activo' });
      expect(await inSpace1(() => assignees.update(other.id, { userId: people.lucia }))).toMatchObject({ userId: people.lucia, userName: 'Lucía Activa' });
      expect(await inSpace1(() => assignees.update(other.id, { userId: null }))).toMatchObject({ userId: null, userName: null });
      expect(await stored()).toEqual([
        { name: 'Enlace Dos', userId: null },
        { name: 'Enlace Uno A', userId: people.teo },
      ]);
    });

    it('leaves a row of the audit with the user of each link, and none for linking the same one again', async () => {
      let id = 0;

      const rows = await auditOf(async () => {
        id = (await inSpace1(() => assignees.create({ name: 'Enlace Cuatro', userId: people.lucia }))).id;
        await inSpace1(() => assignees.update(id, { userId: people.lucia }));
        await inSpace1(() => assignees.update(id, { userId: null }));
        await inSpace1(() => assignees.remove(id));
      });

      const lucia = { userId: people.lucia, userName: 'Lucía Activa' };
      expect(rows).toEqual([
        { action: 'catalog.assignee.created', target: `assignee ${id}`, details: { name: 'Enlace Cuatro', active: true, ...lucia } },
        { action: 'catalog.assignee.updated', target: `assignee ${id}`, details: { before: lucia, after: { userId: null, userName: null } } },
        { action: 'catalog.assignee.deleted', target: `assignee ${id}`, details: { name: 'Enlace Cuatro', active: true, userId: null, userName: null } },
      ]);
    });

    // As the author of a case: the link stays, and who reads it says whether it counts. The database shows a space
    // the users that are or were in it.
    it('keeps the link, and the name, of a member taken out of the space, who cannot be linked again elsewhere', async () => {
      const { id } = await inSpace1(() => assignees.create({ name: 'Enlace Cinco', userId: people.lucia }));
      await client.membership.update({ where: { userId_spaceId: { userId: people.lucia, spaceId: 1 } }, data: { removedAt: new Date() } });

      expect((await inSpace1(() => assignees.list(ADMIN_USER))).find((entry) => entry.id === id)).toMatchObject({ userId: people.lucia, userName: 'Lucía Activa' });
      expect(await inSpace1(() => assignees.update(id, { name: 'Enlace Cinco', userId: people.lucia }))).toMatchObject({ userId: people.lucia, userName: 'Lucía Activa' });
      expect(await refusalOf(inSpace1(() => assignees.update(id, { userId: people.quitado })))).toBe(`400 ${NOT_A_MEMBER}`);
      await client.membership.update({ where: { userId_spaceId: { userId: people.lucia, spaceId: 1 } }, data: { removedAt: null } });
    });
  });

  // The other module with the name is read after the refusal has ended the transaction of the write.
  describe('a module', () => {
    it('answers a repeated name with its 409, new, renamed or moved, and leaves a row of the audit only for what it changed', async () => {
      const modules = new ModulesService(prisma, audit);
      const create = async (name: string, parentId?: number) => (await inSpace1(() => modules.create({ name, parentId }))).id;
      let ids: number[] = [];

      const rows = await auditOf(async () => {
        const [alfa, beta] = [await create('Alfa'), await create('Beta')];
        const child = await create('Reportes', alfa);
        ids = [alfa, beta, child];
        expect(await conflictOf(create('reportes', alfa))).toBe('Ya existe un módulo con ese nombre en Alfa');
        expect(await conflictOf(inSpace1(() => modules.update(beta, { name: 'ALFA' })))).toBe('Ya existe un módulo principal con ese nombre');
        await inSpace1(() => modules.update(child, { parentId: beta }));
        const other = await create('Reportes', alfa);
        expect(await conflictOf(inSpace1(() => modules.update(other, { parentId: beta, active: false })))).toBe('Ya existe un módulo con ese nombre en Beta');
        await expect(inSpace1(() => modules.update(2_000_000_000, { name: 'Nadie' }))).rejects.toMatchObject({ code: 'P2025' });
        await inSpace1(() => modules.update(other, { name: 'Reportes', parentId: alfa, active: true }));
        ids.push(other);
      });

      const [alfa, beta, child, other] = ids;
      const made = (id: number, name: string, parent: object | null) => ({ action: 'catalog.module.created', target: `module ${id}`, details: { name, active: true, parent } });
      expect(rows).toEqual([
        made(alfa, 'Alfa', null),
        made(beta, 'Beta', null),
        made(child, 'Reportes', { id: alfa, name: 'Alfa' }),
        {
          action: 'catalog.module.updated',
          target: `module ${child}`,
          details: { before: { parent: { id: alfa, name: 'Alfa' } }, after: { parent: { id: beta, name: 'Beta' } } },
        },
        made(other, 'Reportes', { id: alfa, name: 'Alfa' }),
      ]);

      const broken = new ModulesService(prisma, brokenAudit);
      const count = () => client.systemModule.count();
      const before = await count();
      await expect(inSpace1(() => broken.create({ name: 'Gamma' }))).rejects.toThrow('sin auditoría');
      await expect(inSpace1(() => broken.update(other, { active: false }))).rejects.toThrow('sin auditoría');
      expect(await count()).toBe(before);
      expect(await client.systemModule.findUniqueOrThrow({ where: { id: other } })).toMatchObject({ active: true });
    });
  });
});
