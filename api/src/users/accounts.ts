import { ConflictException, ForbiddenException } from '@nestjs/common';
import { SystemRole } from '@prisma/client';
import type { AuthUser } from '../common/auth';
import type { ScopedTx } from '../spaces/tenant-prisma';

// The account of a user is global: one username, one name and one password for every space they are
// in (docs/multi-tenant.md 2). What the users of Configuración and the seed do with it, beyond the
// membership of one space, is here.

/** What a new account is made with. Left out, a flag is false. */
export interface NewAccount {
  /** As `loginName` writes it. */
  username: string;
  name: string;
  passwordHash: string;
  isSuperadmin?: boolean;
  isAssistant?: boolean;
  /** They have to change the password they were given: only for one the console gave them, and never for an assistant. */
  mustChangePassword?: boolean;
}

/**
 * Makes a user in no space, and answers the id. It is taken from the sequence first, and the user goes in
 * without being read back (`createMany`): until they have a membership, the policies of the database show
 * a new user to no space, and an INSERT … RETURNING of a row one may not see fails (docs/multi-tenant.md
 * 3.5). The flags `isSuperadmin` and `isAssistant` need the console (`asConsole`, or `withSpace` with
 * `{ console: true }`).
 */
export async function createUser(tx: ScopedTx, account: NewAccount): Promise<number> {
  const [{ id }] = await tx.$queryRaw<{ id: number }[]>`SELECT nextval(pg_get_serial_sequence('"User"', 'id'))::int AS id`;
  await tx.user.createMany({ data: [{ ...account, id }] });
  return id;
}

/** Makes a user (`createUser`) and their membership of the space `spaceId` with the role `roleId`, and answers the id. */
export async function createAccount(tx: ScopedTx, spaceId: number, account: NewAccount, roleId: number): Promise<number> {
  const id = await createUser(tx, account);
  await tx.membership.create({ data: { userId: id, spaceId, roleId } });
  return id;
}

/**
 * How many spaces other than `spaceId` the user `userId` has a membership in, in any state: where they
 * were deactivated or taken out, their name still shows as an author, and they may come back. A function
 * of the database counts them (docs/multi-tenant.md 3.5), and only the number comes out of it: neither the
 * models nor SQL written here see a membership of another space. The policy that lets an administrator
 * change the account of a user asks it too.
 */
export async function otherSpacesOf(tx: ScopedTx, userId: number, spaceId: number): Promise<number> {
  const [{ count }] = await tx.$queryRaw<{ count: number }[]>`SELECT app_user_other_spaces(${userId}::int, ${spaceId}::int) AS count`;
  return count;
}

/** The 409 of another role than Agente for the user of the MCP server, from the space and from the console alike. */
export function refuseAssistantRole(user: { isAssistant: boolean }, role: { systemKey: SystemRole | null }): void {
  if (user.isAssistant && role.systemKey !== SystemRole.AGENT) throw new ConflictException('El usuario del asistente siempre tiene el rol Agente.');
}

/** The 403 of an edit that only a superadmin may do. */
export const PROTECTED_ACCOUNT_MESSAGE = 'Solo un superadministrador puede cambiar esta cuenta.';

/** Which parts of an account an edit writes. */
export interface AccountEdit {
  /** The name, the password or `User.active`: the same ones in every space. */
  account: boolean;
  /** The role or the state in this space. */
  membership: boolean;
}

/**
 * Who may change an account from the space `spaceId` (docs/multi-tenant.md 4, and Q5 in 9). Only a
 * superadmin changes a superadmin, in anything, or the account of somebody who is in other spaces too:
 * with their password, an administrator of this space would enter wherever they enter. Their role and
 * their state in this space are still of its administrators. The whole rule is in this function, and it
 * goes for one's own account as well.
 */
export async function refuseProtectedAccount(tx: ScopedTx, spaceId: number, user: { id: number; isSuperadmin: boolean }, edit: AccountEdit, me: Pick<AuthUser, 'superadmin'>): Promise<void> {
  if (me.superadmin) return;
  const refused = user.isSuperadmin ? edit.account || edit.membership : edit.account && (await otherSpacesOf(tx, user.id, spaceId)) > 0;
  if (refused) throw new ForbiddenException(PROTECTED_ACCOUNT_MESSAGE);
}
