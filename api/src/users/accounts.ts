import { ForbiddenException } from '@nestjs/common';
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
}

/**
 * Makes a user and their membership of the space `spaceId` with the role `roleId`, and answers the id.
 * The id is taken from the sequence first, and the user goes in without being read back
 * (`createMany`): until the membership exists, the policies of phase 1F show a new user to no space,
 * and an INSERT … RETURNING of a row one may not see fails (docs/multi-tenant.md 3.5).
 */
export async function createAccount(tx: ScopedTx, spaceId: number, account: NewAccount, roleId: number): Promise<number> {
  const [{ id }] = await tx.$queryRaw<{ id: number }[]>`SELECT nextval(pg_get_serial_sequence('"User"', 'id'))::int AS id`;
  await tx.user.createMany({ data: [{ ...account, id }] });
  await tx.membership.create({ data: { userId: id, spaceId, roleId } });
  return id;
}

/**
 * How many spaces other than `spaceId` the user `userId` has a membership in, in any state: where they
 * were deactivated or taken out, their name still shows as an author, and they may come back. Raw SQL
 * with no filter of the space, on purpose: the models only answer about the space of the context. Only
 * a number comes out of it. Phase 1F replaces it with the function app_user_other_spaces (SECURITY
 * DEFINER, docs/multi-tenant.md 3.5), because its policies hide those rows from a space.
 */
export async function otherSpacesOf(tx: ScopedTx, userId: number, spaceId: number): Promise<number> {
  const [{ count }] = await tx.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM "Membership" WHERE "userId" = ${userId}::int AND "spaceId" <> ${spaceId}::int`;
  return count;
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
export async function refuseProtectedAccount(tx: ScopedTx, spaceId: number, user: { id: number; isSuperadmin: boolean }, edit: AccountEdit, me: AuthUser): Promise<void> {
  if (me.superadmin) return;
  const refused = user.isSuperadmin ? edit.account || edit.membership : edit.account && (await otherSpacesOf(tx, user.id, spaceId)) > 0;
  if (refused) throw new ForbiddenException(PROTECTED_ACCOUNT_MESSAGE);
}
