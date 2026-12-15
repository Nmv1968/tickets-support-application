import { PrismaClient, SystemRole } from '@prisma/client';
import { SYSTEM_PERMISSIONS, rolePermissions } from '../common/permissions';
import { ensureDbRoles } from '../db-roles';
import { SESSION_USER, spaceAccess } from '../spaces/access';
import { allSpaces, forUser, withSpace } from '../spaces/space-context';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { SCHEMA, createTestDatabase, describeDatabase, dropTestRoles, expectTriggerRefusal, failureOf, prismaCli, testName } from './testing';
import type { TestDatabase } from './testing';

// The roles and the memberships (docs/multi-tenant.md 2 and phase 1D) on a real PostgreSQL: the
// trigger that keeps the system roles of 20261215120000_roles_memberships, as the owner of the tables
// and as the role the API connects as; the role of a membership, always one of its space; the query
// the login and JwtGuard read a user with, before there is a space; and the system roles a new space
// gets. The default of spaceId on both tables is in guc-defaults.db-spec.ts, the keys and triggers
// every table of a space has in spaces.db-spec.ts, and the migration over a v1 installation in
// migrations.db-spec.ts. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

/** A secret as an installation has one, only for these tests. */
const APP_SECRET = 'secreto-de-prueba-de-membresias-'.padEnd(48, 'x');

describeDatabase(__filename, 'the roles and the memberships', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and reads past any filter. */
  let owner: PrismaClient;
  /** The API: its role of the database, and TenantPrisma over it. */
  let root: PrismaClient;
  let prisma: TenantPrisma;
  /** The name of the role of the API, made by these tests: the roles belong to the whole server. */
  let appRole: string | undefined;

  let ana: number;
  let beto: number;
  let custom: number;

  /** The id of the system role `systemKey` of a space. */
  const systemRole = async (spaceId: number, systemKey: SystemRole): Promise<number> =>
    (await owner.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey } } })).id;

  beforeAll(async () => {
    db = await createTestDatabase('memberships');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);

    appRole = testName('membershipsapp');
    const appUrl = await ensureDbRoles({ DIRECT_DATABASE_URL: db.url, APP_DB_USER: appRole, APP_SECRET });
    owner = new PrismaClient({ datasourceUrl: db.url });
    root = new PrismaClient({ datasourceUrl: appUrl });
    prisma = createTenantPrisma(root, createScopedPrisma(root));

    await owner.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    await owner.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
    await new SpaceProvisioner(prisma).provision(2);

    custom = (await owner.spaceRole.create({ data: { spaceId: 2, name: 'Consulta', nameKey: 'consulta', permissions: ['CASOS_VER', 'DASHBOARD_VER'] } })).id;
    ana = (await owner.user.create({ data: { username: 'ana.prueba', name: 'Ana Prueba' } })).id;
    beto = (await owner.user.create({ data: { username: 'beto.prueba', name: 'Beto Prueba' } })).id;
    await owner.membership.createMany({
      data: [
        { userId: ana, spaceId: 1, roleId: await systemRole(1, 'ADMIN') },
        { userId: ana, spaceId: 2, roleId: custom },
        { userId: beto, spaceId: 1, roleId: await systemRole(1, 'AGENT') },
        { userId: beto, spaceId: 2, roleId: await systemRole(2, 'AGENT'), active: false },
      ],
    });
  }, SLOW_MS);

  // The roles of the server go last: one with grants in a database cannot be dropped while it exists.
  afterAll(async () => {
    await Promise.all([owner, root].map((client) => client?.$disconnect()));
    await db?.drop();
    if (appRole) await dropTestRoles([appRole]);
  }, SLOW_MS);

  describe('the system roles', () => {
    const EVERY = ['the owner of the tables', 'the role of the API'] as const;
    const clientOf = (who: (typeof EVERY)[number]): PrismaClient => (who === 'the role of the API' ? root : owner);
    const changed = (id: number, name: string, space: number): string => `Un rol de sistema no se puede cambiar (rol ${id} "${name}", del espacio ${space}).`;
    const deleted = (id: number, name: string, space: number): string => `Un rol de sistema solo se borra con su espacio (rol ${id} "${name}", del espacio ${space}).`;

    it('are tried as two different roles of the database', async () => {
      const who = (client: PrismaClient) => client.$queryRaw<{ name: string }[]>`SELECT current_user::text AS name`.then(([row]) => row.name);
      expect(await who(root)).toBe(appRole);
      expect(await who(owner)).not.toBe(appRole);
    });

    it.each(EVERY)('refuse any change, made by %s', async (who) => {
      const client = clientOf(who);
      const admin = await systemRole(2, 'ADMIN');
      const before = await owner.spaceRole.findMany({ orderBy: { id: 'asc' } });

      for (const data of [
        { name: 'Jefe', nameKey: 'jefe' },
        { permissions: ['CASOS_VER' as const] },
        { systemKey: null },
        // Not even one that leaves it as it is: the trigger looks at the row, not at what changes.
        { name: 'Administrador' },
      ]) {
        await expectTriggerRefusal(client.spaceRole.update({ where: { id: admin }, data }), changed(admin, 'Administrador', 2));
      }
      await expectTriggerRefusal(client.spaceRole.updateMany({ where: { spaceId: 2, systemKey: 'AGENT' }, data: { name: 'Otro' } }), changed(await systemRole(2, 'AGENT'), 'Agente', 2));
      expect(await owner.spaceRole.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    });

    it.each(EVERY)('are not made of another role, by %s', async (who) => {
      await expectTriggerRefusal(clientOf(who).spaceRole.update({ where: { id: custom }, data: { systemKey: 'ADMIN' } }), changed(custom, 'Consulta', 2));
    });

    it.each(EVERY)('refuse a delete while their space is not deleted, even by %s', async (who) => {
      const client = clientOf(who);
      // Nobody has the admin role of space 2: no foreign key keeps it, only the trigger.
      const admin = await systemRole(2, 'ADMIN');
      await expectTriggerRefusal(client.spaceRole.delete({ where: { id: admin } }), deleted(admin, 'Administrador', 2));

      await owner.space.update({ where: { id: 2 }, data: { status: 'SUSPENDED', suspendedAt: new Date() } });
      await expectTriggerRefusal(client.spaceRole.deleteMany({ where: { id: admin } }), deleted(admin, 'Administrador', 2));
      await owner.space.update({ where: { id: 2 }, data: { status: 'ACTIVE', suspendedAt: null } });
    });

    it.each(EVERY)('go with a space marked as deleted, by %s', async (who) => {
      const client = clientOf(who);
      const { id } = await owner.space.create({ data: { slug: 'espacio-borrado', name: 'Espacio Borrado', lastTicketNumber: 0 } });
      await new SpaceProvisioner(prisma).provision(id);
      await owner.space.update({ where: { id }, data: { deletedAt: new Date() } });

      // Still not a change: the purge deletes the rows as they are.
      const admin = await systemRole(id, 'ADMIN');
      await expectTriggerRefusal(client.spaceRole.update({ where: { id: admin }, data: { name: 'Otro' } }), changed(admin, 'Administrador', id));
      await expect(client.spaceRole.deleteMany({ where: { spaceId: id } })).resolves.toEqual({ count: 2 });
      await owner.slaPolicy.deleteMany({ where: { spaceId: id } });
      await owner.space.delete({ where: { id } });
    });

    it.each(EVERY)('leave a role of the team free to change and delete, by %s', async (who) => {
      const client = clientOf(who);
      const { id } = await client.spaceRole.create({ data: { spaceId: 2, name: 'Temporal', nameKey: 'temporal' } });

      await expect(client.spaceRole.update({ where: { id }, data: { name: 'Temporal 2', nameKey: 'temporal 2', permissions: ['IMPORTAR'] } })).resolves.toMatchObject({
        name: 'Temporal 2',
        permissions: ['IMPORTAR'],
        systemKey: null,
      });
      await expect(client.spaceRole.delete({ where: { id } })).resolves.toMatchObject({ id });
    });
  });

  describe('the memberships', () => {
    /** A foreign key refused the write, whatever the model says of it. */
    const ROLE_REFUSAL = { code: 'P2003', meta: expect.objectContaining({ constraint: 'Membership_roleId_spaceId_fkey' }) as unknown };

    it('have a role of their space, never of another, through the clients of the API too', async () => {
      const carla = (await owner.user.create({ data: { username: 'carla.prueba', name: 'Carla Prueba' } })).id;

      // The role of space 2, from space 1: the extension writes the space, the key finds no such role.
      await expect(failureOf(withSpace(1, () => prisma.membership.create({ data: { userId: carla, roleId: custom, spaceId: 1 } })))).resolves.toMatchObject(ROLE_REFUSAL);
      await expect(
        failureOf(withSpace(1, () => prisma.membership.update({ where: { userId_spaceId: { userId: ana, spaceId: 1 } }, data: { roleId: custom } }))),
      ).resolves.toMatchObject(ROLE_REFUSAL);

      await withSpace(2, () => prisma.membership.create({ data: { userId: carla, roleId: custom, spaceId: 2 } }));
      expect(await owner.membership.findMany({ where: { userId: carla } })).toMatchObject([{ spaceId: 2, roleId: custom, active: true, removedAt: null }]);
      await owner.user.delete({ where: { id: carla } });
      expect(await owner.membership.count({ where: { userId: carla } })).toBe(0);
    });

    it('are read and written by the space of the context, whoever they are of', async () => {
      const seen = await withSpace(2, () => prisma.membership.findMany({ include: { user: { select: { username: true } }, role: { select: { name: true } } }, orderBy: { userId: 'asc' } }));
      expect(seen.map(({ spaceId, user, role, active }) => [spaceId, user.username, role.name, active])).toEqual([
        [2, 'ana.prueba', 'Consulta', true],
        [2, 'beto.prueba', 'Agente', false],
      ]);

      // The one of another space, by its key: there is none.
      await expect(withSpace(2, () => prisma.membership.findUnique({ where: { userId_spaceId: { userId: ana, spaceId: 1 } } }))).resolves.toBeNull();
      await expect(
        failureOf(withSpace(2, () => prisma.membership.update({ where: { userId_spaceId: { userId: ana, spaceId: 1 } }, data: { active: false } }))),
      ).resolves.toMatchObject({ code: 'P2025' });
      expect(await owner.membership.count({ where: { userId: ana, active: true } })).toBe(2);
    });
  });

  // SESSION_USER, the query of the login and the guard (docs/multi-tenant.md 3.5). One call of Prisma, in a
  // batch of its own: the user, their memberships, and the role and the space of each.
  describe('the access of a user, before there is a space', () => {
    const anaAccess = () => ({
      id: ana,
      username: 'ana.prueba',
      name: expect.any(String) as unknown,
      active: true,
      isSuperadmin: false,
      tokenVersion: 0,
      memberships: [
        {
          active: true,
          removedAt: null,
          role: expect.objectContaining({ name: 'Administrador', systemKey: 'ADMIN', permissions: [] }) as unknown,
          space: expect.objectContaining({ id: 1, status: 'ACTIVE', deletedAt: null }) as unknown,
        },
        {
          active: true,
          removedAt: null,
          role: { id: custom, name: 'Consulta', systemKey: null, permissions: ['CASOS_VER', 'DASHBOARD_VER'] },
          space: { id: 2, slug: 'espacio-2', name: 'Espacio 2', status: 'ACTIVE', deletedAt: null },
        },
      ],
    });

    it('comes with forUser, for the id of a session, with its roles and spaces', async () => {
      const user = await forUser(ana, () => prisma.user.findUnique({ where: { id: ana }, select: SESSION_USER }));

      expect(user).toEqual(anaAccess());
      // What each role lets do: the system one from the code, the other from its row.
      expect(user!.memberships.map(({ role }) => rolePermissions(role))).toEqual([SYSTEM_PERMISSIONS.ADMIN, ['casos.ver', 'dashboard.ver']]);
    });

    it('comes with allSpaces, for a username, and a membership that is not in use lets nobody in', async () => {
      await expect(allSpaces(() => prisma.user.findUnique({ where: { username: 'ana.prueba' }, select: SESSION_USER }))).resolves.toEqual(anaAccess());

      const beto2 = await allSpaces(() => prisma.user.findUnique({ where: { username: 'beto.prueba' }, select: SESSION_USER }));
      expect(beto2?.memberships.map(({ space, active }) => [space.id, active])).toEqual([
        [1, true],
        [2, false],
      ]);
      expect((await spaceAccess(prisma, beto2!))?.space?.id).toBe(1);
      await expect(spaceAccess(prisma, { ...beto2!, memberships: beto2!.memberships.slice(1) })).resolves.toBeNull();
    });

    it('is only that of the user of forUser, whatever is asked', async () => {
      await forUser(ana, async () => {
        await expect(prisma.user.findUnique({ where: { id: beto }, select: SESSION_USER })).resolves.toBeNull();
        await expect(prisma.user.findUnique({ where: { username: 'beto.prueba' } })).resolves.toBeNull();
        expect((await prisma.user.findMany({ where: { OR: [{ id: beto }, { active: true }] }, select: { id: true } })).map(({ id }) => id)).toEqual([ana]);
        expect(await prisma.user.count()).toBe(1);

        await expect(prisma.membership.findUnique({ where: { userId_spaceId: { userId: beto, spaceId: 1 } } })).resolves.toBeNull();
        const own = await prisma.membership.findMany({ include: { space: { select: { slug: true } } }, orderBy: { spaceId: 'asc' } });
        expect(own.map(({ userId, space }) => [userId, space.slug])).toEqual([
          [ana, 'espacio-1'],
          [ana, 'espacio-2'],
        ]);
      });
    });

    it('is never written there', async () => {
      const before = await owner.membership.findMany({ orderBy: [{ userId: 'asc' }, { spaceId: 'asc' }] });

      await expect(forUser(ana, () => prisma.user.update({ where: { id: ana }, data: { isSuperadmin: true } }))).rejects.toThrow('forUser es solo de lectura');
      await expect(forUser(ana, () => prisma.membership.updateMany({ data: { active: false } }))).rejects.toThrow('forUser es solo de lectura');
      await expect(allSpaces(() => prisma.membership.updateMany({ data: { active: false } }))).rejects.toThrow('allSpaces es solo de lectura');
      expect(await owner.membership.findMany({ orderBy: [{ userId: 'asc' }, { spaceId: 'asc' }] })).toEqual(before);
      expect(await owner.user.count({ where: { isSuperadmin: true } })).toBe(0);
    });
  });

  it('gives a space the two system roles once, and leaves the ones it has and the other roles as they are', async () => {
    const provisioner = new SpaceProvisioner(prisma);
    const { id } = await owner.space.create({ data: { slug: 'espacio-nuevo', name: 'Espacio Nuevo', lastTicketNumber: 0 } });
    const roles = () => owner.spaceRole.findMany({ orderBy: [{ spaceId: 'asc' }, { id: 'asc' }] });
    const before = await roles();

    await provisioner.provision(id);
    const after = await roles();
    expect(after.filter((role) => role.spaceId !== id)).toEqual(before);
    expect(after.filter((role) => role.spaceId === id)).toEqual([
      { id: expect.any(Number) as unknown, spaceId: id, name: 'Administrador', nameKey: 'administrador', systemKey: 'ADMIN', permissions: [] },
      { id: expect.any(Number) as unknown, spaceId: id, name: 'Agente', nameKey: 'agente', systemKey: 'AGENT', permissions: [] },
    ]);

    // On every start of the API.
    await provisioner.provisionAll();
    expect(await roles()).toEqual(after);
  });
});
