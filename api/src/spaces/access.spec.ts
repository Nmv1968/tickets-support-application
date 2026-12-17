import { PERMISSION_KEYS, SYSTEM_PERMISSIONS } from '../common/permissions';
import { NO_SPACE, memberOf, spaceOf, spaceTable, storedMembership, storedSpace, storedUser } from '../common/testing';
import { SESSION_USER, hasSeveralSpaces, spaceAccess, spaceSummaries } from './access';
import type { SessionUser } from './access';
import { SPACE_NOT_FOUND, SPACE_REQUIRED, SpaceNotFoundException, SpaceRequiredException } from './space-errors';
import type { TenantPrisma } from './tenant-prisma';

type Membership = SessionUser['memberships'][number];

const SUSPENDED = storedSpace(3, { status: 'SUSPENDED' });
const DELETED = storedSpace(4, { deletedAt: new Date() });
const IMPORTING = storedSpace(5, { status: 'IMPORTING' });
/** The spaces 1 and 2 in use, the 3 suspended, the 4 deleted and the 5 still being imported. */
const FIVE = [storedSpace(1), storedSpace(2), SUSPENDED, DELETED, IMPORTING];

/** A database with these spaces, and what was asked of it. */
function spacesDb(...spaces: ReturnType<typeof storedSpace>[]) {
  const space = spaceTable(...spaces);
  return { space, db: { space } as unknown as TenantPrisma };
}

const superadmin = (...memberships: Membership[]) => storedUser({ isSuperadmin: true, memberships });

/** The id of the space `user` works in, null for who is in none yet, or 'out' for who may not come in. */
async function worksIn(user: SessionUser, slug?: string, spaces = FIVE): Promise<number | null | 'out'> {
  const access = await spaceAccess(spacesDb(...spaces).db, user, slug);
  return access ? (access.space?.id ?? null) : 'out';
}

describe('where a user works', () => {
  it('is the space of the only membership they can use, without asking for anything else', async () => {
    const { db, space } = spacesDb(...FIVE);

    for (const memberships of [[memberOf(2)], [memberOf(1, 'AGENT', { active: false }), memberOf(2), memberOf(3, 'AGENT', { space: SUSPENDED })]]) {
      expect((await spaceAccess(db, storedUser({ memberships })))?.space).toEqual(spaceOf(2));
    }

    // Where a member works is known from the query of the session.
    for (const query of Object.values(space)) expect(query).not.toHaveBeenCalled();
  });

  it('is the one the request names when they have several, and none while it names none', async () => {
    const user = storedUser({ memberships: [memberOf(1), memberOf(2)] });

    expect(await worksIn(user, 'espacio-1')).toBe(1);
    expect(await worksIn(user, 'espacio-2')).toBe(2);
    expect(await spaceAccess(spacesDb(...FIVE).db, user)).toEqual(NO_SPACE);
  });

  it.each([
    ['no membership', []],
    ['one that an administrator deactivated', [memberOf(1, 'AGENT', { active: false })]],
    ['one they were taken out of', [memberOf(1, 'AGENT', { removedAt: new Date() })]],
    ['one of a suspended space', [storedMembership('AGENT', { space: SUSPENDED })]],
    ['one of a deleted space', [storedMembership('AGENT', { space: DELETED })]],
    ['one of a space being imported', [storedMembership('AGENT', { space: IMPORTING })]],
  ] satisfies [string, Membership[]][])('is nowhere with %s, whatever the request names', async (_case, memberships) => {
    expect(await worksIn(storedUser({ memberships }))).toBe('out');
    expect(await worksIn(storedUser({ memberships }), 'espacio-1')).toBe('out');
  });

  it.each([
    ['does not exist', 'otro'],
    ['was deleted', 'espacio-4'],
    ['is suspended', 'espacio-3'],
    ['is being imported', 'espacio-5'],
    ['is of others', 'espacio-1'],
  ])('is a 404 when the one the request names %s, the same for all of them', async (_case, slug) => {
    const user = storedUser({ memberships: [memberOf(2), storedMembership('AGENT', { space: SUSPENDED }), storedMembership('AGENT', { space: DELETED }), storedMembership('AGENT', { space: IMPORTING })] });

    const refused = await worksIn(user, slug).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(SpaceNotFoundException);
    expect((refused as SpaceNotFoundException).getResponse()).toEqual({
      statusCode: 404,
      error: 'Not Found',
      code: SPACE_NOT_FOUND,
      message: 'Ese espacio no existe o no tienes acceso a él.',
    });
  });

  it('is read from the memberships in the order of their spaces, without the ones of a space that is not open nor the ones they were taken out of', () => {
    expect([SESSION_USER.memberships.orderBy, SESSION_USER.memberships.where]).toEqual([
      { spaceId: 'asc' },
      { removedAt: null, space: { deletedAt: null, status: { not: 'IMPORTING' } } },
    ]);
  });
});

describe('what a user may do there', () => {
  it('is what their system role lets do, from the code and not from the row of the role', async () => {
    const { db } = spacesDb();

    expect(await spaceAccess(db, storedUser({ memberships: [storedMembership('AGENT')] }))).toEqual({
      space: { id: 1, slug: 'espacio-1', name: 'Espacio 1' },
      role: 'AGENT',
      spaceRole: { id: 2, name: 'Agente', systemKey: 'AGENT' },
      permissions: SYSTEM_PERMISSIONS.AGENT,
      viaSuperadmin: false,
    });
    expect(await spaceAccess(db, storedUser())).toMatchObject({ role: 'ADMIN', permissions: PERMISSION_KEYS });
  });

  it('is what the row of a role of the team says, with what each permission implies', async () => {
    const role = { id: 9, name: 'Supervisión', systemKey: null, permissions: ['CASOS_CERRAR' as const] };

    expect(await spaceAccess(spacesDb().db, storedUser({ memberships: [memberOf(1, 'AGENT', { role })] }))).toMatchObject({
      role: null,
      spaceRole: { id: 9, name: 'Supervisión', systemKey: null },
      permissions: ['casos.ver', 'casos.cerrar'],
    });
  });

  it('is what the role of that space says, and not the one of another', async () => {
    const user = storedUser({ memberships: [memberOf(1, 'ADMIN'), memberOf(2)] });

    expect(await spaceAccess(spacesDb(...FIVE).db, user, 'espacio-2')).toMatchObject({ role: 'AGENT', permissions: SYSTEM_PERMISSIONS.AGENT });
  });
});

describe('a superadmin', () => {
  it('works in any space that is not deleted, suspended or not, with every permission and no role of it', async () => {
    for (const id of [1, 3]) {
      expect(await spaceAccess(spacesDb(...FIVE).db, superadmin(), `espacio-${id}`)).toEqual({
        space: spaceOf(id),
        role: 'ADMIN',
        spaceRole: null,
        permissions: PERMISSION_KEYS,
        viaSuperadmin: true,
      });
    }
    await expect(worksIn(superadmin(), 'espacio-4')).rejects.toThrow(SpaceNotFoundException);
    await expect(worksIn(superadmin(), 'otro')).rejects.toThrow(SpaceNotFoundException);
  });

  it('has the role of their membership where they have one they can use, and every permission', async () => {
    const { db } = spacesDb(...FIVE);

    expect(await spaceAccess(db, superadmin(memberOf(2)), 'espacio-2')).toMatchObject({
      space: { id: 2 },
      role: 'AGENT',
      permissions: PERMISSION_KEYS,
      viaSuperadmin: false,
    });
    expect(await spaceAccess(db, superadmin(storedMembership('AGENT', { space: SUSPENDED })), 'espacio-3')).toMatchObject({ role: 'AGENT', viaSuperadmin: false });
    expect(await spaceAccess(db, superadmin(memberOf(2, 'AGENT', { active: false })), 'espacio-2')).toMatchObject({
      role: 'ADMIN',
      spaceRole: null,
      viaSuperadmin: true,
    });
  });

  // docs/multi-tenant.md, Q16: they go in by themselves only where there is nothing to choose.
  it('chooses the space, unless it is the only one of the installation and they are a member of it', async () => {
    const one = [storedSpace(1), DELETED];

    expect(await worksIn(superadmin(memberOf(1)), undefined, one)).toBe(1);
    expect(await worksIn(superadmin(memberOf(1)), undefined, [storedSpace(1), SUSPENDED])).toBeNull();
    expect(await worksIn(superadmin(), undefined, one)).toBeNull();
    expect(await worksIn(superadmin(), undefined, [])).toBeNull();
    expect(await spaceAccess(spacesDb(...FIVE).db, superadmin())).toEqual(NO_SPACE);
  });
});

describe('the spaces to choose from', () => {
  const summary = (id: number, role: string | null, overrides: object = {}) => ({ ...spaceOf(id), status: 'ACTIVE', role, enter: true, ...overrides });

  it('are the ones of the user, with their role in each one, and the suspended ones, where they cannot go in', async () => {
    const { db, space } = spacesDb(...FIVE);
    const user = storedUser({
      memberships: [
        memberOf(1, 'ADMIN'),
        memberOf(2, 'AGENT', { removedAt: new Date() }),
        storedMembership('AGENT', { space: SUSPENDED }),
        storedMembership('AGENT', { space: DELETED }),
        storedMembership('AGENT', { space: IMPORTING }),
      ],
    });

    expect(await spaceSummaries(db, user)).toEqual([summary(1, 'Administrador'), summary(3, 'Agente', { status: 'SUSPENDED', enter: false })]);
    expect(space.findMany).not.toHaveBeenCalled();
  });

  it('are all of them for a superadmin, with the role of the ones they belong to', async () => {
    expect(await spaceSummaries(spacesDb(...FIVE).db, superadmin(memberOf(2)))).toEqual([
      summary(1, null),
      summary(2, 'Agente'),
      summary(3, null, { status: 'SUSPENDED' }),
    ]);
  });

  it('come by name, as it is read in Spanish', async () => {
    const named = (id: number, name: string) => storedSpace(id, { name });
    const db = spacesDb(named(1, 'Zona Norte'), named(2, 'Ñandú'), named(3, 'acme'), named(4, 'Ágora'), named(5, 'Nube')).db;

    expect((await spaceSummaries(db, superadmin())).map(({ name }) => name)).toEqual(['acme', 'Ágora', 'Nube', 'Ñandú', 'Zona Norte']);
  });
});

describe('whether there is more than one space', () => {
  it('counts the suspended ones and neither the deleted ones nor the ones being imported', async () => {
    expect(await hasSeveralSpaces(spacesDb(storedSpace(1), DELETED, IMPORTING).db)).toBe(false);
    expect(await hasSeveralSpaces(spacesDb(storedSpace(1), SUSPENDED).db)).toBe(true);
    expect(await hasSeveralSpaces(spacesDb().db)).toBe(false);
  });
});

describe('a request that needs a space and names none', () => {
  it('is a 409 with a code a program can read', () => {
    expect(new SpaceRequiredException().getResponse()).toEqual({ statusCode: 409, error: 'Conflict', code: SPACE_REQUIRED, message: 'Elige un espacio para continuar.' });
  });
});
