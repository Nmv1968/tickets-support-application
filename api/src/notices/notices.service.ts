import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../common/auth';
import { EventsService } from '../events/events.service';
import { SettingsService } from '../settings/settings.service';
import { currentSpaceId } from '../spaces/current-space';
import { TenantPrisma, readTransaction } from '../spaces/tenant-prisma';
import { listDto, listInclude } from '../tickets/ticket-mappers';
import type { TicketListDto } from '../tickets/ticket-mappers';
import { countsOf } from '../tickets/tickets.service';

/** The notices of the last days, and the newest of them: what is older, the history of each case says. */
export const SHOWN_DAYS = 30;
export const MAX_SHOWN = 20;

/** The 404 of a notice that is not there for who asks: of another person, of another space, or none. */
export const NOTICE_NOT_FOUND = 'El aviso no existe';

/** A notice of the bell: somebody else made the person a responsible of a case. */
export interface NoticeDto {
  id: number;
  createdAt: Date;
  /** Null while it is new to them. */
  readAt: Date | null;
  /** The name of who assigned the case. Null when that account is gone, or nobody here can see it any more. */
  actor: string | null;
  /** The case, as the list of cases shows it (`GET /tickets`). */
  ticket: TicketListDto;
}

export interface NoticesAnswer {
  /** The newest first. */
  items: NoticeDto[];
  /** How many are unread, also of the ones that are not in `items`. */
  unread: number;
}

/** What a notice is read with: who assigned it, and its case as a list shows it. */
const NOTICE_INCLUDE = { actor: { select: { name: true } }, ticket: { include: listInclude } } satisfies Prisma.NoticeInclude;

/**
 * The notices of the bell of each person in the space they are in, and what they have read of them. Written
 * by `writeAssignmentNotices`, in the transaction that assigns the case. Each person reads and marks only
 * their own: who they are comes from the session, never from the request. A mark that read any tells their
 * streams in the space once it is committed (`EventsService.noticesChanged`): their other tabs and devices
 * would go on counting them as new. The tab that marked them hears of it too, and has the list already.
 */
@Injectable()
export class NoticesService {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly settings: SettingsService,
    private readonly events: EventsService,
  ) {}

  /**
   * The ones of `user` in the space of the last days, the newest first. Not the ones of an archived case, in the
   * list or in the count: it leaves the bell as it leaves the list of cases, and comes back with it.
   */
  async list(user: Pick<AuthUser, 'id'>): Promise<NoticesAnswer> {
    const rules = await this.settings.reminderRules();
    const recent: Prisma.NoticeWhereInput = { userId: user.id, createdAt: { gte: new Date(Date.now() - SHOWN_DAYS * 86_400_000) }, ticket: { archivedAt: null } };
    const { rows, unread, counts } = await this.prisma.tenantTransaction(async (tx) => {
      const [rows, unread] = await Promise.all([
        tx.notice.findMany({ where: recent, include: NOTICE_INCLUDE, orderBy: { id: 'desc' }, take: MAX_SHOWN }),
        tx.notice.count({ where: { ...recent, readAt: null } }),
      ]);
      return { rows, unread, counts: await countsOf(tx, rows.map(({ ticket }) => ticket)) };
    }, readTransaction(4));
    const items = rows.map(({ id, createdAt, readAt, actor, ticket }) => ({ id, createdAt, readAt, actor: actor?.name ?? null, ticket: listDto(ticket, rules, counts(ticket.id)) }));
    return { items, unread };
  }

  /** `user` has seen their notices up to `id`: that one and every one before it are read. One that is still to come is not. */
  async markUpTo(user: Pick<AuthUser, 'id'>, id: number): Promise<NoticesAnswer> {
    // A statement of its own: committed once it answers.
    const { count } = await this.prisma.notice.updateMany({ where: { userId: user.id, id: { lte: id }, readAt: null }, data: { readAt: new Date() } });
    this.marked(user, count);
    return this.list(user);
  }

  /** `user` opened the case of their notice `id`. 404 for one that is not theirs. */
  async markOne(user: Pick<AuthUser, 'id'>, id: number): Promise<NoticesAnswer> {
    const count = await this.prisma.tenantTransaction(async (tx) => {
      const { count } = await tx.notice.updateMany({ where: { id, userId: user.id, readAt: null }, data: { readAt: new Date() } });
      // Read before, which is no change: whether it is theirs at all.
      if (!count && !(await tx.notice.findFirst({ where: { id, userId: user.id }, select: { id: true } }))) throw new NotFoundException(NOTICE_NOT_FOUND);
      return count;
    });
    this.marked(user, count);
    return this.list(user);
  }

  /** After a mark that is committed: the streams of `user` hear of the `count` notices it read, if it read any. */
  private marked(user: Pick<AuthUser, 'id'>, count: number): void {
    if (count > 0) this.events.noticesChanged({ spaceId: currentSpaceId(), userId: user.id });
  }
}
