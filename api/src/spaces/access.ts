import { SpaceStatus, SystemRole } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { PERMISSION_KEYS, rolePermissions } from '../common/permissions';
import type { PermissionKey } from '../common/permissions';
import { SpaceNotFoundException } from './space-errors';
import type { ScopedClient } from './tenant-prisma';

// In which space a user works, and what they may do there (docs/multi-tenant.md, 1D and phase 2). The
// login, the guard of every request and the heartbeat of each stream of events ask it here, through
// `sessionUser` (common/auth.ts), so that the three always agree on who may come in, and where.

/**
 * A space somebody may be in: neither deleted nor still being imported (`SpaceStatus.IMPORTING`, phase 6),
 * which is nobody's until its import ends. Its slug and its name are taken meanwhile.
 */
export const OPEN_SPACE = { deletedAt: null, status: { not: SpaceStatus.IMPORTING } } satisfies Prisma.SpaceWhereInput;

/**
 * What says who a user is and where they may work, in one query: the user, and each of their
 * memberships with its role and its space. Read it under `forUser`: a query of a request may not follow
 * `User.memberships` (`ACCESS_RELATIONS` of prisma-extension.ts).
 *
 * Only the memberships that may let them in: neither the ones of a space that is not open (`OPEN_SPACE`) nor
 * the ones they were taken out of. Prisma reads each role in a statement of its own, after the memberships, and the purge of
 * a space, or who deletes a role, may take it away in between. The query would fail, in whatever space its
 * user works.
 */
export const SESSION_USER = {
  id: true,
  username: true,
  name: true,
  active: true,
  isSuperadmin: true,
  mustChangePassword: true,
  tokenVersion: true,
  memberships: {
    where: { removedAt: null, space: OPEN_SPACE },
    orderBy: { spaceId: 'asc' },
    select: {
      active: true,
      removedAt: true,
      role: { select: { id: true, name: true, systemKey: true, permissions: true } },
      space: { select: { id: true, slug: true, name: true, status: true, deletedAt: true } },
    },
  },
} satisfies Prisma.UserSelect;

/** A user as `SESSION_USER` reads it. */
export type SessionUser = Prisma.UserGetPayload<{ select: typeof SESSION_USER }>;

type Access = Pick<SessionUser, 'isSuperadmin' | 'memberships'>;

/** Where a user works and what they may do there. */
export interface SpaceAccess {
  /** Null while no space is chosen and there is more than one to choose from (`spaceAccess`): the rest is then empty. */
  space: { id: number; slug: string; name: string } | null;
  /**
   * The system role of `spaceRole`, null for a role the team made and without a space: what v1 called
   * the role of the user, for the clients that still read it. ADMIN for a superadmin who comes in
   * without a membership.
   */
  role: SystemRole | null;
  /** The role of the membership, null for a superadmin who comes in without one, and without a space. */
  spaceRole: { id: number; name: string; systemKey: SystemRole | null } | null;
  /** What the role lets do, with what each permission implies; everything for a superadmin. */
  permissions: PermissionKey[];
  /** Whether they are in the space only because they are a superadmin, without a membership of it. */
  viaSuperadmin: boolean;
}

/** A space as the list of the ones a user may choose from shows it (`GET /auth/spaces`). */
export interface SpaceSummary {
  id: number;
  slug: string;
  name: string;
  status: SpaceStatus;
  /** The name of their role there, null for a superadmin who is not a member. */
  role: string | null;
  /** Whether they can go in: a member cannot while the space is suspended. */
  enter: boolean;
}

type Membership = Access['memberships'][number];

/** Whether the user is in the space of a membership: active there, not taken out, and the space open (`OPEN_SPACE`). */
const belongs = ({ active, removedAt, space }: Membership): boolean =>
  active && removedAt === null && space.deletedAt === null && space.status !== SpaceStatus.IMPORTING;

/** Whether a membership lets its user in: a suspended space is closed for its members, and not for a superadmin. */
const letsIn = (membership: Membership, superadmin: boolean): boolean => belongs(membership) && (superadmin || membership.space.status === SpaceStatus.ACTIVE);

/** What the user may do in the space of their membership. */
const throughMembership = ({ role, space }: Membership, superadmin: boolean): SpaceAccess => ({
  space: { id: space.id, slug: space.slug, name: space.name },
  role: role.systemKey,
  spaceRole: { id: role.id, name: role.name, systemKey: role.systemKey },
  permissions: superadmin ? [...PERMISSION_KEYS] : rolePermissions(role),
  viaSuperadmin: false,
});

/** Whether the installation has more than one space (`OPEN_SPACE`): from the second one on, the web writes the space in its addresses. */
export async function hasSeveralSpaces(db: Pick<ScopedClient, 'space'>): Promise<boolean> {
  return (await db.space.count({ where: OPEN_SPACE })) > 1;
}

/**
 * Where the user works and what they may do there. Null for one who may not come in at all: who is not
 * a superadmin needs a membership that lets them in.
 *
 * With `slug`, the space the request names (`X-Space`): through their membership or, for a superadmin,
 * through being one, in any open space (`OPEN_SPACE`), suspended or not. Throws the 404 of a space that
 * is not there for them, the same whatever the reason (`SpaceNotFoundException`).
 *
 * Without it, the space that needs no choice: the only one their memberships let them in, as with one
 * space nobody chooses, in the web nor in a client that never heard of them. A superadmin goes in by
 * themselves only when that space is also the only one of the installation (docs/multi-tenant.md, Q16).
 * In any other case, no space: a route that needs one answers 409 (`SpaceRequiredException`).
 */
export async function spaceAccess(db: Pick<ScopedClient, 'space'>, user: Access, slug?: string): Promise<SpaceAccess | null> {
  const superadmin = user.isSuperadmin;
  const usable = user.memberships.filter((membership) => letsIn(membership, superadmin));
  if (usable.length === 0 && !superadmin) return null;

  if (slug !== undefined) {
    const membership = usable.find(({ space }) => space.slug === slug);
    if (membership) return throughMembership(membership, superadmin);
    const space = superadmin ? await db.space.findFirst({ where: { slug, ...OPEN_SPACE }, select: { id: true, slug: true, name: true } }) : null;
    if (!space) throw new SpaceNotFoundException();
    return { space, role: SystemRole.ADMIN, spaceRole: null, permissions: [...PERMISSION_KEYS], viaSuperadmin: true };
  }

  const direct = usable.length === 1 && !(superadmin && (await hasSeveralSpaces(db)));
  return direct ? throughMembership(usable[0], superadmin) : { space: null, role: null, spaceRole: null, permissions: [], viaSuperadmin: false };
}

/** The spaces the user may choose from, by name: the ones they belong to, the suspended ones too, and all of them for a superadmin. Only open ones (`OPEN_SPACE`). */
export async function spaceSummaries(db: Pick<ScopedClient, 'space'>, user: Access): Promise<SpaceSummary[]> {
  const memberships = user.memberships.filter(belongs);
  const spaces = user.isSuperadmin
    ? await db.space.findMany({ where: OPEN_SPACE, select: { id: true, slug: true, name: true, status: true } })
    : memberships.map(({ space }) => space);
  return spaces
    .map(({ id, slug, name, status }) => ({
      id,
      slug,
      name,
      status,
      role: memberships.find(({ space }) => space.id === id)?.role.name ?? null,
      enter: user.isSuperadmin || status === SpaceStatus.ACTIVE,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es') || a.id - b.id);
}
