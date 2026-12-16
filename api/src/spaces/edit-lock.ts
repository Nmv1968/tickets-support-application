import type { ScopedTx } from './tenant-prisma';

/**
 * Number of the advisory locks of `lockEdit`. The others of the API: 7310, the administrators of a space
 * (users/admins.ts); 7311, the role of the API (db-roles.ts); 7312, the numbers of the cases (ticket-numbers.ts).
 */
export const EDITS_LOCK = 7313;

/** What can be edited twice at once: an entry of a catalog, the settings of a space of one kind, a user, a space. */
export type EditedKind = 'company' | 'assignee' | 'supportType' | 'module' | 'reminders' | 'sla' | 'ai' | 'logo' | 'user' | 'space';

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
