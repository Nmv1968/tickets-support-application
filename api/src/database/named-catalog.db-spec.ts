import { ConflictException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { AssigneesService } from '../assignees/assignees.service';
import { CompaniesService } from '../companies/companies.service';
import { withSpace } from '../spaces/space-context';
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
// a company with cases (a tenantTransaction, which the refusal rolls back). The services run as the
// API runs them, over TenantPrisma, each call in the space of a request (withSpace). Run with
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
  service: (db: TenantPrisma) => CompaniesService | AssigneesService | SupportTypesService;
  /** What a create sends with `name`: a support type needs its colour. */
  input: (name: string) => { name: string; color?: string };
  taken: string;
  takenInactive: string;
  /** What makes a case one of the entry `id`. */
  caseOf: (id: number) => Partial<Prisma.TicketUncheckedCreateInput>;
  /** Whether a rename rewrites the search key of the cases of the entry: the name of a company starts it. */
  searched: boolean;
}

const CATALOGS: Catalog[] = [
  {
    name: 'a company',
    service: (db) => new CompaniesService(db),
    input: (name) => ({ name }),
    taken: 'Ya existe una empresa con ese nombre',
    takenInactive: 'Ya existe una empresa con ese nombre, pero está inactiva. Actívala en Configuración > Empresas.',
    caseOf: (id) => ({ companyId: id }),
    searched: true,
  },
  {
    name: 'a responsible',
    service: (db) => new AssigneesService(db),
    input: (name) => ({ name }),
    taken: 'Ya existe un responsable con ese nombre',
    takenInactive: 'Ya existe un responsable con ese nombre, pero está inactivo. Actívalo en Configuración > Responsables.',
    caseOf: (id) => ({ assignees: { create: { assigneeId: id } } }),
    searched: false,
  },
  {
    name: 'a support type',
    service: (db) => new SupportTypesService(db),
    input: (name) => ({ name, color: '#336699' }),
    taken: 'Ya existe un tipo de soporte con ese nombre',
    takenInactive: 'Ya existe un tipo de soporte con ese nombre, pero está inactivo. Actívalo en Configuración > Tipos de soporte.',
    caseOf: (id) => ({ supportTypes: { create: { supportTypeId: id } } }),
    searched: false,
  },
];

describeDatabase(__filename, 'the names of the catalogs on a real database', () => {
  let db: TestDatabase | undefined;
  let client: PrismaClient;
  /** TenantPrisma over `client`, as PrismaModule makes it: the client of the services. */
  let prisma: TenantPrisma;
  /** The company of the cases of the responsibles and the support types. */
  let caseCompany: number;

  beforeAll(async () => {
    db = await createTestDatabase('catalogs');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    client = new PrismaClient({ datasourceUrl: db.url });
    prisma = createTenantPrisma(client, createScopedPrisma(client));
    // A second space, whose names are its own.
    await client.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    await client.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
    caseCompany = (await client.company.create({ data: { spaceId: 1, name: 'Empresa Delta', sortKey: 'empresa delta' } })).id;
  }, SLOW_MS);

  afterAll(async () => {
    await client?.$disconnect();
    await db?.drop();
  }, SLOW_MS);

  // The requests of these tests work in space 1, the default one, unless one says otherwise.
  const inSpace1 = <T>(work: () => Promise<T>): Promise<T> => withSpace(1, work);

  describe.each(CATALOGS)('$name', ({ service: make, input, taken, takenInactive, caseOf, searched }) => {
    let service: ReturnType<Catalog['service']>;
    /** An active entry, an inactive one, and one with a case, which the tests try to rename. */
    let renamed: number;
    /** The case of the entry renamed. */
    let caseId: number;

    beforeAll(async () => {
      service = make(prisma);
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
      expect((await inSpace1(() => service.list())).find((entry) => entry.id === renamed)).toMatchObject({ name: 'Gamma Este', tickets: 1 });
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
      expect((await inSpace1(() => service.list())).find((entry) => entry.id === renamed)?.name).toBe('Gamma Este');
      expect(await searchTextOfCase()).toBe('caso de prueba');
    });

    it('answers a rename to the name of an inactive entry with "takenInactive"', async () => {
      expect(await conflictOf(inSpace1(() => service.update(renamed, { name: 'Beta Sur' })))).toBe(takenInactive);
    });

    // The index is per space: the names of space 1 are free in space 2.
    it('lets another space have the same names', async () => {
      const created = await withSpace(2, () => service.create(input('Alfa Norte')));
      expect(created).toMatchObject({ name: 'Alfa Norte', active: true });
      expect(await conflictOf(withSpace(2, () => service.create(input('alfa norte'))))).toBe(taken);
    });

    // The search key of a case starts with the name of its company: the rename rewrites it, in its transaction.
    it('renames, and a company gives its cases the search key of the new name', async () => {
      expect(await inSpace1(() => service.update(renamed, { name: 'Gamma  Oeste' }))).toMatchObject({ id: renamed, name: 'Gamma Oeste', tickets: 1 });
      expect(await searchTextOfCase()).toBe(searched ? 'gamma oeste caso de prueba' : 'caso de prueba');
    });
  });
});
