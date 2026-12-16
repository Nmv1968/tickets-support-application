import { ConflictException, ForbiddenException } from '@nestjs/common';
import { SystemRole } from '@prisma/client';
import type { AuthUser } from '../common/auth';
import type { ScopedClient, ScopedTx } from '../spaces/tenant-prisma';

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
 * change the account of a user asks it too, and so does `editableAccounts`.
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

/** A user as the rule of their account needs them. */
type Account = { id: number; isSuperadmin: boolean };

/**
 * The ids of the `users` whose account `me` may change from the space `spaceId` (docs/multi-tenant.md 4, and
 * Q5 in 9). Only a superadmin changes the one of a superadmin, or of somebody who is in other spaces too:
 * with their password, an administrator of this space would enter wherever they enter. It goes for one's own
 * account as well.
 */
export async function editableAccounts(db: Pick<ScopedClient, '$queryRaw'>, spaceId: number, users: readonly Account[], me: Pick<AuthUser, 'superadmin'>): Promise<ReadonlySet<number>> {
  if (me.superadmin) return new Set(users.map(({ id }) => id));
  const ids = users.filter(({ isSuperadmin }) => !isSuperadmin).map(({ id }) => id);
  if (!ids.length) return new Set();
  // In one query: the list of users asks it of all of them.
  const here = await db.$queryRaw<{ id: number }[]>`SELECT u.id FROM unnest(${ids}::int[]) AS u(id) WHERE app_user_other_spaces(u.id, ${spaceId}::int) = 0`;
  return new Set(here.map(({ id }) => id));
}

/**
 * Refuses an edit of `user` that is not for `me`: of their account, by the rule of `editableAccounts`; of
 * their role or their state in this space, only for a superadmin when they are one. Of anybody else, those
 * two are of the administrators of the space, wherever else they are.
 */
export async function refuseProtectedAccount(tx: ScopedTx, spaceId: number, user: Account, edit: AccountEdit, me: Pick<AuthUser, 'superadmin'>): Promise<void> {
  if (me.superadmin) return;
  const refused = (edit.membership && user.isSuperadmin) || (edit.account && !(await editableAccounts(tx, spaceId, [user], me)).has(user.id));
  if (refused) throw new ForbiddenException(PROTECTED_ACCOUNT_MESSAGE);
}
