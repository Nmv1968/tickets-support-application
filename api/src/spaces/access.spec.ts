import { PERMISSION_KEYS, SYSTEM_PERMISSIONS } from '../common/permissions';
import { storedMembership, storedUser } from '../common/testing';
import { SESSION_USER, spaceAccess } from './access';
import type { SessionUser } from './access';
import { setDefaultSpaceId } from './current-space';
import type { TenantPrisma } from './tenant-prisma';

type Membership = SessionUser['memberships'][number];

/** A usable membership of the space `id`, as an agent unless `overrides` says. */
const memberOf = (id: number, overrides: Partial<Membership> = {}): Membership =>
  storedMembership('AGENT', { space: { id, slug: `espacio-${id}`, name: `Espacio ${id}`, status: 'ACTIVE', deletedAt: null }, ...overrides });

/** A database with these spaces, and what was asked of it. */
function spacesDb(...ids: number[]) {
  const findFirst = jest.fn(({ where }: { where: { id: number } }) =>
    Promise.resolve(ids.includes(where.id) ? { id: where.id, slug: `espacio-${where.id}`, name: `Espacio ${where.id}` } : null),
  );
  return { findFirst, db: { space: { findFirst } } as unknown as TenantPrisma };
}

/** The id of the space `user` works in, or null when they may not come in. */
async function spaceOf(user: SessionUser): Promise<number | null> {
  const { db, findFirst } = spacesDb();
  const access = await spaceAccess(db, user);
  // Where a member works is known from the first query.
  expect(findFirst).not.toHaveBeenCalled();
  return access?.space?.id ?? null;
}

describe('where a user works', () => {
  afterEach(() => setDefaultSpaceId(undefined));

  it('is the space of the only membership they can use, the default one or not', async () => {
    setDefaultSpaceId(1);

    expect(await spaceOf(storedUser({ memberships: [memberOf(1)] }))).toBe(1);
    expect(await spaceOf(storedUser({ memberships: [memberOf(7)] }))).toBe(7);
    expect(await spaceOf(storedUser({ memberships: [memberOf(1, { active: false }), memberOf(7)] }))).toBe(7);
  });

  // Only made by hand in the database until phase 2 lets the user choose.
  it('is the default space for who has several, or the first one of them by id when they are not in it', async () => {
    const user = storedUser({ memberships: [memberOf(2), memberOf(3), memberOf(5)] });

    setDefaultSpaceId(3);
    expect(await spaceOf(user)).toBe(3);
    setDefaultSpaceId(9);
    expect(await spaceOf(user)).toBe(2);
    setDefaultSpaceId(null);
    expect(await spaceOf(user)).toBe(2);
    // Which is the order the query gives them in.
    expect(SESSION_USER.memberships.orderBy).toEqual({ spaceId: 'asc' });
  });

  const space = memberOf(1).space;
  it.each([
    ['no membership', []],
    ['one that an administrator deactivated', [memberOf(1, { active: false })]],
    ['one they were taken out of', [memberOf(1, { removedAt: new Date() })]],
    ['one of a suspended space', [memberOf(1, { space: { ...space, status: 'SUSPENDED' } })]],
    ['one of a deleted space', [memberOf(1, { space: { ...space, deletedAt: new Date() } })]],
  ] satisfies [string, Membership[]][])('is nowhere with %s', async (_case, memberships) => {
    setDefaultSpaceId(1);

    expect(await spaceOf(storedUser({ memberships }))).toBeNull();
  });
});

describe('what a user may do there', () => {
  afterEach(() => setDefaultSpaceId(undefined));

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

    expect(await spaceAccess(spacesDb().db, storedUser({ memberships: [memberOf(1, { role })] }))).toMatchObject({
      role: null,
      spaceRole: { id: 9, name: 'Supervisión', systemKey: null },
      permissions: ['casos.ver', 'casos.cerrar'],
    });
  });

  it('is everything for a superadmin, in the space of their membership and with the role they have there', async () => {
    const user = storedUser({ isSuperadmin: true, memberships: [memberOf(4)] });
    setDefaultSpaceId(1);
    const { db, findFirst } = spacesDb(1);

    expect(await spaceAccess(db, user)).toMatchObject({
      space: { id: 4 },
      role: 'AGENT',
      spaceRole: { systemKey: 'AGENT' },
      permissions: PERMISSION_KEYS,
      viaSuperadmin: false,
    });
    expect(findFirst).not.toHaveBeenCalled();
  });
});

describe('a superadmin without a membership they can use', () => {
  afterEach(() => setDefaultSpaceId(undefined));

  it.each([
    ['none', []],
    ['one deactivated', [memberOf(2, { active: false })]],
  ] satisfies [string, Membership[]][])('works in the default space, with every permission and no role of it: %s', async (_case, memberships) => {
    const user = storedUser({ isSuperadmin: true, memberships });
    setDefaultSpaceId(3);
    const { db, findFirst } = spacesDb(3);

    expect(await spaceAccess(db, user)).toEqual({
      space: { id: 3, slug: 'espacio-3', name: 'Espacio 3' },
      role: 'ADMIN',
      spaceRole: null,
      permissions: PERMISSION_KEYS,
      viaSuperadmin: true,
    });
    // A suspended space too, which a superadmin may enter, but not a deleted one.
    expect(findFirst.mock.calls).toEqual([[{ where: { id: 3, deletedAt: null }, select: { id: true, slug: true, name: true } }]]);
  });

  // They can still log in to see what is wrong: only what needs a space fails.
  it.each([
    ['has no default space', null],
    ['deleted it since the API started', 8],
  ])('works in none when the installation %s', async (_case, defaultSpace) => {
    setDefaultSpaceId(defaultSpace);

    expect(await spaceAccess(spacesDb().db, storedUser({ isSuperadmin: true, memberships: [] }))).toMatchObject({ space: null, role: 'ADMIN', viaSuperadmin: true });
  });
});
