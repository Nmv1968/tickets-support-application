import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../common/auth';
import { rolePermissions } from '../common/permissions';
import type { ScopedTx } from '../spaces/tenant-prisma';
import type { AssigneeChange } from '../tickets/ticket-update';

/** What the bell reads of the membership of the user of a responsible: whether it may tell them anything. */
const RECIPIENT = {
  id: true,
  userId: true,
  membership: {
    select: {
      active: true,
      removedAt: true,
      role: { select: { systemKey: true, permissions: true } },
      user: { select: { active: true, isSuperadmin: true, isAssistant: true } },
    },
  },
} satisfies Prisma.AssigneeSelect;

type LinkedResponsible = Prisma.AssigneeGetPayload<{ select: typeof RECIPIENT }>;

/**
 * Whether the user of a responsible is somebody the bell tells of a case: in the space and active there and
 * everywhere, and able to see its cases, through their role or as a superadmin. The link of a responsible
 * stays when its user leaves the space or is deactivated (`ASSIGNEES`): it counts only while this holds.
 * Never the assistant, who attends no case: the API links no responsible to it (`ASSISTANT_REFUSED`), and the
 * start-up takes the link from an account it makes the assistant (`SeedService`): a link left by a change made
 * straight in the database tells it nothing either.
 */
function mayBeTold({ membership }: LinkedResponsible): boolean {
  if (!membership || !membership.active || membership.removedAt !== null || !membership.user.active || membership.user.isAssistant) return false;
  return membership.user.isSuperadmin || rolePermissions(membership.role).includes('casos.ver');
}

/**
 * The users with a notice of the case `ticketId` that `where` picks, each once, read in the transaction `tx`
 * before what changes those notices: their bells will show something else, and their streams are told so once
 * that transaction is committed (`EventsService.noticesChanged`). Read first: a delete answers only how many rows
 * went.
 */
export async function noticeHolders(tx: ScopedTx, ticketId: number, where: Prisma.NoticeWhereInput = {}): Promise<number[]> {
  const rows = await tx.notice.findMany({ where: { ...where, ticketId }, select: { userId: true } });
  return [...new Set(rows.map(({ userId }) => userId))];
}

/**
 * What the bell tells of a write of the case `ticket` that gave it the responsibles `change.added` and took
 * `change.removed` off it, written in the transaction `tx` of that write. A notice for the user of each
 * responsible it gives the case who may be told (`mayBeTold`) and is not `actor`: what somebody did
 * themselves is no news to them. And for the user of each one it takes off, their notice of the case that
 * they had not read goes: it would send them to a case that is no longer theirs.
 *
 * Answers the users whose notices it changed, each once: the ones it wrote a notice for, and the ones whose
 * unread notice of the case went, whose bell has one less. Whom to tell once the transaction is committed
 * (`EventsService.noticesChanged`), never before.
 */
export async function writeAssignmentNotices(
  tx: ScopedTx,
  ticket: { id: number; spaceId: number },
  { added, removed }: AssigneeChange,
  actor: Pick<AuthUser, 'id'>,
): Promise<number[]> {
  if (!added.length && !removed.length) return [];
  const linked = await tx.assignee.findMany({ where: { id: { in: [...added, ...removed] }, userId: { not: null } }, select: RECIPIENT });
  const usersOf = (rows: LinkedResponsible[]): number[] => rows.flatMap(({ userId }) => (userId === null ? [] : [userId]));

  const gone = usersOf(linked.filter(({ id }) => removed.includes(id)));
  // Only the ones who have such a notice: a bell that showed nothing of the case has nothing to drop.
  const cleared = gone.length ? await noticeHolders(tx, ticket.id, { userId: { in: gone }, readAt: null }) : [];
  if (cleared.length) await tx.notice.deleteMany({ where: { ticketId: ticket.id, userId: { in: cleared }, readAt: null } });

  const told = usersOf(linked.filter((row) => added.includes(row.id) && row.userId !== actor.id && mayBeTold(row)));
  if (told.length) await tx.notice.createMany({ data: told.map((userId) => ({ spaceId: ticket.spaceId, userId, ticketId: ticket.id, actorId: actor.id })) });
  return [...new Set([...cleared, ...told])];
}

/**
 * What the bell owes `userId` when the responsible `assigneeId` stops being them, written in the transaction `tx`
 * of the edit that changes its user or takes it away: they are off every case of that responsible at once, so
 * their notices of those cases that they had not read go, as `writeAssignmentNotices` takes the one of a case
 * that an edit takes them off. The read ones stay. The cases are the ones that have the responsible now, archived
 * or not: an archived one comes back to the bells with its notices.
 *
 * Answers whether any went: whether their bell has one less, and their streams are to be told once that
 * transaction is committed (`EventsService.noticesChanged`), never before. One user: the count of the delete
 * says it, without reading them first as `noticeHolders` does for many.
 */
export async function dropUnlinkedNotices(tx: ScopedTx, assigneeId: number, userId: number): Promise<boolean> {
  const { count } = await tx.notice.deleteMany({ where: { userId, readAt: null, ticket: { assignees: { some: { assigneeId } } } } });
  return count > 0;
}
