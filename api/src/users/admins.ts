import { SystemRole } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import type { ScopedTx } from '../spaces/tenant-prisma';

/**
 * An administrator of the space `spaceId` who can log in: someone who can still manage its users and
 * its settings. The API never leaves a space without one (`UsersService.update`).
 */
export const workingSpaceAdmin = (spaceId: number): Prisma.MembershipWhereInput => ({
  spaceId,
  active: true,
  removedAt: null,
  role: { systemKey: SystemRole.ADMIN },
  user: { active: true, passwordHash: { not: null } },
});

/**
 * A superadmin who can log in, member of a space or not. When there is none, the start-up looks for
 * one in the user of ADMIN_USERNAME (`SeedService`).
 */
export const WORKING_SUPERADMIN = { isSuperadmin: true, active: true, passwordHash: { not: null } } satisfies Prisma.UserWhereInput;

/**
 * Number of the database lock taken by the edits of the role or the state of a membership, which are
 * the ones that can take an administrator away. Two administrators who demote each other at the same
 * moment would each still see the other and leave none; one after the other, the second one sees
 * what the first did. 7311 is the lock of db-roles.ts and 7312 the one of the numbering of the cases.
 */
export const ADMINS_LOCK = 7310;

/**
 * Takes the lock of the administrators of the space `spaceId` until `tx` ends. One lock per space
 * (docs/multi-tenant.md 3.3): the edits of one space never wait for those of another. Before anything
 * is read, so that what `tx` reads of the memberships is what the edit before it left.
 */
export async function lockAdmins(tx: ScopedTx, spaceId: number): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMINS_LOCK}::int, ${spaceId}::int)`;
}
