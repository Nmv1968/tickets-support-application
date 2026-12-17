import { ConflictException, ForbiddenException } from '@nestjs/common';
import { SystemRole } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { SUPERADMIN_ONLY_MESSAGE, sessionOver } from '../common/auth';
import { sessionStands } from '../common/session-token';
import type { TokenPayload } from '../common/session-token';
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
 * what the first did. 7311 is the lock of db-roles.ts, 7312 the one of the numbering of the cases, 7313 the one
 * of the edits (`lockEdit`) and 7314 `SUPERADMINS_LOCK`.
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

/**
 * Number of the database lock taken by what makes a superadmin or may take one away, and by every other
 * change of the console, which only they may do: there is one, as the superadmins are of the whole
 * installation. Two who revoke each other at the same moment go one after the other, as with `ADMINS_LOCK`.
 */
export const SUPERADMINS_LOCK = 7314;

/** The lock of the superadmins alone, for a change of the console that no session asks for: the command line of the server. */
export async function holdConsole(tx: ScopedTx): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SUPERADMINS_LOCK}::bigint)`;
}

/**
 * Takes the lock of the superadmins until `tx` ends, for `session`, the one of the superadmin who asks. Before
 * any other lock (7314, 7310, 7313), and before anything is read. Then checks again what the guard did: while
 * this waited, another superadmin may have revoked them, deactivated them or given them another password, as
 * with an account somebody stole. 401 when that ended the session, and 403 when they are not one any more.
 */
export async function lockSuperadmins(tx: ScopedTx, session: TokenPayload): Promise<void> {
  await holdConsole(tx);
  const user = await tx.user.findUnique({ where: { id: session.sub }, select: { active: true, isSuperadmin: true, tokenVersion: true } });
  if (!sessionStands(user, session)) throw sessionOver();
  if (!user.isSuperadmin) throw new ForbiddenException(SUPERADMIN_ONLY_MESSAGE);
}

/** The 409 of an edit that would leave the installation without a superadmin who can log in. */
export const LAST_SUPERADMIN_MESSAGE = 'Debe quedar al menos un superadministrador que pueda iniciar sesión. Haz superadministrador a otra persona antes.';

/** Refuses what takes the superadmin `id` away when no other one can log in (`WORKING_SUPERADMIN`). Under `lockSuperadmins`. */
export async function refuseLastSuperadmin(tx: ScopedTx, id: number): Promise<void> {
  if ((await tx.user.count({ where: { ...WORKING_SUPERADMIN, id: { not: id } } })) === 0) throw new ConflictException(LAST_SUPERADMIN_MESSAGE);
}
