import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import type { SystemRole } from '@prisma/client';
import { compareSync, getRounds, hashSync } from 'bcryptjs';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { sessionUser } from '../common/auth';
import { verifiedPayload } from '../common/session-token';
import { NO_SPACE, inRequest, inSpace, spaceOf, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { PASSWORD_COST } from '../users/credentials';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The session of a user of several spaces (docs/multi-tenant.md, phase 2) on a real PostgreSQL, as the
// role the API connects as: under Row-Level Security, a query in the wrong context reads nothing instead
// of failing. The login, its password stored again, the spaces to choose from, and the rows each one
// leaves in the audit. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

const IP = '198.51.100.7';

describeDatabase(__filename, 'the session of a user of several spaces', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and reads past any filter. */
  let owner: PrismaClient;
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let audit: AuditService;
  let auth: AuthService;
  const jwt = new JwtService({ secret: 'secreto-de-prueba-de-las-sesiones-'.padEnd(48, 'x') });
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    db = await createTestDatabase('session');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    root = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    audit = new AuditService(prisma);
    auth = new AuthService(prisma, jwt, new EventsService(), audit);

    await owner.space.update({ where: { id: 1 }, data: { slug: 'espacio-1', name: 'Espacio 1' } });
    await owner.space.createMany({
      data: [2, 3, 4].map((id) => ({
        ...spaceOf(id),
        lastTicketNumber: 0,
        status: id === 3 ? ('SUSPENDED' as const) : ('ACTIVE' as const),
        deletedAt: id === 4 ? new Date() : null,
      })),
    });
    await owner.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 4)`;
    const provisioner = new SpaceProvisioner(prisma);
    for (const id of [2, 3]) await provisioner.provision(id);

    const passwordHash = hashSync('clave-de-prueba', 4);
    const account = async (username: string, memberships: [spaceId: number, role: SystemRole][], isSuperadmin = false) => {
      const { id } = await owner.user.create({ data: { username, name: username, passwordHash, isSuperadmin } });
      ids[username] = id;
      for (const [spaceId, systemKey] of memberships) {
        const { id: roleId } = await owner.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey } } });
        await owner.membership.create({ data: { userId: id, spaceId, roleId } });
      }
    };
    await account('una', [[1, 'AGENT']]);
    await account('varias', [
      [1, 'AGENT'],
      [2, 'ADMIN'],
      [3, 'AGENT'],
    ]);
    await account('raiz', [], true);
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([owner, root].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  const login = (username: string, space?: string) => inRequest(() => auth.login({ username, password: 'clave-de-prueba', space }, IP), IP);
  /** The rows of the audit a piece of work leaves, once they are written. */
  const audited = async (work: () => Promise<unknown>) => {
    const last = await owner.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
    await work();
    await audit.onApplicationShutdown();
    const rows = await owner.auditLog.findMany({ where: { id: { gt: last?.id ?? 0 } }, orderBy: { id: 'asc' } });
    return rows.map(({ action, spaceId, actorUserId, asSuperadmin, details, ip }) => ({ action, spaceId, actorUserId, asSuperadmin, details, ip }));
  };
  const summary = (id: number, role: string | null, overrides: object = {}) => ({ ...spaceOf(id), status: 'ACTIVE', role, enter: true, ...overrides });

  it('goes in to the only space of who is in one, and stores their password again with the cost of now', async () => {
    const before = await owner.user.findUniqueOrThrow({ where: { id: ids.una } });

    const { answer, session } = await login('una');

    expect(answer).toMatchObject({ user: { id: ids.una, role: 'AGENT' }, space: spaceOf(1), multiSpace: true, defaultSpace: true });
    expect(await verifiedPayload(jwt, session.token)).toEqual({ sub: ids.una, ver: 0, iat: session.iat, exp: session.exp });
    const after = await owner.user.findUniqueOrThrow({ where: { id: ids.una } });
    expect([getRounds(before.passwordHash!), getRounds(after.passwordHash!)]).toEqual([4, PASSWORD_COST]);
    expect(compareSync('clave-de-prueba', after.passwordHash!)).toBe(true);
    // Their sessions go on: the password is the same.
    expect(after).toEqual({ ...before, passwordHash: after.passwordHash });

    await login('una');
    expect((await owner.user.findUniqueOrThrow({ where: { id: ids.una } })).passwordHash).toBe(after.passwordHash);
  });

  // In no space yet, the policies still let them write their own row.
  it('asks who is in several to choose, and stores their password again too', async () => {
    const { answer } = await login('varias');

    expect(answer).toEqual({
      user: { id: ids.varias, username: 'varias', name: 'varias', superadmin: false, mustChangePassword: false, ...NO_SPACE },
      space: null,
      spaces: [summary(1, 'Agente'), summary(2, 'Administrador'), summary(3, 'Agente', { status: 'SUSPENDED', enter: false })],
      multiSpace: true,
      defaultSpace: false,
    });
    expect(getRounds((await owner.user.findUniqueOrThrow({ where: { id: ids.varias } })).passwordHash!)).toBe(PASSWORD_COST);
  });

  // docs/multi-tenant.md, phase 3. In no space yet: they change it before they choose one.
  it('says that the password is one the console gave, until they change it, from no space', async () => {
    const id = ids.varias;
    const given = hashSync('clave-de-prueba', 4);
    const before = await owner.user.update({ where: { id }, data: { passwordHash: given, mustChangePassword: true } });
    const { answer, session } = await login('varias');
    expect(answer.user).toMatchObject({ id, space: null, mustChangePassword: true });
    const token = (await verifiedPayload(jwt, session.token))!;
    const me = (await inRequest(() => sessionUser(prisma, token)))!;
    expect(me).toMatchObject({ mustChangePassword: true, ...NO_SPACE });
    // Another hash of the same password: what the console gave is still what they have.
    expect((await owner.user.findUniqueOrThrow({ where: { id } })).mustChangePassword).toBe(true);
    const change = (next: string) =>
      inSpace(null, () => auth.changePassword(me, session, 'clave-de-prueba', next, IP), { userId: id, actor: { id, username: 'varias', asSuperadmin: false } });

    await expect(change('clave-de-prueba')).rejects.toMatchObject({ status: 400, message: 'La contraseña nueva debe ser distinta de la que te dieron.' });
    const changed = await change('clave-de-varias-1');

    const after = await owner.user.findUniqueOrThrow({ where: { id } });
    expect(after).toEqual({ ...before, passwordHash: after.passwordHash, mustChangePassword: false, tokenVersion: before.tokenVersion + 1 });
    expect(compareSync('clave-de-varias-1', after.passwordHash!)).toBe(true);
    expect(await inRequest(() => sessionUser(prisma, { sub: id, ver: after.tokenVersion }))).toMatchObject({ mustChangePassword: false });
    expect(changed).toBeDefined();

    await owner.user.update({ where: { id }, data: { passwordHash: given, tokenVersion: before.tokenVersion } });
  });

  it('shows a superadmin every space that is not deleted', async () => {
    const { answer } = await login('raiz');

    expect(answer.spaces).toEqual([summary(1, null), summary(2, null), summary(3, null, { status: 'SUSPENDED' })]);
    const raiz = testUser({ id: ids.raiz, username: 'raiz', superadmin: true, ...NO_SPACE });
    await expect(inRequest(() => auth.spaces(raiz))).resolves.toEqual(answer.spaces);
  });

  it('works in the space each request names, or finds none, as the stored rows say at that moment', async () => {
    const token = { sub: ids.varias, ver: 0 };
    const at = (slug?: string) => inRequest(() => sessionUser(prisma, token, slug));

    await expect(at('espacio-1')).resolves.toMatchObject({ space: spaceOf(1), role: 'AGENT' });
    await expect(at('espacio-2')).resolves.toMatchObject({ space: spaceOf(2), role: 'ADMIN' });
    await expect(at()).resolves.toMatchObject(NO_SPACE);
    for (const slug of ['espacio-3', 'espacio-4', 'no-existe']) await expect(at(slug)).rejects.toMatchObject({ status: 404 });

    await owner.membership.update({ where: { userId_spaceId: { userId: ids.varias, spaceId: 2 } }, data: { active: false } });
    await expect(at('espacio-2')).rejects.toMatchObject({ status: 404 });
    await expect(at()).resolves.toMatchObject({ space: spaceOf(1) });
    await owner.membership.update({ where: { userId_spaceId: { userId: ids.varias, spaceId: 2 } }, data: { active: true } });

    const asRaiz = (slug: string) => inRequest(() => sessionUser(prisma, { sub: ids.raiz, ver: 0 }, slug));
    await expect(asRaiz('espacio-3')).resolves.toMatchObject({ space: spaceOf(3), viaSuperadmin: true });
    await expect(asRaiz('espacio-4')).rejects.toMatchObject({ status: 404 });
  });

  describe('in the audit', () => {
    const row = (action: string, userId: number, spaceId: number | null, details: object | null, asSuperadmin = false) => ({
      action,
      spaceId,
      actorUserId: userId,
      asSuperadmin,
      details,
      ip: IP,
    });

    it('leaves a row in the space a member goes in to, with the login and when they change to it', async () => {
      const rows = await audited(async () => {
        const { session } = await login('varias', 'espacio-1');
        await inRequest(() => auth.enter(session, 'espacio-2'), IP);
        // No row for the space where they could not go in.
        await inRequest(() => auth.enter(session, 'espacio-3'), IP).catch(() => undefined);
      });

      expect(rows).toEqual([
        row('auth.login_succeeded', ids.varias, null, null),
        row('auth.space_entered', ids.varias, 1, { viaSuperadmin: false }),
        row('auth.space_entered', ids.varias, 2, { viaSuperadmin: false }),
      ]);
    });

    // "Auditoría de entradas": the same session tells it again from each of its requests, and from each process of the API.
    it('leaves one row of a superadmin for each space and session, however many times it is told', async () => {
      const rows = await audited(async () => {
        const { session } = await login('raiz', 'espacio-2');
        for (const slug of ['espacio-2', 'espacio-3', 'espacio-2', 'espacio-3']) await inRequest(() => auth.enter(session, slug), IP);
      });

      expect(rows).toEqual([
        row('auth.login_succeeded', ids.raiz, null, null, true),
        row('auth.space_entered', ids.raiz, 2, { viaSuperadmin: true }, true),
        row('auth.space_entered', ids.raiz, 3, { viaSuperadmin: true }, true),
      ]);
    });

    it('says that a right password asked for a space that is not there for them, in their own spaces too', async () => {
      const rows = await audited(() => login('una', 'espacio-2').catch(() => undefined));

      const details = { username: 'una', reason: 'no_space' };
      expect(rows).toEqual([null, 1].map((spaceId) => ({ action: 'auth.login_failed', spaceId, actorUserId: null, asSuperadmin: false, details, ip: IP })));
    });
  });
});
