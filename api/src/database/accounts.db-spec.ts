import { Logger } from '@nestjs/common';
import { PrismaClient, SystemRole } from '@prisma/client';
import { compareSync, hashSync } from 'bcryptjs';
import { AlertService } from '../alerts/alert.service';
import type { AlertWebhook } from '../alerts/alert-webhook';
import { AuditService } from '../audit/audit.service';
import { ADMIN_ONLY_MESSAGE, requestSpace } from '../common/auth';
import type { AuthUser } from '../common/auth';
import type { TokenPayload } from '../common/session-token';
import { inSpace, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import { IN_USE_SETTING, SeedService } from '../seed.service';
import { withSpace } from '../spaces/space-context';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { otherSpacesOf } from '../users/accounts';
import { ADMINS_LOCK, workingSpaceAdmin } from '../users/admins';
import { UsersService } from '../users/users.service';
import type { CreateUserDto, UpdateUserDto, UserDto } from '../users/users.service';
import { SCHEMA, createTestDatabase, describeDatabase, newCase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The users and the seed (docs/multi-tenant.md 6.1 and phase 1D) on a real PostgreSQL, through the role
// the API connects as: a user made together with its membership, two administrators who take each other
// away at the same moment, the spaces a user is in seen from one of them, and the start-up over the
// accounts of two spaces. What each of them answers, case by case, is in users.controller.spec.ts and
// seed.service.spec.ts. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

/** The password every account of these tests has, hashed the fast way. */
const PASSWORD_HASH = hashSync('clave-de-prueba', 4);

describeDatabase(__filename, 'the users and the seed', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and reads past any filter. */
  let owner: PrismaClient;
  /** The API: its role of the database, and TenantPrisma over it. */
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let users: UsersService;
  let events: EventsService;
  let audit: AuditService;

  beforeAll(async () => {
    db = await createTestDatabase('accounts');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);

    owner = new PrismaClient({ datasourceUrl: db.url });
    root = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    events = new EventsService();
    audit = new AuditService(prisma);
    users = new UsersService(prisma, events, audit);

    await owner.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    await owner.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
    await new SpaceProvisioner(prisma).provision(2);
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([owner, root].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  const saved = { ...process.env };
  let error: jest.SpyInstance;
  beforeEach(async () => {
    Object.assign(process.env, { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'clave-admin', ADMIN_NAME: 'Administradora' });
    Object.assign(process.env, { MCP_USERNAME: 'claude', MCP_PASSWORD: 'clave-asistente', MCP_NAME: 'Asistente' });
    for (const level of ['log', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await owner.membership.deleteMany();
    await owner.user.deleteMany();
  });
  afterEach(async () => {
    // The rows written after the answer (`recordDetached`), before the next test looks for its own.
    await audit.onApplicationShutdown();
    process.env = { ...saved };
    jest.restoreAllMocks();
  });

  /** The id of the system role `systemKey` of a space. */
  const systemRole = async (spaceId: number, systemKey: SystemRole): Promise<number> =>
    (await owner.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey } } })).id;

  /** Makes a user who can log in, with a membership of each space of `spaces`, and answers their id. */
  async function person(
    username: string,
    spaces: { [spaceId: number]: SystemRole },
    user: { active?: boolean; isSuperadmin?: boolean; isAssistant?: boolean } = {},
  ): Promise<number> {
    const { id } = await owner.user.create({ data: { username, name: username, passwordHash: PASSWORD_HASH, ...user } });
    for (const [spaceId, key] of Object.entries(spaces)) {
      await owner.membership.create({ data: { userId: id, spaceId: Number(spaceId), roleId: await systemRole(Number(spaceId), key) } });
    }
    return id;
  }

  /** What the database has of a user: the account, the version of its sessions, and the role and the state in each space. */
  async function stored(username: string) {
    const { tokenVersion, ...account } = await owner.user.findUniqueOrThrow({
      where: { username },
      select: {
        name: true,
        active: true,
        isSuperadmin: true,
        isAssistant: true,
        tokenVersion: true,
        passwordHash: true,
        memberships: { orderBy: { spaceId: 'asc' }, select: { spaceId: true, active: true, removedAt: true, role: { select: { systemKey: true } } } },
      },
    });
    return { ...account, sessions: tokenVersion };
  }

  /** Somebody who manages the users of a space. */
  const manager = (id: number, overrides: Partial<AuthUser> = {}): AuthUser => testUser({ id, ...overrides });

  /** An administrator of the space `spaceId`, made for the test. */
  const adminOf = async (spaceId: number, username = `jefa.${spaceId}`): Promise<AuthUser> => manager(await person(username, { [spaceId]: 'ADMIN' }), { username });

  /** A superadmin who is in no space, made for the test. */
  const superadmin = async (username = 'raiz.prueba'): Promise<AuthUser> =>
    manager(await person(username, {}, { isSuperadmin: true }), { username, superadmin: true, viaSuperadmin: true });

  /** The session of `me`, from before anything ended it. */
  const sessionOf = (me: AuthUser): TokenPayload => ({ sub: me.id, ver: 0 });

  /** Makes a user from the space `spaceId`, as a request of `me`: the audit says who did it. */
  const create = (spaceId: number, dto: CreateUserDto, me: AuthUser) => inSpace(spaceId, () => users.create(dto, me, sessionOf(me)), { ...requestSpace(me), spaceId });

  /** Edits the user `id` from the space `spaceId`, as a request of `me`. */
  const edit = (spaceId: number, id: number, changes: UpdateUserDto, me: AuthUser) =>
    inSpace(spaceId, () => users.update(id, changes, me, sessionOf(me)), { ...requestSpace(me), spaceId });

  describe('a new user', () => {
    it('is made with its membership, with the next id of the sequence, by the role of the API', async () => {
      const ana = await adminOf(2);

      const made = await create(2, { username: 'Luis.Prueba', name: 'Luis', password: 'secreto1' }, ana);

      expect(made).toMatchObject({ id: ana.id + 1, username: 'luis.prueba', active: true, canLogin: true, superadmin: false, role: 'AGENT' });
      expect(await stored('luis.prueba')).toMatchObject({
        isSuperadmin: false,
        isAssistant: false,
        memberships: [{ spaceId: 2, active: true, removedAt: null, role: { systemKey: 'AGENT' } }],
      });
      // The sequence goes on from it: whoever is made without naming an id, as the owner does here, takes the next one.
      expect(await person('marta.prueba', {})).toBe(ana.id + 2);
    });

    it('is none when two take the same username at once but the first one: the other is told, and nothing is left of it', async () => {
      const asked = { username: 'luis.prueba', name: 'Luis', password: 'secreto1' };
      const admins = [await adminOf(1), await adminOf(2)];
      const results = await Promise.allSettled(admins.map((me, index) => create(index + 1, asked, me)));

      const refused = results.filter((result) => result.status === 'rejected').map(({ reason }) => (reason as Error).message);
      expect(refused).toEqual(['Ya existe un usuario con ese nombre de usuario']);
      // With the two who asked.
      expect(await owner.user.count()).toBe(3);
      expect(await owner.membership.count()).toBe(3);
    });

    it('is none with a role of another space', async () => {
      const roleId = await systemRole(1, 'ADMIN');
      const me = await adminOf(2);

      await expect(create(2, { username: 'luis.prueba', name: 'Luis', password: 'secreto1', roleId }, me)).rejects.toThrow('El rol no existe');

      expect(await owner.user.count({ where: { username: 'luis.prueba' } })).toBe(0);
    });
  });

  /** Takes the user `id` out of the space `spaceId`, as a request of `me`. */
  const takeOut = (spaceId: number, id: number, me: AuthUser) =>
    inSpace(spaceId, () => users.removeMembership(id, me, sessionOf(me)), { ...requestSpace(me), spaceId });

  describe('a user taken out of a space', () => {
    it('goes on in the others, with their row there marked, by the role of the API', async () => {
      const ana = await person('ana.prueba', { 1: 'AGENT', 2: 'AGENT' });

      await takeOut(2, ana, await adminOf(2));

      expect(await stored('ana.prueba')).toMatchObject({
        active: true,
        sessions: 0,
        memberships: [
          { spaceId: 1, active: true, removedAt: null },
          { spaceId: 2, active: true, removedAt: expect.any(Date) as Date, role: { systemKey: 'AGENT' } },
        ],
      });
    });

    it('is not one of another space', async () => {
      const ana = await person('ana.prueba', { 1: 'AGENT' });
      const me = await adminOf(2);

      await expect(takeOut(2, ana, me)).rejects.toMatchObject({ code: 'P2025' });

      expect((await stored('ana.prueba')).memberships).toMatchObject([{ spaceId: 1, removedAt: null }]);
    });
  });

  describe('the spaces a user is in, seen from one of them', () => {
    it('are counted whatever their state there is, though the models only show the one of the context', async () => {
      const ana = await person('ana.prueba', { 1: 'ADMIN', 2: 'AGENT' });
      const beto = await person('beto.prueba', { 1: 'AGENT' });
      const count = (userId: number, spaceId: number): Promise<number> => withSpace(spaceId, () => prisma.tenantTransaction((tx) => otherSpacesOf(tx, userId, spaceId)));

      expect(await withSpace(1, () => prisma.membership.count({ where: { userId: ana } }))).toBe(1);
      expect([await count(ana, 1), await count(ana, 2)]).toEqual([1, 1]);
      expect([await count(beto, 1), await count(beto, 2)]).toEqual([0, 1]);

      await owner.membership.updateMany({ where: { userId: ana, spaceId: 2 }, data: { active: false, removedAt: new Date() } });
      expect(await count(ana, 1)).toBe(1);
    });

    it('keep the administrators of one of them from their password, and not from their role there', async () => {
      const admin = await person('jefa.prueba', { 2: 'ADMIN' });
      const ana = await person('ana.prueba', { 1: 'ADMIN', 2: 'AGENT' });
      const me = manager(admin);

      await expect(edit(2, ana, { password: 'secreto2' }, me)).rejects.toThrow('Solo un superadministrador puede cambiar esta cuenta.');
      expect((await stored('ana.prueba')).passwordHash).toBe(PASSWORD_HASH);

      expect(await edit(2, ana, { roleId: await systemRole(2, 'ADMIN') }, me)).toMatchObject({ role: 'ADMIN' });
      expect(await edit(2, ana, { active: false }, me)).toMatchObject({ active: false });
      // In this space: in the other one everything is as it was, and so are the sessions, which are of the account.
      expect(await stored('ana.prueba')).toMatchObject({
        active: true,
        sessions: 0,
        memberships: [
          { spaceId: 1, active: true, role: { systemKey: 'ADMIN' } },
          { spaceId: 2, active: false, role: { systemKey: 'ADMIN' } },
        ],
      });

      // A superadmin may, and the table says who is one: not the request.
      await expect(edit(2, ana, { password: 'secreto2' }, manager(admin, { superadmin: true }))).rejects.toThrow('Solo un superadministrador puede cambiar esta cuenta.');
      await expect(edit(2, ana, { password: 'secreto2' }, await superadmin())).resolves.toBeDefined();
      expect((await stored('ana.prueba')).sessions).toBe(1);
    });

    // The list offers nobody's name nor password to who the edit would refuse (Configuración > Usuarios).
    it('say in the list whose account is closed to an administrator of one of them, in any state there, and open to a superadmin', async () => {
      const jefa = await person('jefa.prueba', { 2: 'ADMIN' });
      for (const [username, spaces] of [['ana.prueba', { 1: 'AGENT', 2: 'AGENT' }], ['beto.prueba', { 2: 'AGENT' }], ['carla.prueba', { 1: 'AGENT', 2: 'AGENT' }]] as const) await person(username, spaces);
      await owner.membership.updateMany({ where: { spaceId: 1, user: { username: 'carla.prueba' } }, data: { active: false, removedAt: new Date() } });
      await owner.user.update({ where: { username: 'ana.prueba' }, data: { active: false } });
      const list = async (me: AuthUser) =>
        ((await inSpace(2, () => users.list(me), { ...requestSpace(me), spaceId: 2 })) as UserDto[]).map(({ username, accountEditable, accountActive }) => [username, accountEditable, accountActive]);

      expect(await list(manager(jefa))).toEqual([
        ['beto.prueba', true, true],
        ['carla.prueba', false, true],
        ['jefa.prueba', true, true],
        ['ana.prueba', false, false],
      ]);
      expect((await list(await superadmin())).map(([, editable]) => editable)).toEqual([true, true, true, true]);
    });

    // Nobody sees the users of another space, so the form cannot say beforehand that the name is taken.
    it('keep a username taken in another space from a new user of this one', async () => {
      await person('luis.prueba', { 1: 'AGENT' });
      const me = await adminOf(2);

      await expect(create(2, { username: 'luis.prueba', name: 'Luis', password: 'secreto1' }, me)).rejects.toThrow('Ya existe un usuario con ese nombre de usuario');

      expect(await owner.membership.count({ where: { spaceId: 2, userId: { not: me.id } } })).toBe(0);
    });
  });

  describe('the last administrator of a space', () => {
    // Each edit, alone, leaves the other one. At the same moment, each would still see the other: the
    // lock puts one after the other. Several rounds, because a round may happen to run in order anyway.
    it('is left when two take each other away at the same moment', async () => {
      // The administrators of the other space do not count for this one.
      await person('otra.prueba', { 1: 'ADMIN' });
      for (let round = 1; round <= 9; round++) {
        const ids = [await person(`ana.${round}`, { 2: 'ADMIN' }), await person(`beto.${round}`, { 2: 'ADMIN' })];
        const changes = round % 3 === 1 ? { roleId: await systemRole(2, 'AGENT') } : { active: false };

        const results = await Promise.allSettled(
          ids.map((id, index) => (round % 3 ? edit(2, id, changes, manager(ids[1 - index])) : takeOut(2, id, manager(ids[1 - index])))),
        );

        // By the time of the second edit, who asks for it is no longer an administrator.
        const refused = results.filter((result) => result.status === 'rejected').map(({ reason }) => (reason as Error).message);
        expect(refused).toEqual([ADMIN_ONLY_MESSAGE]);
        expect(await owner.membership.count({ where: workingSpaceAdmin(2) })).toBe(1);
        await owner.membership.deleteMany({ where: { spaceId: 2 } });
      }
    });

    it('is left when two superadmins take one away each at the same moment', async () => {
      const visitors = [await superadmin('raiz.uno'), await superadmin('raiz.dos')];
      for (let round = 1; round <= 4; round++) {
        const ids = [await person(`carla.${round}`, { 2: 'ADMIN' }), await person(`dario.${round}`, { 2: 'ADMIN' })];
        const changes = round % 2 ? { roleId: await systemRole(2, 'AGENT') } : { active: false };

        const results = await Promise.allSettled(ids.map((id, index) => edit(2, id, changes, visitors[index])));

        const refused = results.filter((result) => result.status === 'rejected').map(({ reason }) => (reason as Error).message);
        expect(refused).toEqual(['Debe quedar al menos un administrador activo. Haz administrador a otra persona antes.']);
        expect(await owner.membership.count({ where: workingSpaceAdmin(2) })).toBe(1);
        await owner.membership.deleteMany({ where: { spaceId: 2 } });
      }
    });

    it('is looked for in one space at a time: the edits of another one do not wait', async () => {
      const ana = await person('ana.prueba', { 1: 'AGENT', 2: 'AGENT' });
      const visitor = await superadmin();
      const promote = async (spaceId: number) => edit(spaceId, ana, { roleId: await systemRole(spaceId, 'ADMIN') }, visitor);
      const pause = (ms: number): Promise<string> => new Promise((done) => setTimeout(() => done('waiting'), ms));

      const { sameSpace } = await owner.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMINS_LOCK}::int, 2::int)`;
        expect(await promote(1)).toMatchObject({ role: 'ADMIN' });
        const sameSpace = promote(2);
        expect(await Promise.race([sameSpace, pause(300)])).toBe('waiting');
        return { sameSpace };
      });

      expect(await sameSpace).toMatchObject({ role: 'ADMIN' });
    });
  });

  // The rows of the tests before stay: nobody deletes them, so each test looks at what it added.
  describe('the audit of the users', () => {
    const lastId = async (): Promise<bigint> => (await owner.auditLog.findFirst({ orderBy: { id: 'desc' } }))?.id ?? 0n;
    const since = (id: bigint) =>
      owner.auditLog.findMany({
        where: { id: { gt: id } },
        orderBy: { id: 'asc' },
        select: { spaceId: true, spaceSlug: true, actorUserId: true, actorUsername: true, asSuperadmin: true, action: true, targetType: true, targetId: true, details: true },
      });

    it('says who made a user and who changed them, in the space it was done from, without any password', async () => {
      const before = await lastId();
      const jefa = await adminOf(2);
      const visitor = await superadmin('visita');
      const [admin, agent] = await Promise.all((['ADMIN', 'AGENT'] as const).map((key) => systemRole(2, key)));

      const { id } = await create(2, { username: 'luis.prueba', name: 'Luis', password: 'secreto1' }, jefa);
      await edit(2, id, { name: 'Luis Prueba', password: 'secreto2', roleId: admin, active: false }, jefa);
      await edit(2, id, { active: true, name: 'Luis Prueba' }, visitor);

      const rows = await since(before);
      const by = (me: AuthUser) => ({ spaceId: 2, spaceSlug: 'espacio-2', actorUserId: me.id, actorUsername: me.username, asSuperadmin: me.viaSuperadmin, targetType: 'user', targetId: String(id) });
      const username = 'luis.prueba';
      expect(rows).toEqual([
        { ...by(jefa), action: 'users.created', details: { username, name: 'Luis', role: { id: agent, name: 'Agente' } } },
        { ...by(jefa), action: 'users.updated', details: { username, before: { name: 'Luis' }, after: { name: 'Luis Prueba' }, passwordReset: true } },
        { ...by(jefa), action: 'memberships.role_changed', details: { username, before: { id: agent, name: 'Agente' }, after: { id: admin, name: 'Administrador' } } },
        { ...by(jefa), action: 'memberships.deactivated', details: { username } },
        { ...by(visitor), action: 'memberships.reactivated', details: { username } },
      ]);
      expect(JSON.stringify(rows)).not.toMatch(/secreto|\$2/);
    });

    it('has nothing of a change that was undone, but the username that was taken: at once, the last administrator', async () => {
      const admins = [await adminOf(1), await adminOf(2)];
      const visitor = await superadmin();
      const before = await lastId();

      await Promise.allSettled(admins.map((me, index) => create(index + 1, { username: 'luis.prueba', name: 'Luis', password: 'secreto1' }, me)));
      await expect(edit(2, admins[1].id, { name: 'Otra', active: false }, visitor)).rejects.toThrow('Debe quedar al menos un administrador activo.');

      await audit.onApplicationShutdown();
      expect((await since(before)).map(({ action }) => action)).toEqual(['users.created', 'users.create_conflict']);
    });

    it('takes the change with it when its row cannot be written', async () => {
      const ana = await person('ana.prueba', { 2: 'AGENT' });
      const before = [await stored('ana.prueba'), await lastId()];
      const failing = new UsersService(prisma, events, { record: () => Promise.reject(new Error('sin auditoría')) } as unknown as AuditService);
      const me = await superadmin();
      const roleId = await systemRole(2, 'ADMIN');
      const asMe = <T>(work: () => Promise<T>) => inSpace(2, work, { ...requestSpace(me), spaceId: 2 });

      await expect(asMe(() => failing.create({ username: 'luis.prueba', name: 'Luis', password: 'secreto1' }, me, sessionOf(me)))).rejects.toThrow('sin auditoría');
      await expect(asMe(() => failing.update(ana, { password: 'secreto2', roleId }, me, sessionOf(me)))).rejects.toThrow('sin auditoría');

      expect([await stored('ana.prueba'), await lastId()]).toEqual(before);
      expect(await owner.user.count({ where: { username: 'luis.prueba' } })).toBe(0);
    });
  });

  describe('the start-up', () => {
    const start = (): Promise<void> => new SeedService(prisma, events, new SpaceProvisioner(prisma), new AuditService(prisma)).onApplicationBootstrap();

    // Each of these is the first start of an installation.
    beforeEach(() => owner.instanceSetting.deleteMany({ where: { key: IN_USE_SETTING } }));

    it('makes the two users of a new installation in the default space, and a second start changes nothing', async () => {
      await start();

      const admin = await stored('admin');
      const assistant = await stored('claude');
      expect(admin).toMatchObject({
        name: 'Administradora',
        active: true,
        isSuperadmin: true,
        isAssistant: false,
        sessions: 0,
        memberships: [{ spaceId: 1, active: true, removedAt: null, role: { systemKey: 'ADMIN' } }],
      });
      expect(assistant).toMatchObject({
        name: 'Asistente',
        active: true,
        isSuperadmin: false,
        isAssistant: true,
        sessions: 0,
        memberships: [{ spaceId: 1, active: true, removedAt: null, role: { systemKey: 'AGENT' } }],
      });
      expect([compareSync('clave-admin', admin.passwordHash!), compareSync('clave-asistente', assistant.passwordHash!)]).toEqual([true, true]);

      await start();

      expect([await stored('admin'), await stored('claude')]).toEqual([admin, assistant]);
      expect(await owner.user.count()).toBe(2);
      expect(error).not.toHaveBeenCalled();
      // The audit keeps the one thing it did to somebody's powers, once. Nobody deletes it between two tests.
      const { id } = await owner.user.findUniqueOrThrow({ where: { username: 'admin' } });
      expect(await owner.auditLog.findMany({ where: { targetId: String(id) } })).toMatchObject([
        {
          spaceId: null,
          actorUserId: null,
          actorUsername: 'system',
          action: 'seed.superadmin_restored',
          targetType: 'user',
          details: { username: 'admin', how: 'created' },
        },
      ]);
    });

    // Whoever manages the second space could have made them, and knows their password.
    it('adopts nobody who is in another space, as superadmin or as assistant, and goes on', async () => {
      await person('jefa.prueba', { 1: 'ADMIN' });
      await person('admin', { 1: 'ADMIN', 2: 'ADMIN' });
      await person('claude', { 2: 'AGENT' });
      const before = [await stored('admin'), await stored('claude')];

      await expect(start()).resolves.toBeUndefined();

      expect([await stored('admin'), await stored('claude')]).toEqual(before);
      expect(await owner.user.count({ where: { OR: [{ isSuperadmin: true }, { isAssistant: true }] } })).toBe(0);
      expect(error.mock.calls).toEqual([
        [expect.stringContaining('El usuario "claude" de MCP_USERNAME pertenece a otro espacio y no se toca')],
        [expect.stringContaining('El usuario "admin" de ADMIN_USERNAME pertenece a otro espacio y no se toca')],
      ]);
    });

    it('marks the administrator of ADMIN_USERNAME after the update from v1, with the sessions open', async () => {
      await person('admin', { 1: 'ADMIN' });
      await person('claude', { 1: 'AGENT' });
      process.env.MCP_PASSWORD = 'clave-de-prueba';

      await start();

      expect(await stored('admin')).toMatchObject({ isSuperadmin: true, sessions: 0, passwordHash: PASSWORD_HASH });
      expect(await stored('claude')).toMatchObject({ isAssistant: true, sessions: 0, passwordHash: PASSWORD_HASH });
    });

    // README, Usuarios y roles: while there is none, whoever administers the team can be the one of the next start.
    it('tells the superadmins of who becomes one, or no longer is one, on a start that is not the first', async () => {
      const jefa = await person('jefa.prueba', { 1: 'ADMIN' });
      const admin = await person('admin', { 1: 'AGENT' });
      const watched = new AuditService(prisma);
      new AlertService(prisma, watched, events, { send: () => undefined } as unknown as AlertWebhook).onModuleInit();
      const startWatched = () => new SeedService(prisma, events, new SpaceProvisioner(prisma), watched).onApplicationBootstrap();
      const told = async () => (await owner.alert.findMany({ orderBy: { id: 'asc' } })).map(({ spaceId, kind, actorUsername, details }) => ({ spaceId, kind, actorUsername, details }));

      await startWatched();
      expect([await stored('admin'), await told()]).toMatchObject([{ isSuperadmin: false }, []]);

      await edit(1, admin, { roleId: await systemRole(1, 'ADMIN') }, manager(jefa));
      await startWatched();
      const granted = { spaceId: null, kind: 'superadmin.granted', actorUsername: 'system', details: { username: 'admin' } };
      expect([await stored('admin'), await told()]).toMatchObject([{ isSuperadmin: true }, [granted]]);

      process.env.MCP_USERNAME = 'admin';
      process.env.ADMIN_USERNAME = 'jefa.prueba';
      await startWatched();
      expect([await stored('admin'), await stored('jefa.prueba')]).toMatchObject([{ isSuperadmin: false, isAssistant: true }, { isSuperadmin: true }]);
      expect(await told()).toEqual([granted, { ...granted, kind: 'superadmin.revoked' }, { ...granted, details: { username: 'jefa.prueba' } }]);
      // The alerts are told once their transaction is seen: before the next test empties the tables.
      await watched.onApplicationShutdown();
    });

    // MCP_USERNAME named the account of a person, and then it was corrected.
    it('gives the mark of the assistant back when MCP_USERNAME changes, in the default space only', async () => {
      const jefa = await person('jefa.prueba', { 1: 'ADMIN' }, { isSuperadmin: true });
      const persona = await person('persona.prueba', { 1: 'ADMIN' });
      await person('robot.prueba', { 2: 'AGENT' }, { isAssistant: true });
      const promote = async () => edit(1, persona, { roleId: await systemRole(1, 'ADMIN') }, manager(jefa, { superadmin: true }));

      process.env.MCP_USERNAME = 'persona.prueba';
      await start();
      expect(await stored('persona.prueba')).toMatchObject({ isAssistant: true, sessions: 1, memberships: [{ spaceId: 1, role: { systemKey: 'AGENT' } }] });
      await expect(promote()).rejects.toThrow('El usuario del asistente siempre tiene el rol Agente.');

      process.env.MCP_USERNAME = 'claude';
      await start();

      expect(await stored('claude')).toMatchObject({ isAssistant: true });
      expect(await stored('persona.prueba')).toMatchObject({ isAssistant: false, sessions: 1 });
      expect(await stored('robot.prueba')).toMatchObject({ isAssistant: true, sessions: 0 });
      expect(await promote()).toMatchObject({ role: 'ADMIN' });
      expect(error).not.toHaveBeenCalled();
    });

    // The assistant attends no case, and the API links no responsible to it: "Mis casos", `mios` of the MCP server and
    // the bell would be of the responsible of that person. Through the role of the API, in the transaction of the step.
    it('takes from a member it adopts as the assistant the responsible they are and their unread notices, with a row of the space', async () => {
      await person('jefa.prueba', { 1: 'ADMIN' }, { isSuperadmin: true });
      const claude = await person('claude', { 1: 'AGENT' });
      const luis = await person('luis.prueba', { 1: 'AGENT' });
      // Their password and their role are the ones already: nothing else of the account changes.
      process.env.MCP_PASSWORD = 'clave-de-prueba';
      const company = await owner.company.create({ data: { spaceId: 1, name: 'Empresa de prueba', sortKey: 'empresa de prueba' } });
      const theirs = await owner.assignee.create({ data: { spaceId: 1, name: 'Soporte Claude', nameKey: 'soporte claude', userId: claude } });
      const other = await owner.assignee.create({ data: { spaceId: 1, name: 'Luis', nameKey: 'luis', userId: luis } });
      const ticket = await owner.ticket.create({ data: { ...newCase({ company: company.id }, 1), spaceId: 1 } });
      const notice = (userId: number, readAt: Date | null) => owner.notice.create({ data: { spaceId: 1, userId, ticketId: ticket.id, readAt } });
      const [, read, luisNotice] = [await notice(claude, null), await notice(claude, new Date()), await notice(luis, null)];

      try {
        await start();

        expect(await stored('claude')).toMatchObject({ isAssistant: true, sessions: 0, memberships: [{ spaceId: 1, role: { systemKey: 'AGENT' } }] });
        const links = await owner.assignee.findMany({ where: { id: { in: [theirs.id, other.id] } }, orderBy: { id: 'asc' }, select: { id: true, userId: true } });
        expect(links).toEqual([
          { id: theirs.id, userId: null },
          { id: other.id, userId: luis },
        ]);
        // The read one stays, as when an edit takes a responsible from its user.
        expect((await owner.notice.findMany({ where: { ticketId: ticket.id }, orderBy: { id: 'asc' } })).map(({ id }) => id)).toEqual([read.id, luisNotice.id]);
        expect(await owner.auditLog.findMany({ where: { targetType: 'assignee', targetId: String(theirs.id) } })).toMatchObject([
          {
            spaceId: 1,
            actorUserId: null,
            actorUsername: 'system',
            action: 'catalog.assignee.updated',
            details: { before: { userId: claude, userName: 'claude' }, after: { userId: null, userName: null } },
          },
        ]);
        expect(error).not.toHaveBeenCalled();
      } finally {
        // The memberships of the next test go: nothing may point at them.
        await owner.ticket.delete({ where: { id: ticket.id } });
        await owner.assignee.deleteMany({ where: { id: { in: [theirs.id, other.id] } } });
        await owner.company.delete({ where: { id: company.id } });
      }
    });

    // README, Usuarios y roles: the passwords of all of them are lost, also the one of who is not ADMIN_USERNAME.
    describe('gives the superadmin back to ADMIN_USERNAME when no superadmin can log in', () => {
      const revokeAll = () => owner.$executeRaw`UPDATE "User" SET "isSuperadmin" = false WHERE "isSuperadmin"`;
      const forgetAll = () => owner.$executeRaw`UPDATE "User" SET "passwordHash" = NULL WHERE "isSuperadmin"`;

      it('with the password that another administrator gives them', async () => {
        const jefa = await person('jefa.prueba', { 1: 'ADMIN' });
        const admin = await person('admin', { 1: 'ADMIN' });
        for (const username of ['raiz.prueba', 'otra.prueba']) await person(username, { 2: 'ADMIN' }, { isSuperadmin: true });

        expect(await revokeAll()).toBe(2);
        await edit(1, admin, { password: 'temporal-de-prueba' }, manager(jefa));
        await start();

        expect(await owner.user.findMany({ where: { isSuperadmin: true }, select: { username: true } })).toEqual([{ username: 'admin' }]);
        expect(compareSync('temporal-de-prueba', (await stored('admin')).passwordHash!)).toBe(true);
      });

      it('with ADMIN_PASSWORD when no administrator is left, and the others wait for a password', async () => {
        await person('admin', { 1: 'ADMIN', 2: 'ADMIN' }, { isSuperadmin: true });
        await person('otra.prueba', {}, { isSuperadmin: true });

        expect(await forgetAll()).toBe(2);
        await start();

        expect(compareSync('clave-admin', (await stored('admin')).passwordHash!)).toBe(true);
        expect(await stored('otra.prueba')).toMatchObject({ isSuperadmin: true, passwordHash: null });
      });

      it('or to a new one, when the user of that name is also in another space', async () => {
        await person('jefa.prueba', { 1: 'ADMIN' });
        await person('admin', { 1: 'ADMIN', 2: 'ADMIN' }, { isSuperadmin: true });
        process.env.ADMIN_USERNAME = 'rescate.prueba';

        await forgetAll();
        await start();

        expect(await stored('rescate.prueba')).toMatchObject({ isSuperadmin: true, memberships: [{ spaceId: 1, role: { systemKey: 'ADMIN' } }] });
        expect(compareSync('clave-admin', (await stored('rescate.prueba')).passwordHash!)).toBe(true);
        expect(await stored('admin')).toMatchObject({ isSuperadmin: true, passwordHash: null });
        expect(error).not.toHaveBeenCalled();
      });
    });

    // Two containers of the API, or one restarted while the other still starts.
    it('gives back the access once when two start at the same moment and nobody administers', async () => {
      await person('admin', { 1: 'AGENT' }, { active: false });

      await Promise.all([start(), start()]);

      expect(await stored('admin')).toMatchObject({
        active: true,
        isSuperadmin: true,
        sessions: 1,
        passwordHash: PASSWORD_HASH,
        memberships: [{ spaceId: 1, active: true, role: { systemKey: 'ADMIN' } }],
      });
      expect(await stored('claude')).toMatchObject({ isAssistant: true, sessions: 0 });
      expect(error).not.toHaveBeenCalled();
    });
  });
});
