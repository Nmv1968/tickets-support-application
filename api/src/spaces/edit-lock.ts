import type { ScopedTx } from './tenant-prisma';

/**
 * Number of the advisory locks of `lockEdit`. The others of the API: 7310, the administrators of a space
 * (users/admins.ts); 7311, the role of the API (db-roles.ts); 7312, the numbers of the cases (ticket-numbers.ts);
 * 7314, the last superadmin (users/admins.ts).
 */
const EDITS_LOCK = 7313;

/**
 * What can be edited twice at once: an entry of a catalog, the settings of a space of one kind, a user, a role, the
 * list of roles of a space (a new one, which counts them), a case, a space, which space is the default one.
 *
 * A transaction that takes several takes the users first and the roles after, each the lowest id first
 * (`users/managers.ts`), and the list of roles last: nothing ever waits for what waits for it. A responsible
 * goes before the user it is linked to (`ASSIGNEES`): nothing that holds a user waits for a responsible.
 */
export type EditedKind =
  | 'company'
  | 'assignee'
  | 'supportType'
  | 'module'
  | 'reminders'
  | 'sla'
  | 'ai'
  | 'logo'
  | 'user'
  | 'role'
  | 'roles'
  | 'ticket'
  | 'space'
  | 'defaultSpace';

/**
 * Takes the lock of the edits of one thing until `tx` ends: `lockEdit(tx, 'company', spaceId, id)`, or
 * `lockEdit(tx, 'sla', spaceId)` for what a space has one of. An edit takes it before it reads the values
 * its row of the audit will compare with the new ones. Without it, the second of two opposite edits at
 * once would read the values from before the first one, see no difference, and put them back without a
 * row: the last row of the audit would contradict the database. Not a lock of the row, because a
 * setting has none until it is first saved. Two things with the same hash only wait for each other.
 */
export async function lockEdit(tx: ScopedTx, kind: EditedKind, ...ids: number[]): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${EDITS_LOCK}::int, hashtext(${[kind, ...ids].join(':')}))`;
}

/**
 * Holds the edits of one thing back until `tx` ends, for a transaction that needs it to stay as it is and does
 * not change it: `lockEdit` waits for it, and it for `lockEdit`. Any number of these go on at once.
 */
export async function holdEdits(tx: ScopedTx, kind: EditedKind, ...ids: number[]): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${EDITS_LOCK}::int, hashtext(${[kind, ...ids].join(':')}))`;
}
