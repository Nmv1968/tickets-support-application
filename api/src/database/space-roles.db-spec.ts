import { PrismaClient } from '@prisma/client';
import type { Permission, Prisma, SystemRole } from '@prisma/client';
import { AdminSpacesService } from '../admin/admin-spaces.service';
import { PasswordLimit } from '../admin/password-limit';
import { SpacePurge } from '../admin/space-purge.service';
import { AdminUsersService } from '../admin/admin-users.service';
import { AuditService } from '../audit/audit.service';
import { requestSpace, sessionUser } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { permissionKey } from '../common/permissions';
import type { PermissionKey } from '../common/permissions';
import type { TokenPayload } from '../common/session-token';
import { inRequest, inSpace, superadminSession, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import { lockEdit } from '../spaces/edit-lock';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { MAX_ROLES, RolesService } from '../users/roles.service';
import { UsersService } from '../users/users.service';
import { SCHEMA, createTestDatabase, describeDatabase, expectTriggerRefusal, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The roles a team makes (docs/multi-tenant.md 4 and phase 4) on a real PostgreSQL, through the role the API
// connects as: what the policies let it write, the name that is taken once in each space, and above all the order
// of what happens at once. A role that is deleted or that loses a permission waits for whatever rests on it, and
// whatever comes after sees it as it is (`lockRoles`, users/managers.ts). What each route answers, case by case,
// is in roles.controller.spec.ts. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

type Tx = Prisma.TransactionClient;
type Session = AuthUser & TokenPayload;

describeDatabase(__filename, 'the roles of a space', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and reads past any filter. */
  let owner: PrismaClient;
  /** The API: its role of the database, and TenantPrisma over it. */
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let roles: RolesService;
  let users: UsersService;
  let spaces: AdminSpacesService;
  let accounts: AdminUsersService;
  let raiz: Session;
  /** The space of each test, with its administrator. */
  let spaceId: number;
  let jefa: Session;
  let made = 0;

  beforeAll(async () => {
    db = await createTestDatabase('spaceroles');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    root = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    const events = new EventsService();
    const audit = new AuditService(prisma);
    roles = new RolesService(prisma, events, audit);
    users = new UsersService(prisma, events, audit);
    spaces = new AdminSpacesService(prisma, new SpaceProvisioner(prisma), events, audit, { start: () => undefined } as unknown as SpacePurge);
    accounts = new AdminUsersService(prisma, events, audit, new PasswordLimit());
    const { id } = await owner.user.create({ data: { username: 'raiz', name: 'Raíz', isSuperadmin: true, passwordHash: 'x' } });
    raiz = superadminSession({ id, username: 'raiz' });
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([owner, root].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  beforeEach(async () => {
    spaceId = (await asRoot(() => spaces.create({ slug: `equipo-${++made}`, name: `Equipo ${made}` }, raiz))).id;
    jefa = await member(await systemRole('ADMIN'));
  });

  const asRoot = <T>(work: () => Promise<T>): Promise<T> =>
    inSpace(null, work, { userId: raiz.id, superadmin: true, actor: { id: raiz.id, username: raiz.username, asSuperadmin: true }, ip: '198.51.100.7' });
  /** A request of `me` in the space of the test, or in `space`. */
  const as = <T>(me: Session, work: () => Promise<T>, space = spaceId): Promise<T> => inSpace(space, work, { ...requestSpace(me), spaceId: space });

  const systemRole = async (systemKey: SystemRole, space = spaceId): Promise<number> =>
    (await owner.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId: space, systemKey } } })).id;
  /** A role of the space of the test straight in the database. */
  const newRole = async (...permissions: Permission[]): Promise<number> => {
    const name = `Rol ${++made}`;
    return (await owner.spaceRole.create({ data: { spaceId, name, nameKey: name.toLowerCase(), permissions } })).id;
  };
  /** Somebody who can log in, with the role `roleId` in the space of the test, and their session. */
  const member = async (roleId: number, removedAt: Date | null = null): Promise<Session> => {
    const username = `persona.${++made}`;
    const { id } = await owner.user.create({ data: { username, name: 'Persona', passwordHash: 'x' } });
    await owner.membership.create({ data: { userId: id, spaceId, roleId, removedAt } });
    const { name, systemKey, permissions } = await owner.spaceRole.findUniqueOrThrow({ where: { id: roleId } });
    return { ...testUser({ id, username, role: systemKey, spaceRole: { id: roleId, name, systemKey }, permissions: permissions.map(permissionKey) }), sub: id, ver: 0 };
  };
  const roleIdOf = async ({ id }: Session): Promise<number> => (await owner.membership.findUniqueOrThrow({ where: { userId_spaceId: { userId: id, spaceId } } })).roleId;
  const storedRole = (id: number) => owner.spaceRole.findUnique({ where: { id }, select: { name: true, permissions: true } });

  const create = (name: string, permissions: PermissionKey[], me = jefa) => as(me, () => roles.create({ name, permissions }, me));
  const update = (id: number, changes: { name?: string; permissions?: PermissionKey[] }, me = jefa) => as(me, () => roles.update(id, changes, me));
  const remove = (id: number, me = jefa) => as(me, () => roles.remove(id, me));
  const give = (to: Session, roleId: number, me = jefa) => as(me, () => users.update(to.id, { roleId }, me, me));
  const makeUser = (username: string, roleId: number, me = jefa) => as(me, () => users.create({ username, name: 'Nueva', password: 'clave-de-prueba', roleId }, me, me));

  /** The rows of the audit that `work` leaves in the space of the test. */
  const audited = async (work: () => Promise<unknown>) => {
    const last = await owner.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
    await work();
    return owner.auditLog.findMany({
      where: { id: { gt: last?.id ?? 0 }, spaceId },
      orderBy: { id: 'asc' },
      select: { action: true, actorUserId: true, targetType: true, targetId: true, details: true },
    });
  };

  /** Waits until `count` connections of the test database wait for a lock. */
  const untilWaiting = async (count: number): Promise<void> => {
    for (const deadline = Date.now() + 4_000; Date.now() < deadline; ) {
      const [{ waiting }] = await owner.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (waiting >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`There were never ${count} connections waiting for a lock`);
  };
  /** Starts each of `works` once the one before waits for what `lock` holds, then lets them go, and answers how each one ended. */
  const inOrder = async (lock: (tx: Tx) => Promise<unknown>, ...works: (() => Promise<unknown>)[]): Promise<PromiseSettledResult<unknown>[]> => {
    const ended: Promise<PromiseSettledResult<unknown>>[] = [];
    await owner.$transaction(
      async (tx) => {
        await lock(tx);
        for (const work of works) {
          ended.push(Promise.allSettled([work()]).then(([result]) => result));
          await untilWaiting(ended.length);
        }
      },
      { timeout: 30_000 },
    );
    return Promise.all(ended);
  };
  /** The lock of the edits of a role of the space, as whoever changes it takes it. */
  const holding = (roleId: number) => (tx: Tx) => lockEdit(tx, 'role', spaceId, roleId);
  const refused = (status: number, message: string): object => ({ status: 'rejected', reason: { status, message } });
  const DONE = { status: 'fulfilled' };

  it('are made, changed and deleted by the role of the API, each with its row of the audit', async () => {
    let id = 0;
    const rows = await audited(async () => {
      ({ id } = await create('Mesa de ayuda', ['casos.ver', 'casos.editar']));
      expect(await update(id, { name: 'Mesa', permissions: ['casos.ver', 'exportar'] })).toEqual({ id, name: 'Mesa', systemKey: null, permissions: ['casos.ver', 'exportar'] });
      expect(await owner.spaceRole.findUniqueOrThrow({ where: { id } })).toMatchObject({ spaceId, name: 'Mesa', nameKey: 'mesa', permissions: ['CASOS_VER', 'EXPORTAR'] });
      await remove(id);
    });

    expect(await storedRole(id)).toBeNull();
    const by = { actorUserId: jefa.id, targetType: 'role', targetId: String(id) };
    expect(rows).toEqual([
      { ...by, action: 'roles.created', details: { name: 'Mesa de ayuda', permissions: ['casos.ver', 'casos.editar'] } },
      { ...by, action: 'roles.updated', details: { name: 'Mesa de ayuda', before: { name: 'Mesa de ayuda' }, after: { name: 'Mesa' }, granted: ['exportar'], revoked: ['casos.editar'] } },
      { ...by, action: 'roles.deleted', details: { name: 'Mesa', permissions: ['casos.ver', 'exportar'] } },
    ]);
  });

  it('have each name once in a space, however it is written, and are of their space alone', async () => {
    const { id } = await create('Recepción', ['casos.ver']);

    await expect(create(' RECEPCION ', ['casos.ver'])).rejects.toMatchObject({ status: 409, message: 'Ya existe un rol con ese nombre' });
    // The same two at once, with nothing to see when each one starts.
    const results = await Promise.allSettled([create('Campo', ['casos.ver']), create('cámpo', ['casos.ver'])]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(({ status }) => status === 'rejected')).toMatchObject(refused(409, 'Ya existe un rol con ese nombre'));

    const here = spaceId;
    spaceId = (await asRoot(() => spaces.create({ slug: `equipo-${++made}`, name: 'Otro equipo' }, raiz))).id;
    const otra = await member(await systemRole('ADMIN'));
    expect((await as(otra, () => roles.list())).map(({ name }) => name)).toEqual(['Administrador', 'Agente']);
    expect((await create('Recepción', ['casos.ver'], otra)).id).not.toBe(id);
    await expect(update(id, { name: 'Robado' }, otra)).rejects.toMatchObject({ status: 404 });
    await expect(remove(id, otra)).rejects.toMatchObject({ status: 404 });
    await expect(makeUser('colada', id, otra)).rejects.toMatchObject({ status: 400, message: 'El rol no existe' });
    expect(await owner.spaceRole.findUniqueOrThrow({ where: { id } })).toMatchObject({ name: 'Recepción', spaceId: here });
  });

  it('are as many as a space may have, also when two make the last one at once', async () => {
    await owner.spaceRole.createMany({
      data: Array.from({ length: MAX_ROLES - 3 }, (_, index) => ({ spaceId, name: `Relleno ${index}`, nameKey: `relleno ${index}`, permissions: ['CASOS_VER' as const] })),
    });

    const results = await Promise.allSettled([create('Uno', ['casos.ver']), create('Otro', ['casos.ver'])]);

    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(({ status }) => status === 'rejected')).toMatchObject(refused(409, 'Ya hay 50 roles, que es el máximo. Elimina uno que nadie tenga para crear otro.'));
    expect(await owner.spaceRole.count({ where: { spaceId } })).toBe(MAX_ROLES);
  });

  it('are not the system ones, which the database keeps as they are too', async () => {
    const id = await systemRole('AGENT');

    for (const work of [() => update(id, { permissions: ['casos.ver'] }), () => remove(id)]) await expect(work()).rejects.toMatchObject({ status: 409 });

    await expectTriggerRefusal(
      as(jefa, () => prisma.spaceRole.update({ where: { id }, data: { permissions: ['CASOS_VER'] } })),
      `Un rol de sistema no se puede cambiar (rol ${id} "Agente", del espacio ${spaceId}).`,
    );
  });

  it('leave who was taken out of the space as an agent when they are deleted, still out of it', async () => {
    const id = await newRole('CASOS_VER');
    const gone = await member(id, new Date('2026-12-01T10:00:00Z'));

    await remove(id);

    expect(await storedRole(id)).toBeNull();
    expect(await owner.membership.findUniqueOrThrow({ where: { userId_spaceId: { userId: gone.id, spaceId } } })).toMatchObject({
      roleId: await systemRole('AGENT'),
      removedAt: new Date('2026-12-01T10:00:00Z'),
    });
  });

  // Prisma reads the memberships of a session first, and their roles in another statement.
  describe('deleted while a request reads who makes it', () => {
    /** What a request in the default space finds of who is there, and in the space of the test with the role `roleId`, when that role goes between the two. */
    const readsMeanwhile = async (roleId: number, removedAt: Date | null): Promise<unknown> => {
      const ana = await member(roleId, removedAt);
      await owner.membership.create({ data: { userId: ana.id, spaceId: 1, roleId: await systemRole('AGENT', 1) } });
      const agent = await systemRole('AGENT');
      let reading!: Promise<PromiseSettledResult<unknown>[]>;
      await owner.$transaction(
        async (tx) => {
          await tx.$executeRaw`LOCK TABLE "SpaceRole" IN ACCESS EXCLUSIVE MODE`;
          reading = Promise.allSettled([inRequest(() => sessionUser(prisma, ana, 'espacio-1'))]);
          await untilWaiting(1);
          await tx.membership.updateMany({ where: { roleId }, data: { roleId: agent } });
          await tx.spaceRole.delete({ where: { id: roleId } });
        },
        { timeout: 30_000 },
      );
      return (await reading)[0];
    };
    const works = { status: 'fulfilled', value: { space: { id: 1 }, role: 'AGENT' } };

    it('lets who was taken out of the space with it go on in the others', async () => {
      expect(await readsMeanwhile(await newRole('CASOS_VER'), new Date('2026-12-01T10:00:00Z'))).toMatchObject(works);
    });

    it('reads once more who had it until that moment, and has another one now', async () => {
      expect(await readsMeanwhile(await newRole('CASOS_VER'), null)).toMatchObject(works);
    });
  });

  // Every way to give somebody a role: in Configuración > Usuarios, and in the console.
  describe('given and deleted at the same moment', () => {
    const username = () => `nueva.${made}`;
    const WAYS: [string, (roleId: number, to: Session) => Promise<unknown>][] = [
      ['an edit of a user', (roleId, to) => give(to, roleId)],
      ['a new user', (roleId) => makeUser(username(), roleId)],
      ['a member put in from the console', (roleId, to) => asRoot(() => spaces.putMember(spaceId, to.id, roleId, raiz))],
      ['a user made in the console', (roleId) => asRoot(() => accounts.create({ username: username(), name: 'Nueva', password: 'clave-de-prueba', membership: { spaceId, roleId } }, raiz))],
    ];

    it.each(WAYS)('are deleted, and nobody is given what is no longer there: %s', async (_way, assign) => {
      const id = await newRole('CASOS_VER');
      const ana = await member(await systemRole('AGENT'));

      const [removal, assignment] = await inOrder(holding(id), () => remove(id), () => assign(id, ana));

      expect(removal).toMatchObject(DONE);
      expect(assignment).toMatchObject(refused(400, 'El rol no existe'));
      expect(await storedRole(id)).toBeNull();
      expect(await roleIdOf(ana)).toBe(await systemRole('AGENT'));
      expect(await owner.user.count({ where: { username: username() } })).toBe(0);
    });

    it.each(WAYS)('stay, and the deletion says that somebody has them: %s', async (_way, assign) => {
      const id = await newRole('CASOS_VER');
      const ana = await member(await systemRole('AGENT'));

      const [assignment, removal] = await inOrder(holding(id), () => assign(id, ana), () => remove(id));

      expect(assignment).toMatchObject(DONE);
      expect(removal).toMatchObject(refused(409, expect.stringContaining('1 usuario tiene el rol') as string));
      expect(await owner.membership.count({ where: { roleId: id } })).toBe(1);
    });

    // Nothing holds them: whoever gets there first. Never a role that is not there, nor an error of the database.
    it('end one way or the other, whoever gets there first', async () => {
      for (let round = 0; round < 12; round++) {
        const id = await newRole('CASOS_VER');
        const ana = await member(await systemRole('AGENT'));

        const [assignment, removal] = await Promise.allSettled(round % 2 ? [give(ana, id), remove(id)] : [give(ana, id), new Promise((done) => setTimeout(done, round)).then(() => remove(id))]);

        const given = assignment.status === 'fulfilled';
        if (given) {
          expect(removal).toMatchObject(refused(409, expect.stringContaining('1 usuario tiene el rol') as string));
        } else {
          expect(assignment).toMatchObject(refused(400, 'El rol no existe'));
          expect(removal).toMatchObject(DONE);
        }
        expect(await roleIdOf(ana)).toBe(given ? id : await systemRole('AGENT'));
        expect((await storedRole(id)) !== null).toBe(given);
      }
    });
  });

  // `stillManages` reads what the role lets do: what it rests on does not go away before it is done.
  describe('that stop managing the users while somebody with them does', () => {
    const NO_PERMISSION = 'No tienes permiso para hacer esto en este espacio.';
    const takeAway = (roleId: number) => () => update(roleId, { permissions: ['casos.ver'] });
    let managers: number;
    let coordina: Session;
    beforeEach(async () => {
      managers = await newRole('CASOS_VER', 'USUARIOS_GESTIONAR');
      coordina = await member(managers);
    });

    it.each<[string, (viewers: number, ana: Session) => Promise<unknown>]>([
      ['makes a user', (viewers) => makeUser(`tarde.${coordina.id}`, viewers, coordina)],
      ['gives another role', (viewers, ana) => give(ana, viewers, coordina)],
      ['gives another password', (_viewers, ana) => as(coordina, () => users.update(ana.id, { password: 'la-de-quien-sale' }, coordina, coordina))],
      ['takes a user out', (_viewers, ana) => as(coordina, () => users.removeMembership(ana.id, coordina, coordina))],
      ['makes a role', () => create(`Tarde ${coordina.id}`, ['casos.ver'], coordina)],
      ['changes a role', (viewers) => update(viewers, { name: `Tarde ${viewers}` }, coordina)],
      ['deletes a role', (viewers) => remove(viewers, coordina)],
    ])('leave nothing done after they lost the permission: %s', async (_what, work) => {
      const viewers = await newRole('CASOS_VER');
      const ana = await member(await newRole('CASOS_VER'));
      const before = [await owner.user.findUniqueOrThrow({ where: { id: ana.id } }), await roleIdOf(ana), await storedRole(viewers), await owner.membership.count({ where: { spaceId, removedAt: null } })];
      const count = await owner.spaceRole.count({ where: { spaceId } });

      const rows = await audited(async () => {
        const [edit, late] = await inOrder(holding(managers), takeAway(managers), () => work(viewers, ana));
        expect(edit).toMatchObject(DONE);
        expect(late).toMatchObject(refused(403, NO_PERMISSION));
      });

      expect(rows.map(({ action }) => action)).toEqual(['roles.updated']);
      expect([await owner.user.findUniqueOrThrow({ where: { id: ana.id } }), await roleIdOf(ana), await storedRole(viewers), await owner.membership.count({ where: { spaceId, removedAt: null } })]).toEqual(before);
      expect(await owner.spaceRole.count({ where: { spaceId } })).toBe(count);
    });

    it('wait for what had begun with it', async () => {
      const viewers = await newRole('CASOS_VER');
      const name = `a-tiempo.${coordina.id}`;

      const rows = await audited(async () => {
        // Somebody else is taking the username, and in the end does not: the new user waits to be written, checked already.
        const undone = new Error('undone');
        const ended: Promise<PromiseSettledResult<unknown>[]>[] = [];
        await owner
          .$transaction(
            async (tx) => {
              await tx.user.create({ data: { username: name, name: 'Otra' } });
              ended.push(Promise.allSettled([makeUser(name, viewers, coordina)]));
              await untilWaiting(1);
              ended.push(Promise.allSettled([takeAway(managers)()]));
              await untilWaiting(2);
              throw undone;
            },
            { timeout: 30_000 },
          )
          .catch((error: unknown) => expect(error).toBe(undone));
        for (const [result] of await Promise.all(ended)) expect(result).toMatchObject(DONE);
      });

      expect(rows.map(({ action }) => action)).toEqual(['users.created', 'roles.updated']);
    });
  });

  // docs/multi-tenant.md 4: nobody gives away what they do not have, by the time they give it.
  it('are given by who manages the users as they are by then: not once they let do more than theirs', async () => {
    const coordina = await member(await newRole('CASOS_VER', 'USUARIOS_GESTIONAR'));
    const viewers = await newRole('CASOS_VER');
    const ana = await member(await newRole('CASOS_VER'));

    const [edit, late] = await inOrder(holding(viewers), () => update(viewers, { permissions: ['casos.ver', 'config.ia'] }), () => give(ana, viewers, coordina));

    expect(edit).toMatchObject(DONE);
    expect(late).toMatchObject(refused(403, 'No puedes dar a alguien un rol con permisos que tú no tienes.'));
    expect(await roleIdOf(ana)).not.toBe(viewers);
  });

  it('let two who give them to each other at once finish, and an edit of both roles in between', async () => {
    const [one, two] = [await newRole('CASOS_VER', 'USUARIOS_GESTIONAR'), await newRole('CASOS_VER', 'USUARIOS_GESTIONAR', 'EXPORTAR')];
    const [ana, beto] = [await member(one), await member(one)];

    for (let round = 0; round < 6; round++) {
      const works = [give(ana, round % 2 ? one : two), give(beto, round % 2 ? one : two), update(one, { name: `Uno ${round}` }), update(two, { name: `Dos ${round}` }), give(ana, round % 2 ? two : one)];
      for (const result of await Promise.allSettled(works)) expect(result).toMatchObject(DONE);
    }
  });
});
