import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import type { SystemRole } from '@prisma/client';
import { compare, hashSync } from 'bcryptjs';
import { AdminAssistantsService, ENV_ASSISTANT_MESSAGE } from '../admin/admin-assistants.service';
import { AdminSpacesService } from '../admin/admin-spaces.service';
import { AdminUsersService, parseUsersQuery } from '../admin/admin-users.service';
import type { AdminAssistantDto, AdminSpaceDto, AdminUserDto, AdminUsersPage, AssistantCredentialsDto } from '../admin/admin.dto';
import { PasswordLimit } from '../admin/password-limit';
import type { SpacePurge } from '../admin/space-purge.service';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { requestSpace } from '../common/auth';
import type { AuthUser } from '../common/auth';
import type { TokenPayload } from '../common/session-token';
import { inRequest, inSpace, superadminSession, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import { ENV_ASSISTANT_SETTING, SeedService } from '../seed.service';
import { lockEdit } from '../spaces/edit-lock';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { LAST_SUPERADMIN_MESSAGE, SUPERADMINS_LOCK } from '../users/admins';
import { UsersService } from '../users/users.service';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The users of the installation and the assistant of each space, as a superadmin manages them
// (docs/multi-tenant.md, phase 3), on a real PostgreSQL and as the role the API connects as: what the
// policies of User and of Membership let the console read and write, its rows of the audit, the sessions
// that end, and what two requests at once leave.

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

type Superadmin = ReturnType<typeof superadminSession>;

describeDatabase(__filename, 'the accounts of the console', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables, a superuser: prepares the data, and reads past any filter. */
  let owner: PrismaClient;
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let audit: AuditService;
  let spaces: AdminSpacesService;
  let users: AdminUsersService;
  let assistants: AdminAssistantsService;
  const events = new EventsService();
  /** What the open streams were told, in order. */
  const told: string[] = [];
  /** The superadmin who asks, unless a test says another one. */
  let raiz: Superadmin;
  const env = { ...process.env };

  const asRoot = <T>(work: () => Promise<T>, me: AuthUser = raiz): Promise<T> =>
    inSpace(null, work, { userId: me.id, superadmin: true, actor: { id: me.id, username: me.username, asSuperadmin: true }, ip: '198.51.100.7' });

  const list = (query: Record<string, unknown> = {}): Promise<AdminUsersPage> => asRoot(() => users.list(parseUsersQuery(query)));
  const roleOf = async (spaceId: number, systemKey: SystemRole = 'AGENT'): Promise<number> =>
    (await owner.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey } } })).id;
  const stored = (id: number) => owner.user.findUniqueOrThrow({ where: { id } });

  let made = 0;
  const newSpace = (name = `Equipo ${++made}`): Promise<AdminSpaceDto> => asRoot(() => spaces.create({ slug: name.toLowerCase().replace(/ /g, '-'), name }, raiz));
  /** A user straight in the database, with a password unless `canLogin` says no. */
  const newUser = async ({ username = `persona-${++made}`, name = 'Persona', canLogin = true, isSuperadmin = false, isAssistant = false } = {}): Promise<number> =>
    (await owner.user.create({ data: { username, name, isSuperadmin, isAssistant, passwordHash: canLogin ? 'x' : null } })).id;
  const join = async (userId: number, spaceId: number, { role, ...more }: { role?: SystemRole; active?: boolean; removedAt?: Date } = {}): Promise<void> => {
    await owner.membership.create({ data: { userId, spaceId, roleId: await roleOf(spaceId, role), ...more } });
  };
  /** Leaves the space being deleted, as it is while its purge runs. */
  const markDeleted = async ({ id }: { id: number }): Promise<void> => {
    await owner.space.update({ where: { id }, data: { deletedAt: new Date() } });
  };

  /** The rows of the audit that `work` leaves: what, in which space (null for the installation) and about whom. */
  const audited = async (work: () => Promise<unknown>) => {
    const last = await owner.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
    await work();
    const rows = await owner.auditLog.findMany({ where: { id: { gt: last?.id ?? 0 } }, orderBy: { id: 'asc' } });
    // Every one of them says that a superadmin did it.
    expect(rows.filter(({ asSuperadmin }) => !asSuperadmin)).toEqual([]);
    return rows.map(({ action, spaceId, targetId, details }) => ({ action, spaceId, target: Number(targetId), details }));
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

  beforeAll(async () => {
    db = await createTestDatabase('adminaccounts');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    root = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    audit = new AuditService(prisma);
    events.membershipChanged$.subscribe(({ userId, spaceId }) => told.push(`${userId} changed in ${spaceId}`));
    events.membershipEnded$.subscribe(({ userId, spaceId }) => told.push(`${userId} out of ${spaceId}`));
    events.sessionsEnded$.subscribe((id) => told.push(`sessions of ${id} ended`));
    spaces = new AdminSpacesService(prisma, new SpaceProvisioner(prisma), events, audit, { start: () => undefined } as unknown as SpacePurge);
    raiz = superadminSession({ id: await newUser({ username: 'raiz', name: 'Raíz', isSuperadmin: true }), username: 'raiz' });
  }, SLOW_MS);

  beforeEach(() => {
    delete process.env.MCP_PASSWORD;
    delete process.env.MCP_USERNAME;
    delete process.env.ADMIN_USERNAME;
    // Each test with the whole limit.
    const passwords = new PasswordLimit();
    users = new AdminUsersService(prisma, events, audit, passwords);
    assistants = new AdminAssistantsService(prisma, events, audit, passwords);
    told.length = 0;
  });

  afterAll(async () => {
    process.env = env;
    await Promise.all([owner, root].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  describe('the users', () => {
    it('are listed by name and by page, wherever they are, with the spaces they are in', async () => {
      const [north, gone] = [await newSpace('Zona Norte'), await newSpace()];
      const sofia = await newUser({ username: 'lista.sofia', name: 'Sofía Ñáñez' });
      const alvaro = await newUser({ username: 'lista.alvaro', name: 'Álvaro Pérez', canLogin: false });
      await newUser({ username: 'lista.zoe', name: 'Zoe Mora' });
      await join(sofia, north.id, { active: false });
      await join(sofia, 1);
      await join(sofia, gone.id);
      await join(alvaro, 1, { removedAt: new Date() });
      await markDeleted(gone);

      const first = await list({ q: 'LISTA.', pageSize: '2' });
      const second = await list({ q: 'LISTA.', pageSize: '2', page: '2' });

      expect([first.total, first.page, first.pageSize, second.total, second.page]).toEqual([3, 1, 2, 3, 2]);
      expect([...first.items, ...second.items].map(({ name }) => name)).toEqual(['Álvaro Pérez', 'Sofía Ñáñez', 'Zoe Mora']);
      // Neither the space they were taken out of, nor the one being deleted.
      expect(first.items[0]).toMatchObject({ id: alvaro, canLogin: false, memberships: [] });
      const agent = { name: 'Agente', systemKey: 'AGENT' };
      expect(first.items[1]).toEqual({
        id: sofia,
        username: 'lista.sofia',
        name: 'Sofía Ñáñez',
        active: true,
        canLogin: true,
        superadmin: false,
        assistant: false,
        mustChangePassword: false,
        createdAt: expect.any(Date) as unknown,
        memberships: [
          { active: true, role: { id: await roleOf(1), ...agent }, space: { id: 1, slug: 'espacio-1', name: 'Espacio 1', status: 'ACTIVE' } },
          { active: false, role: { id: await roleOf(north.id), ...agent }, space: { id: north.id, slug: 'zona-norte', name: 'Zona Norte', status: 'ACTIVE' } },
        ],
      });
      for (const q of ['sofia nanez', 'SOFÍA', 'a.sof']) expect((await list({ q })).items.map(({ id }) => id)).toEqual([sofia]);
      expect(await list({ q: 'nadie se llama así' })).toEqual({ items: [], total: 0, page: 1, pageSize: 50 });
      expect((await list()).total).toBe(await owner.user.count());
    });

    it('are made in no space or in one, with a password they have to change', async () => {
      const { id: spaceId } = await newSpace();
      const roleId = await roleOf(spaceId);
      const password = 'temporal-de-prueba';
      const answers: AdminUserDto[] = [];

      const alone = await audited(async () => answers.push(await asRoot(() => users.create({ username: ' Nueva.Uno ', name: ' Nueva   Uno ', password, superadmin: true }, raiz))));
      const inside = await audited(async () => answers.push(await asRoot(() => users.create({ username: 'nueva.dos', name: 'Nueva Dos', password, membership: { spaceId, roleId } }, raiz))));

      const [one, two] = answers;
      expect(one).toMatchObject({ username: 'nueva.uno', name: 'Nueva Uno', active: true, canLogin: true, superadmin: true, assistant: false, mustChangePassword: true, memberships: [] });
      expect(two).toMatchObject({ superadmin: false, mustChangePassword: true, memberships: [{ active: true, space: { id: spaceId }, role: { id: roleId } }] });
      expect(alone).toEqual([
        { action: 'user.created', spaceId: null, target: one.id, details: { username: 'nueva.uno', name: 'Nueva Uno' } },
        { action: 'superadmin.granted', spaceId: null, target: one.id, details: { username: 'nueva.uno' } },
      ]);
      expect(inside).toEqual([
        { action: 'user.created', spaceId: null, target: two.id, details: { username: 'nueva.dos', name: 'Nueva Dos' } },
        { action: 'memberships.added', spaceId, target: two.id, details: { username: 'nueva.dos', role: { id: roleId, name: 'Agente' } } },
      ]);
      expect(await compare(password, (await stored(two.id)).passwordHash!)).toBe(true);
      await owner.user.update({ where: { id: one.id }, data: { isSuperadmin: false } });
    });

    it('are not made with a username somebody has anywhere, in a space that is not there, nor with a role of another one', async () => {
      const [space, gone] = [await newSpace(), await newSpace()];
      await markDeleted(gone);
      await newUser({ username: 'ocupado' });
      const roleId = await roleOf(space.id);
      const make = (username: string, membership?: { spaceId: number; roleId: number }): Promise<AdminUserDto> =>
        asRoot(() => users.create({ username, name: 'Otra', password: 'temporal-de-prueba', membership }, raiz));
      const before = await owner.user.count();

      const rows = await audited(async () => {
        const taken = { status: 409, message: 'Ya existe un usuario con ese nombre de usuario' };
        await expect(make('Ocupado')).rejects.toMatchObject(taken);
        await expect(make('ocupado', { spaceId: space.id, roleId })).rejects.toMatchObject(taken);
        await expect(make('libre', { spaceId: 999_999, roleId })).rejects.toMatchObject({ status: 404, message: 'El espacio no existe' });
        const ofGone = await roleOf(gone.id);
        await expect(make('libre', { spaceId: gone.id, roleId: ofGone })).rejects.toMatchObject({ status: 404 });
        const ofAnother = await roleOf(1);
        await expect(make('libre', { spaceId: space.id, roleId: ofAnother })).rejects.toMatchObject({ status: 400, message: 'El rol no existe' });
      });

      expect([rows, await owner.user.count()]).toEqual([[], before]);
    });

    it('are out of every space at once when they are deactivated, and come back as they were', async () => {
      const { id: spaceId } = await newSpace();
      const id = await newUser({ username: 'sale', name: 'Sale' });
      await join(id, spaceId);
      const update = (dto: { name?: string; active?: boolean }): Promise<AdminUserDto> => asRoot(() => users.update(id, dto, raiz));

      const rows = await audited(async () => {
        expect(await update({ name: ' Sale  Hoy ', active: false })).toMatchObject({ name: 'Sale Hoy', active: false, memberships: [{ active: true }] });
        // Nothing changes: no row, and nobody is told.
        expect(await update({ name: 'Sale Hoy', active: false })).toMatchObject({ active: false });
        expect(await update({ active: true })).toMatchObject({ active: true });
      });

      expect(rows).toEqual([
        { action: 'user.updated', spaceId: null, target: id, details: { username: 'sale', before: { name: 'Sale' }, after: { name: 'Sale Hoy' } } },
        { action: 'user.deactivated', spaceId: null, target: id, details: { username: 'sale' } },
        { action: 'user.reactivated', spaceId: null, target: id, details: { username: 'sale' } },
      ]);
      expect([told, (await stored(id)).tokenVersion]).toEqual([[`sessions of ${id} ended`], 1]);
      await expect(asRoot(() => users.update(999_999, { active: false }, raiz))).rejects.toMatchObject({ status: 404, message: 'El usuario no existe' });
    });

    it('get another password that they have to change, with a row in each space they are in and no session left', async () => {
      const [north, south, left, gone] = [await newSpace(), await newSpace(), await newSpace(), await newSpace()];
      const id = await newUser({ username: 'olvida', canLogin: false });
      await join(id, north.id);
      await join(id, south.id, { active: false });
      await join(id, left.id, { removedAt: new Date() });
      await join(id, gone.id);
      await markDeleted(gone);

      const rows = await audited(async () => {
        expect(await asRoot(() => users.setPassword(id, 'otra-de-prueba', raiz))).toMatchObject({ id, canLogin: true, mustChangePassword: true });
      });

      expect(rows).toEqual([null, north.id, south.id].map((spaceId) => ({ action: 'user.password_reset', spaceId, target: id, details: { username: 'olvida' } })));
      const { passwordHash, tokenVersion } = await stored(id);
      expect([await compare('otra-de-prueba', passwordHash!), tokenVersion, told]).toEqual([true, 1, [`sessions of ${id} ended`]]);
      await expect(asRoot(() => users.setPassword(999_999, 'otra-de-prueba', raiz))).rejects.toMatchObject({ status: 404, message: 'El usuario no existe' });
    });

    // Whoever knew the old one would go on in the account, with the superadmin told that it is done.
    it('keep the password they were given against a change of the old one that was already on its way', async () => {
      const username = 'a.la.vez';
      const id = await newUser({ username });
      await owner.user.update({ where: { id }, data: { passwordHash: hashSync('clave-de-antes', 4) } });
      const auth = new AuthService(prisma, new JwtService({ secret: 'secreto-de-prueba-de-la-clave-'.padEnd(48, 'x') }), events, audit);
      const me = testUser({ id, username });
      const change = (ver: number, current: string) =>
        inSpace(null, () => auth.changePassword(me, { sub: id, ver, token: 'x' }, current, 'clave-de-la-persona', '198.51.100.7'), {
          userId: id,
          actor: { id, username, asSuperadmin: false },
        });

      const rows = await audited(async () => {
        let reset!: Promise<unknown>;
        let late!: Promise<unknown>;
        await owner.$transaction(
          async (tx) => {
            // The reset stops as it writes, and the change compares the password there still is.
            await tx.$executeRaw`SELECT 1 FROM "User" WHERE "id" = ${id}::int FOR UPDATE`;
            reset = asRoot(() => users.setPassword(id, 'otra-de-prueba', raiz));
            await untilWaiting(1);
            late = change(0, 'clave-de-antes').catch((error: unknown) => error);
            await untilWaiting(2);
          },
          { timeout: 30_000 },
        );
        expect(await reset).toMatchObject({ id, mustChangePassword: true });
        expect(await late).toMatchObject({ status: 401 });
      });

      expect(rows).toEqual([{ action: 'user.password_reset', spaceId: null, target: id, details: { username } }]);
      const kept = await stored(id);
      expect([await compare('otra-de-prueba', kept.passwordHash!), kept.mustChangePassword, kept.tokenVersion, told]).toEqual([true, true, 1, [`sessions of ${id} ended`]]);
      // With the one they were given, they put one of their own.
      await change(1, 'otra-de-prueba');
      expect(await stored(id)).toMatchObject({ mustChangePassword: false, tokenVersion: 2 });
    });
  });

  describe('the superadmins', () => {
    /** Only these are one, and can log in, with the session they have. */
    const onlySuperadmins = async (...ids: number[]): Promise<void> => {
      await owner.user.updateMany({ where: { id: { notIn: ids } }, data: { isSuperadmin: false } });
      await owner.user.updateMany({ where: { id: { in: ids } }, data: { isSuperadmin: true, active: true, tokenVersion: 0 } });
    };
    const left = async (): Promise<number[]> =>
      (await owner.user.findMany({ where: { isSuperadmin: true, active: true, passwordHash: { not: null } }, select: { id: true } })).map(({ id }) => id);
    afterEach(() => onlySuperadmins(raiz.id));

    it('are made with their sessions going on, and stop being it with them over', async () => {
      const { id: spaceId } = await newSpace();
      const id = await newUser({ username: 'sube' });
      await join(id, 1);
      await join(id, spaceId);

      const rows = await audited(async () => {
        expect(await asRoot(() => users.update(id, { superadmin: true }, raiz))).toMatchObject({ superadmin: true });
        expect([told, (await stored(id)).tokenVersion]).toEqual([[`${id} changed in 1`, `${id} changed in ${spaceId}`], 0]);
        expect(await asRoot(() => users.update(id, { superadmin: false }, raiz))).toMatchObject({ superadmin: false, active: true });
      });

      expect([told.slice(2), (await stored(id)).tokenVersion]).toEqual([[`sessions of ${id} ended`], 1]);
      expect(rows).toEqual(['superadmin.granted', 'superadmin.revoked'].map((action) => ({ action, spaceId: null, target: id, details: { username: 'sube' } })));
    });

    it('never lose the last one who can log in, by their own hand either', async () => {
      // Superadmins who cannot log in do not count.
      await newUser({ isSuperadmin: true, canLogin: false });
      await owner.user.update({ where: { id: await newUser({ isSuperadmin: true }) }, data: { active: false } });
      const last = { status: 409, message: LAST_SUPERADMIN_MESSAGE };

      const rows = await audited(async () => {
        await expect(asRoot(() => users.update(raiz.id, { superadmin: false }, raiz))).rejects.toMatchObject(last);
        await expect(asRoot(() => users.update(raiz.id, { active: false, name: 'Otro' }, raiz))).rejects.toMatchObject(last);
      });

      expect([rows, told, await left(), (await stored(raiz.id)).name]).toEqual([[], [], [raiz.id], 'Raíz']);
    });

    it.each<[string, (own: number, other: number) => number]>([
      ['revoke each other', (_own, other) => other],
      ['stop being it, each by their own hand,', (own) => own],
    ])('keep one when two %s at once', async (_what, target) => {
      for (let round = 0; round < 5; round++) {
        const id = await newUser({ isSuperadmin: true });
        await onlySuperadmins(raiz.id, id);
        const second = superadminSession({ id, username: `segundo-${id}` });
        const revoke = (me: Superadmin, other: Superadmin): Promise<AdminUserDto> => asRoot(() => users.update(target(me.id, other.id), { superadmin: false }, me), me);

        const results = await Promise.allSettled([revoke(raiz, second), revoke(second, raiz)]);

        expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
        const refused = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as { status: number }] : []));
        // Revoked by the other one while they waited, their session is over.
        expect([401, 409]).toContain(refused[0].status);
        expect(await left()).toHaveLength(1);
      }
    });

    it('do nothing more once they are revoked, not even what they had asked for already', async () => {
      const id = await newUser({ isSuperadmin: true });
      const second = superadminSession({ id, username: 'segundo' });
      const victim = await newUser();
      const space = await newSpace();
      const roleId = await roleOf(space.id);
      await asRoot(() => users.update(id, { superadmin: false }, raiz));
      const refused = { status: 401, message: 'La sesión terminó o no es válida. Vuelve a ingresar.' };

      const rows = await audited(async () => {
        await expect(asRoot(() => users.update(victim, { superadmin: true }, second), second)).rejects.toMatchObject(refused);
        await expect(asRoot(() => users.setPassword(victim, 'otra-de-prueba', second), second)).rejects.toMatchObject(refused);
        await expect(asRoot(() => users.create({ username: 'colado', name: 'Colado', password: 'otra-de-prueba' }, second), second)).rejects.toMatchObject(refused);
        await expect(asRoot(() => assistants.create(1, {}, second), second)).rejects.toMatchObject(refused);
        for (const change of [
          () => spaces.create({ slug: 'colado', name: 'Colado' }, second),
          () => spaces.update(space.id, { status: 'SUSPENDED' }, second),
          () => spaces.setDefault(space.id, second),
          () => spaces.remove(space.id, space.name, second),
          () => spaces.putMember(space.id, victim, roleId, second),
          () => spaces.removeMember(space.id, victim, second),
        ]) {
          await expect(asRoot<unknown>(change, second)).rejects.toMatchObject(refused);
        }
      });

      expect([rows, await owner.user.count({ where: { username: 'colado' } }), await owner.space.count({ where: { slug: 'colado' } })]).toEqual([[], 0, 0]);
      expect(await owner.space.findUnique({ where: { id: space.id } })).toMatchObject({ status: 'ACTIVE', deletedAt: null });
    });

    // What somebody with a stolen account had asked for is not done once another superadmin gave it another password.
    it('do nothing with a session that another superadmin ended while they waited', async () => {
      const id = await newUser({ username: 'robado', isSuperadmin: true });
      const stolen = superadminSession({ id, username: 'robado' });
      const asked = (me: Superadmin) =>
        Promise.allSettled([
          asRoot(() => users.setPassword(raiz.id, 'la-de-quien-robo', me), me),
          asRoot(() => users.create({ username: 'robado.dos', name: 'Robado', password: 'la-de-quien-robo', superadmin: true }, me), me),
          asRoot(() => spaces.create({ slug: 'robado', name: 'Robado' }, me), me),
        ]);
      let late!: ReturnType<typeof asked>;

      const rows = await audited(async () => {
        const reset = owner.$transaction(
          async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SUPERADMINS_LOCK}::bigint)`;
            const queued = asRoot(() => users.setPassword(id, 'temporal-de-prueba', raiz));
            await untilWaiting(1);
            late = asked(stolen);
            await untilWaiting(4);
            return [queued];
          },
          { timeout: 30_000 },
        );
        await Promise.all(await reset);
        for (const result of await late) expect(result).toMatchObject({ status: 'rejected', reason: { status: 401, message: 'La sesión terminó o no es válida. Vuelve a ingresar.' } });
      });

      expect(rows.map(({ action, target }) => [action, target])).toEqual([['user.password_reset', id]]);
      expect([told, (await stored(raiz.id)).tokenVersion]).toEqual([[`sessions of ${id} ended`], 0]);
      expect([await owner.user.count({ where: { username: 'robado.dos' } }), await owner.space.count({ where: { slug: 'robado' } })]).toEqual([0, 0]);
      // With the session they log in to next, they may again.
      expect((await asRoot(() => users.update(id, { name: 'Recuperada' }, superadminSession({ id, username: 'robado' }, 1)))).name).toBe('Recuperada');
    });

    // A deletion cannot be undone: it is of a superadmin until the moment it is done, or it is not done.
    it('delete a space before they are revoked or not at all, however long either one waits', async () => {
      const [left, taken] = [await newSpace(), await newSpace()];
      const [first, second] = await Promise.all([1, 2].map(async () => superadminSession({ id: await newUser({ isSuperadmin: true }), username: 'segundo' })));
      const remove = (space: AdminSpaceDto, me: Superadmin): Promise<unknown> => asRoot(() => spaces.remove(space.id, space.name, me), me).catch((error: unknown) => error);
      const held = <T>(lock: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<unknown>, work: () => Promise<T>): Promise<T> =>
        owner.$transaction(
          async (tx) => {
            await lock(tx);
            return work();
          },
          { timeout: 30_000 },
        );

      // It waits, and the one who asked for it is revoked meanwhile.
      const refused = await audited(async () => {
        let deleting!: Promise<unknown>;
        await held(
          async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SUPERADMINS_LOCK}::bigint)`;
            await tx.user.update({ where: { id: first.id }, data: { isSuperadmin: false } });
          },
          async () => {
            deleting = remove(left, first);
            await untilWaiting(1);
          },
        );
        expect(await deleting).toMatchObject({ status: 403 });
      });
      expect([refused, (await owner.space.findUniqueOrThrow({ where: { id: left.id } })).deletedAt]).toEqual([[], null]);

      // It waits for another edit once it was checked: the one who revokes them waits for it.
      const done = await audited(async () => {
        let both!: Promise<unknown[]>;
        await held(
          (tx) => lockEdit(tx, 'space', taken.id),
          async () => {
            const deleting = remove(taken, second);
            await untilWaiting(1);
            both = Promise.all([deleting, asRoot(() => users.update(second.id, { superadmin: false }, raiz))]);
            await untilWaiting(2);
          },
        );
        expect(await both).toEqual([expect.objectContaining({ id: taken.id, deleting: true }), expect.objectContaining({ id: second.id, superadmin: false })]);
      });
      expect(done.map(({ action }) => action)).toEqual(['space.deleted', 'space.deleted', 'superadmin.revoked']);
    });
  });

  // Configuración > Usuarios of a space changes these accounts too. What somebody had asked for there stops as well,
  // or goes before what the console takes away from them: an account made after that would let them back in.
  describe('the users of a space, for who the console takes them away from', () => {
    type Manager = AuthUser & TokenPayload;
    const OVER = { status: 401, message: 'La sesión terminó o no es válida. Vuelve a ingresar.' };
    const NOT_ADMIN = { status: 403, message: 'Solo un administrador puede hacer esto.' };
    let members: UsersService;
    let spaceId: number;
    beforeEach(async () => {
      members = new UsersService(prisma, events, audit);
      ({ id: spaceId } = await newSpace());
    });

    const asManager = <T>(me: Manager, work: () => Promise<T>): Promise<T> => inSpace(spaceId, work, { ...requestSpace(me), spaceId });
    /** Makes an administrator of the space. */
    const makeAdmin = (me: Manager, username: string) =>
      asManager(me, async () => members.create({ username, name: 'Otra', password: 'clave-de-prueba', roleId: await roleOf(spaceId, 'ADMIN') }, me, me));
    const giveSuperadmin = async (): Promise<Manager> => superadminSession({ id: await newUser({ isSuperadmin: true }), username: 'segundo', viaSuperadmin: true });
    const giveAdmin = async (): Promise<Manager> => {
      const user = testUser({ id: await newUser(), username: 'jefa' });
      await join(user.id, spaceId, { role: 'ADMIN' });
      return { ...user, sub: user.id, ver: 0 };
    };
    /** Runs `work` while `lock` is held, and lets it go. */
    const whileHeld = (lock: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<unknown>, work: () => Promise<void>): Promise<void> =>
      owner.$transaction(
        async (tx) => {
          await lock(tx);
          await work();
        },
        { timeout: 30_000 },
      );
    const rowsSince = async (work: () => Promise<unknown>) => {
      const last = await owner.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
      await work();
      return (await owner.auditLog.findMany({ where: { id: { gt: last?.id ?? 0 } }, orderBy: { id: 'asc' } })).map(({ action }) => action);
    };

    it.each<[string, () => Promise<Manager>, (me: Manager) => Promise<unknown>, object, string[]]>([
      ['a superadmin revoked', giveSuperadmin, (me) => users.update(me.id, { superadmin: false }, raiz), OVER, ['superadmin.revoked']],
      ['a superadmin deactivated', giveSuperadmin, (me) => users.update(me.id, { active: false }, raiz), OVER, ['user.deactivated']],
      ['an administrator deactivated', giveAdmin, (me) => users.update(me.id, { active: false }, raiz), OVER, ['user.deactivated']],
      // In the audit of the installation, and in the one of their space.
      ['an administrator given another password', giveAdmin, (me) => users.setPassword(me.id, 'temporal-de-prueba', raiz), OVER, ['user.password_reset', 'user.password_reset']],
      ['an administrator taken out of the space', giveAdmin, (me) => spaces.removeMember(spaceId, me.id, raiz), NOT_ADMIN, ['memberships.removed']],
      ['an administrator made an agent', giveAdmin, async (me) => spaces.putMember(spaceId, me.id, await roleOf(spaceId), raiz), NOT_ADMIN, ['memberships.role_changed']],
    ])('are neither made nor changed by %s while their request waited', async (_case, who, takeAway, refusal, expected) => {
      const me = await who();
      const victim = await newUser();
      await join(victim, spaceId);
      const username = `colado-${victim}`;

      const rows = await rowsSince(async () => {
        let asked!: Promise<PromiseSettledResult<unknown>[]>;
        let taken!: Promise<unknown>;
        await whileHeld(
          (tx) => lockEdit(tx, 'user', me.id),
          async () => {
            taken = asRoot(() => takeAway(me));
            await untilWaiting(1);
            asked = Promise.allSettled([makeAdmin(me, username), asManager(me, () => members.update(victim, { password: 'la-de-quien-sale' }, me, me))]);
            await untilWaiting(3);
          },
        );
        await taken;
        for (const result of await asked) expect(result).toMatchObject({ status: 'rejected', reason: refusal });
      });

      expect(rows).toEqual(expected);
      expect([await owner.user.count({ where: { username } }), (await stored(victim)).tokenVersion]).toEqual([0, 0]);
    });

    // Checked already, it goes first, however long it waits: whoever takes the users away then sees what it made.
    it.each<[string, () => Promise<Manager>, (me: Manager) => Promise<unknown>, string]>([
      ['a superadmin is revoked', giveSuperadmin, (me) => users.update(me.id, { superadmin: false }, raiz), 'superadmin.revoked'],
      ['an administrator is taken out', giveAdmin, (me) => spaces.removeMember(spaceId, me.id, raiz), 'memberships.removed'],
    ])('are made before %s, or not at all', async (_case, who, takeAway, action) => {
      const me = await who();
      const username = `a-tiempo-${me.id}`;
      const undone = new Error('undone');

      const rows = await rowsSince(async () => {
        let both!: Promise<unknown[]>;
        // Somebody else is taking the username, and in the end does not.
        const holding = whileHeld(
          (tx) => tx.user.create({ data: { username, name: 'Otra' } }),
          async () => {
            const making = makeAdmin(me, username);
            await untilWaiting(1);
            both = Promise.all([making, asRoot(() => takeAway(me))]);
            await untilWaiting(2);
            throw undone;
          },
        );
        await expect(holding).rejects.toBe(undone);
        expect((await both)[0]).toMatchObject({ username, role: 'ADMIN' });
      });

      expect(rows).toEqual(['users.created', action]);
    });
  });

  describe('the assistant of a space', () => {
    const entry = async (spaceId: number): Promise<AdminAssistantDto> => (await asRoot(() => assistants.list())).find(({ space }) => space.id === spaceId)!;
    const create = (spaceId: number, dto: { username?: string; name?: string } = {}): Promise<AssistantCredentialsDto> => asRoot(() => assistants.create(spaceId, dto, raiz));
    const reset = (spaceId: number): Promise<AssistantCredentialsDto> => asRoot(() => assistants.resetPassword(spaceId, raiz));
    const remove = (spaceId: number): Promise<AdminAssistantDto> => asRoot(() => assistants.remove(spaceId, raiz));

    it('is made as an agent of that space alone, with a password said once, and logs in with it', async () => {
      const space = await newSpace('Soporte Sur');
      const username = 'asistente-soporte-sur';
      expect(await entry(space.id)).toEqual({
        space: { id: space.id, slug: 'soporte-sur', name: 'Soporte Sur', status: 'ACTIVE', isDefault: false },
        fromEnv: false,
        assistant: null,
        suggestedUsername: username,
      });

      let password = '';
      const rows = await audited(async () => {
        const { assistant, credentials } = await create(space.id);
        password = credentials.password;
        expect(credentials).toEqual({ username, password: expect.stringMatching(/^[\w-]{32}$/) as unknown, space: 'soporte-sur' });
        expect(assistant).toMatchObject({ assistant: { username, name: 'Asistente de Soporte Sur' }, suggestedUsername: `${username}-2` });
      });

      const user = await owner.user.findUniqueOrThrow({ where: { username }, include: { memberships: { include: { role: true } } } });
      expect(user).toMatchObject({ isAssistant: true, isSuperadmin: false, mustChangePassword: false, active: true });
      expect(user.memberships).toEqual([expect.objectContaining({ spaceId: space.id, active: true, role: expect.objectContaining({ systemKey: 'AGENT' }) as unknown })]);
      expect(await compare(password, user.passwordHash!)).toBe(true);
      expect(rows).toEqual([
        { action: 'user.created', spaceId: null, target: user.id, details: { username, name: 'Asistente de Soporte Sur', assistant: true } },
        { action: 'memberships.added', spaceId: space.id, target: user.id, details: { username, role: { id: await roleOf(space.id), name: 'Agente' } } },
      ]);
      expect(JSON.stringify([rows, user, await list({ q: username }), await entry(space.id)])).not.toContain(password);

      const auth = new AuthService(prisma, new JwtService({ secret: 'secreto-de-prueba-del-asistente-'.padEnd(48, 'x') }), events, audit);
      const { answer } = await inRequest(() => auth.login({ username, password }, '198.51.100.7'));
      expect(answer.space).toMatchObject({ slug: 'soporte-sur' });
      expect(answer.user).toMatchObject({ username, role: 'AGENT', mustChangePassword: false });
    });

    it('is one, also when several are asked for at once', async () => {
      const { id } = await newSpace();

      const results = await Promise.allSettled(['asistente-a', 'asistente-b', 'asistente-c'].map((username) => create(id, { username })));

      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ status: 409 });
      expect(await owner.membership.count({ where: { spaceId: id, user: { isAssistant: true } } })).toBe(1);
      const { username } = (await entry(id)).assistant!;
      await expect(create(id)).rejects.toMatchObject({ status: 409, message: `El espacio ya tiene un usuario asistente: ${username}. Quítalo antes de crear otro.` });
      const other = await newSpace();
      await expect(create(other.id, { username })).rejects.toMatchObject({ status: 409, message: 'Ya existe un usuario con ese nombre de usuario' });
      await expect(create(999_999)).rejects.toMatchObject({ status: 404, message: 'El espacio no existe' });
    });

    it('gets another password, which ends its sessions and which nobody has to change', async () => {
      const [{ id: spaceId }, empty] = [await newSpace(), await newSpace()];
      const { assistant, credentials } = await create(spaceId);
      const { id } = assistant.assistant!;

      let password = '';
      const rows = await audited(async () => {
        const answer = await reset(spaceId);
        password = answer.credentials.password;
        expect(answer).toEqual({ assistant, credentials: { ...credentials, password } });
      });

      expect(password).not.toBe(credentials.password);
      const { passwordHash, tokenVersion, mustChangePassword } = await stored(id);
      expect([await compare(password, passwordHash!), tokenVersion, mustChangePassword, told]).toEqual([true, 1, false, [`sessions of ${id} ended`]]);
      expect(rows).toEqual([null, spaceId].map((where) => ({ action: 'user.password_reset', spaceId: where, target: id, details: { username: credentials.username } })));
      await expect(reset(empty.id)).rejects.toMatchObject({ status: 404, message: 'El espacio no tiene un usuario asistente' });

      // Not as a person's: one that a superadmin writes, and that somebody has to change.
      await expect(asRoot(() => users.setPassword(id, 'otra-de-prueba', raiz))).rejects.toMatchObject({ status: 409 });
      await expect(asRoot(() => users.update(id, { superadmin: true }, raiz))).rejects.toMatchObject({ status: 409, message: 'El usuario del asistente no puede ser superadministrador.' });
    });

    it('leaves its place when it is taken away or deactivated, and does not come back to one that is taken', async () => {
      const [{ id: spaceId }, other] = [await newSpace('Equipo Relevo'), await newSpace()];
      const put = async (userId: number, where: number): Promise<unknown> => {
        const roleId = await roleOf(where);
        return asRoot(() => spaces.putMember(where, userId, roleId, raiz));
      };
      const first = (await create(spaceId)).assistant.assistant!;

      const rows = await audited(async () => {
        expect(await remove(spaceId)).toMatchObject({ assistant: null, suggestedUsername: 'asistente-equipo-relevo-2' });
      });
      expect(rows).toEqual([
        { action: 'memberships.removed', spaceId, target: first.id, details: { username: first.username, role: { id: await roleOf(spaceId), name: 'Agente' } } },
        { action: 'user.deactivated', spaceId: null, target: first.id, details: { username: first.username } },
      ]);
      expect([told, await stored(first.id)]).toEqual([[`sessions of ${first.id} ended`], expect.objectContaining({ active: false, tokenVersion: 1 })]);
      await expect(remove(spaceId)).rejects.toMatchObject({ status: 404 });

      // Deactivated by an administrator of the space: the one that takes its place sees it out.
      const second = (await create(spaceId)).assistant.assistant!;
      await owner.membership.update({ where: { userId_spaceId: { userId: second.id, spaceId } }, data: { active: false } });
      expect((await entry(spaceId)).assistant).toBeNull();
      const third = (await create(spaceId)).assistant.assistant!;
      expect((await entry(spaceId)).assistant).toEqual(third);
      expect(await owner.membership.findMany({ where: { spaceId, removedAt: null }, select: { userId: true } })).toEqual([{ userId: third.id }]);

      for (const former of [first, second]) {
        await expect(put(former.id, spaceId)).rejects.toMatchObject({ status: 409, message: 'El espacio ya tiene un usuario asistente, y solo puede tener uno.' });
      }
      await expect(put(third.id, other.id)).rejects.toMatchObject({
        status: 409,
        message: 'El usuario del asistente es de otro espacio, y solo puede estar en uno. Crea el de este en Asistentes.',
      });
      await remove(spaceId);
      // Free again: the one that was deactivated there may come back.
      expect(await put(second.id, spaceId)).toMatchObject({ assistant: true, role: 'AGENT' });
      expect((await entry(spaceId)).assistant).toEqual(second);
    });

    it('is the one of the .env in the space where it is, and nothing is made nor changed there', async () => {
      const [north, south] = [await newSpace(), await newSpace()];
      process.env.MCP_PASSWORD = 'solo-de-prueba';
      const fromEnv = async (): Promise<number[]> => (await asRoot(() => assistants.list())).filter((item) => item.fromEnv).map(({ space }) => space.id);

      // Not made yet: the next start makes it, in the default space.
      expect(await fromEnv()).toEqual([1]);
      const id = await newUser({ username: 'claude', name: 'Claude', isAssistant: true });
      await join(id, 1);
      expect(await entry(1)).toMatchObject({ fromEnv: true, assistant: { id, username: 'claude', name: 'Claude' } });
      for (const change of [create, reset, remove]) await expect(change(1)).rejects.toMatchObject({ status: 409, message: ENV_ASSISTANT_MESSAGE });
      await expect(create(north.id, { username: 'claude' })).rejects.toMatchObject({ status: 409 });

      // Another default space moves nobody, and may have an assistant of its own.
      await asRoot(() => spaces.setDefault(north.id, raiz));
      expect(await fromEnv()).toEqual([1]);
      expect((await create(north.id)).assistant).toMatchObject({ fromEnv: false, space: { isDefault: true } });
      // In none, the next start puts it in the default one.
      await asRoot(() => spaces.removeMember(1, id, raiz));
      await asRoot(() => spaces.setDefault(south.id, raiz));
      expect(await fromEnv()).toEqual([south.id]);

      delete process.env.MCP_PASSWORD;
      expect(await fromEnv()).toEqual([]);
      await asRoot(() => spaces.setDefault(1, raiz));
    });

    describe('next to the one of the .env, on a start of the API', () => {
      let warn: jest.SpyInstance;
      beforeEach(async () => {
        await owner.instanceSetting.deleteMany({ where: { key: ENV_ASSISTANT_SETTING } });
        jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      });
      afterEach(async () => {
        jest.restoreAllMocks();
        await asRoot(() => spaces.setDefault(1, raiz));
      });
      const start = async (username: string): Promise<void> => {
        Object.assign(process.env, { MCP_USERNAME: username, MCP_PASSWORD: 'clave-del-asistente-1' });
        await new SeedService(prisma, events, new SpaceProvisioner(prisma), audit).onApplicationBootstrap();
      };
      /** A new space, the default one from then on. */
      const newDefault = async (): Promise<AdminSpaceDto> => {
        const space = await newSpace();
        await asRoot(() => spaces.setDefault(space.id, raiz));
        return space;
      };
      const homes = async (username: string): Promise<[boolean, number[]]> => {
        const { isAssistant, memberships } = await owner.user.findUniqueOrThrow({ where: { username }, include: { memberships: { where: { removedAt: null, space: { deletedAt: null } } } } });
        return [isAssistant, memberships.map(({ spaceId }) => spaceId)];
      };

      it('keeps its space when the one of the .env is left without its own, until somebody takes it away', async () => {
        const first = await newDefault();
        await start('robot.env');
        expect(await homes('robot.env')).toEqual([true, [first.id]]);
        const second = await newDefault();
        const { username } = (await create(second.id)).credentials;
        await asRoot(() => spaces.remove(first.id, first.name, raiz));

        // Before the start and after it, it is the one of the space, and the console manages it.
        for (let i = 0; i < 2; i++) {
          expect(await entry(second.id)).toMatchObject({ fromEnv: false, assistant: { username } });
          expect((await reset(second.id)).credentials.username).toBe(username);
          const before = await owner.user.findUnique({ where: { username } });
          await start('robot.env');
          expect([await owner.user.findUnique({ where: { username } }), await homes(username), await homes('robot.env')]).toEqual([before, [true, [second.id]], [true, []]]);
        }
        expect(warn.mock.calls).toEqual(Array(2).fill([expect.stringContaining(`El espacio «${second.name}» ya tiene un usuario asistente creado en la consola, "${username}", y se queda con él`)]));

        // Without it, the next start puts the one of the .env there.
        expect(await remove(second.id)).toMatchObject({ fromEnv: true, assistant: null });
        await start('robot.env');
        expect(await entry(second.id)).toMatchObject({ fromEnv: true, assistant: { username: 'robot.env' } });
        expect(warn).toHaveBeenCalledTimes(2);
      });

      it('keeps its space when MCP_USERNAME changes: the new one goes where the one before was', async () => {
        const first = await newDefault();
        await start('robot.uno');
        const second = await newDefault();
        const { username } = (await create(second.id)).credentials;

        for (let i = 0; i < 2; i++) await start('robot.dos');

        expect([await homes('robot.uno'), await homes('robot.dos'), await homes(username)]).toEqual([
          [false, [first.id]],
          [true, [first.id]],
          [true, [second.id]],
        ]);
        expect(await entry(first.id)).toMatchObject({ fromEnv: true, assistant: { username: 'robot.dos' } });
        expect(await entry(second.id)).toMatchObject({ fromEnv: false, assistant: { username } });
        expect(warn).not.toHaveBeenCalled();
      });
    });
  });
});
