import { ForbiddenException } from '@nestjs/common';
import { SystemRole } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { noPermission, sessionOver } from '../common/auth';
import { rolePermissions } from '../common/permissions';
import { sessionStands } from '../common/session-token';
import type { TokenPayload } from '../common/session-token';
import { holdEdits, lockEdit } from '../spaces/edit-lock';
import type { ScopedTx } from '../spaces/tenant-prisma';

// Who manages the users and the roles of a space, looked at again in the transaction of what they do, and how
// far they may go: nobody gives away what they do not have (docs/multi-tenant.md 4).

/** What a role lets do, as its row says: `rolePermissions` reads it. */
export type RoleRights = Pick<Prisma.SpaceRoleGetPayload<object>, 'systemKey' | 'permissions'>;

/** Who manages the users of the space, as `stillManages` found them. */
export interface Manager {
  superadmin: boolean;
  /** Their role in the space. Null for a superadmin, who manages it with a membership or without one. */
  role: RoleRights | null;
}

/** The roles a transaction needs to stay as they are until it ends (`hold`; null and undefined name none), and the one it changes (`edit`). */
export interface RoleLocks {
  hold?: readonly (number | null | undefined)[];
  edit?: number;
}

/**
 * Takes the locks of some roles of the space, the lowest id first, after the ones of the users: with one order
 * for every transaction, no two ever wait for each other. Nothing of a role is read before it.
 */
export async function lockRoles(tx: ScopedTx, spaceId: number, { hold = [], edit }: RoleLocks): Promise<void> {
  const ids = new Set([...hold, edit].filter((id) => id != null));
  for (const id of [...ids].sort((a, b) => a - b)) await (id === edit ? lockEdit : holdEdits)(tx, 'role', spaceId, id);
}

/**
 * What the guard let `session` do, checked again in the transaction that does it: while a password was hashed or
 * a lock waited for, somebody may have revoked who asks, deactivated them, given them another password, taken
 * them out of the space or of its administrators, or taken the permission away from their role. The first ones
 * are edits of their account (`lockEdit`), so once they are held back (`holdEdits`, which the caller does) the
 * answer is good until the commit; the last one is an edit of their role, which is held back here, with the
 * roles of `locks`: in one go, for the order of `lockRoles`. 401 when the session is over, 403 for who no longer
 * manages the users of the space.
 */
export async function stillManages(tx: ScopedTx, spaceId: number, session: TokenPayload, locks: RoleLocks = {}): Promise<Manager> {
  const user = await tx.user.findUnique({ where: { id: session.sub }, select: { active: true, isSuperadmin: true, tokenVersion: true } });
  if (!sessionStands(user, session)) throw sessionOver();
  // Which role they have does not change meanwhile: giving somebody another one is an edit of their account.
  const member = user.isSuperadmin
    ? null
    : await tx.membership.findUnique({ where: { userId_spaceId: { userId: session.sub, spaceId }, active: true, removedAt: null }, select: { roleId: true } });
  await lockRoles(tx, spaceId, { ...locks, hold: [...(locks.hold ?? []), member?.roleId] });
  if (user.isSuperadmin) return { superadmin: true, role: null };
  const role = member && (await tx.spaceRole.findUnique({ where: { id: member.roleId }, select: { systemKey: true, permissions: true } }));
  if (!role || !rolePermissions(role).includes('usuarios.gestionar')) throw await noPermission(tx, role);
  return { superadmin: false, role };
}

/** The 403s of who would give, or take away, more than they have. */
export const BEYOND_MESSAGES = {
  give: 'No puedes dar a alguien un rol con permisos que tú no tienes.',
  user: 'No puedes cambiar a alguien cuyo rol tiene permisos que tú no tienes.',
  role: 'No puedes crear, cambiar ni eliminar un rol con permisos que tú no tienes.',
} as const;

/**
 * Refuses what `me` would do with a role, or with somebody who has it, when it lets do something theirs does not.
 * Who manages the users with a role of the team would otherwise give themselves the rest: with a new role, with
 * Administrador for somebody else, or with another password for an administrator. An administrator and a
 * superadmin have everything; and the first one has more than the 11 permissions (`SpaceAdmin`), so a role
 * with all of them does not reach Administrador.
 */
export function refuseBeyond(me: Manager, role: RoleRights, what: keyof typeof BEYOND_MESSAGES): void {
  if (me.superadmin || me.role?.systemKey === SystemRole.ADMIN) return;
  const mine = me.role ? rolePermissions(me.role) : [];
  if (role.systemKey === SystemRole.ADMIN || !rolePermissions(role).every((key) => mine.includes(key))) throw new ForbiddenException(BEYOND_MESSAGES[what]);
}
