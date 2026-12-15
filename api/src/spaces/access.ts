import { SpaceStatus, SystemRole } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { PERMISSION_KEYS, rolePermissions } from '../common/permissions';
import type { PermissionKey } from '../common/permissions';
import { defaultSpaceIdOrNull } from './current-space';
import type { ScopedClient } from './tenant-prisma';

// In which space a user works, and what they may do there (docs/multi-tenant.md 1D). The login, the
// guard of every request and the heartbeat of each stream of events ask it here, through `sessionUser`
// (common/auth.ts), so that the three always agree on who may come in.

/**
 * What says who a user is and where they may work, in one query: the user, and each of their
 * memberships with its role and its space. Read it under `forUser`: a query of a request may not follow
 * `User.memberships` (`ACCESS_RELATIONS` of prisma-extension.ts).
 */
export const SESSION_USER = {
  id: true,
  username: true,
  name: true,
  active: true,
  isSuperadmin: true,
  tokenVersion: true,
  memberships: {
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
  /** Null only for a superadmin of an installation without a default space, who is a member of none. */
  space: { id: number; slug: string; name: string } | null;
  /**
   * The system role of `spaceRole`, null for a role the team made: what v1 called the role of the
   * user, for the clients that still read it. ADMIN for a superadmin who comes in without a membership.
   */
  role: SystemRole | null;
  /** The role of the membership, null for a superadmin who comes in without one. */
  spaceRole: { id: number; name: string; systemKey: SystemRole | null } | null;
  /** What the role lets do, with what each permission implies; everything for a superadmin. */
  permissions: PermissionKey[];
  /** Whether they are in the space only because they are a superadmin, without a membership of it. */
  viaSuperadmin: boolean;
}

/** Whether a membership lets its user in: active, not taken out, and of a space that is neither suspended nor deleted. */
const isUsable = ({ active, removedAt, space }: Access['memberships'][number]): boolean =>
  active && removedAt === null && space.deletedAt === null && space.status === SpaceStatus.ACTIVE;

/**
 * The membership a user works with: the only usable one. Until phase 2 lets them choose, the few with
 * several (made by hand in the database) work in the default space if they are in it, and if not in
 * the one with the lowest id (`SESSION_USER` gives them in that order). Null without a usable one.
 */
function membershipInUse(user: Access): Access['memberships'][number] | null {
  const usable = user.memberships.filter(isUsable);
  return usable.find(({ space }) => space.id === defaultSpaceIdOrNull()) ?? usable.at(0) ?? null;
}

/**
 * Where the user works and what they may do there, or null for one who may not come in: who is not a
 * superadmin needs a usable membership. A superadmin without a usable membership goes to the default space, suspended or not, which is read
 * here: the only case that asks the database for something more.
 */
export async function spaceAccess(db: Pick<ScopedClient, 'space'>, user: Access): Promise<SpaceAccess | null> {
  const membership = membershipInUse(user);
  if (membership) {
    const { role, space } = membership;
    return {
      space: { id: space.id, slug: space.slug, name: space.name },
      role: role.systemKey,
      spaceRole: { id: role.id, name: role.name, systemKey: role.systemKey },
      permissions: user.isSuperadmin ? [...PERMISSION_KEYS] : rolePermissions(role),
      viaSuperadmin: false,
    };
  }
  if (!user.isSuperadmin) return null;
  const id = defaultSpaceIdOrNull();
  const space = id === null ? null : await db.space.findFirst({ where: { id, deletedAt: null }, select: { id: true, slug: true, name: true } });
  return { space, role: SystemRole.ADMIN, spaceRole: null, permissions: [...PERMISSION_KEYS], viaSuperadmin: true };
}
