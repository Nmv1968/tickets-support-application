import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Attachment } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { requirePermissions } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { noteSearchKey, parseDateOnly, parseTicketCode, ticketCode, ticketSearchKey, todayDateOnly } from '../common/labels';
import { EventsService } from '../events/events.service';
import { noticeHolders, writeAssignmentNotices } from '../notices/assignment-notices';
import { SettingsService } from '../settings/settings.service';
import { currentSpaceId } from '../spaces/current-space';
import { lockEdit } from '../spaces/edit-lock';
import { TenantPrisma, readTransaction } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';
import { allocateTicketNumbers } from '../spaces/ticket-numbers';
import { DEFAULT_PAGE_SIZE, spaceWhere, ticketOrder } from './ticket-filters';
import type { TicketFilters } from './ticket-filters';
import { EMPTY_NOTE, MISSING_ENTRY } from './ticket-input';
import type { TicketInput } from './ticket-input';
import { baseInclude, detailDto, detailInclude, listDto, listInclude, moduleName } from './ticket-mappers';
import type { CaseCounts, TicketDetailDto, TicketListDto } from './ticket-mappers';
import { requiredTicketPermissions } from './ticket-permissions';
import { activityStamp, assertReportDate, cleanReply, elapsedMinutes, planTicketUpdate, slaDueAt } from './ticket-update';
import type { TicketUpdateContext } from './ticket-update';
import { removeStoredFiles } from './upload-dir';

// The reads and writes of the cases in the database. What a case is answered as (ticket-mappers.ts),
// which cases a list holds (ticket-filters.ts) and what an edit writes (ticket-update.ts) are
// decided in the files next to this one.
//
// Every query goes to the space of the request (TenantPrisma, docs/multi-tenant.md 3.2). A request
// that asks several things of the database asks them in one `tenantTransaction` (3.3): one
// connection, and the space named once. The settings are read before it, never inside. A group of
// reads only (the list, the bell) has the 30 s each read had on its own, for each of them
// (`readTransaction`): they run one after the other on its connection.
//
// A write that gives a case responsibles, or takes them off it, writes in its transaction what the bell tells
// the users they are (src/notices/). That one, and every write that changes what a bell shows of a case
// (archiving it, deleting it), tells the streams of those users once it is committed.

/** The 404 of a case that is not there. */
export const TICKET_NOT_FOUND = 'El caso no existe';

/**
 * How many observations and files each case of `cases` has, by its id, in the transaction `tx` that read them:
 * for every list of cases (the notices of the bell too). Counted for those cases alone,
 * and not with a `_count` in `listInclude`: for that one Prisma groups the observations of the whole space
 * and joins the groups to the cases, and while PostgreSQL has no statistics of those tables, as right
 * after the first large import, it works every group out again for each case (more than 30 s with
 * 20 000 cases, a 503).
 */
export async function countsOf(tx: ScopedTx, cases: { id: number }[]): Promise<(id: number) => CaseCounts> {
  const where = { ticketId: { in: [...new Set(cases.map(({ id }) => id))] } };
  const [notes, attachments] = cases.length
    ? await Promise.all([
        tx.ticketNote.groupBy({ by: ['ticketId'], where, _count: true }),
        tx.attachment.groupBy({ by: ['ticketId'], where, _count: true }),
      ])
    : [[], []];
  const [notesOf, attachmentsOf] = [notes, attachments].map((groups) => new Map(groups.map(({ ticketId, _count }) => [ticketId, _count])));
  return (id) => ({ notes: notesOf.get(id) ?? 0, attachments: attachmentsOf.get(id) ?? 0 });
}

@Injectable()
export class TicketsService {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly events: EventsService,
  ) {}

  async list(filters: TicketFilters): Promise<{ items: TicketListDto[]; total: number; page: number; pageSize: number }> {
    const rules = await this.settings.reminderRules();
    const where = spaceWhere(filters, rules);
    const pageSize = filters.pageSize ?? DEFAULT_PAGE_SIZE;
    const page = filters.page ?? 1;

    const { rows, total, counts } = await this.prisma.tenantTransaction(async (tx) => {
      const [rows, total] = await Promise.all([
        tx.ticket.findMany({
          where,
          include: listInclude,
          orderBy: ticketOrder(filters),
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        tx.ticket.count({ where }),
      ]);
      return { rows, total, counts: await countsOf(tx, rows) };
    }, readTransaction(4));
    return { items: rows.map((row) => listDto(row, rules, counts(row.id))), total, page, pageSize };
  }

  /**
   * What the notification bell shows, all for open cases that are not archived:
   * - promises: promised delivery date already passed, due today or, when the team configured
   *   advance notice, coming up within those days (most urgent first);
   * - stale: nobody has touched the case for longer than the configured time (oldest first);
   * - overdue: past the SLA deadline.
   */
  async reminders(): Promise<{
    staleHours: number;
    promiseSoonDays: number;
    promises: TicketListDto[];
    stale: TicketListDto[];
    overdue: TicketListDto[];
  }> {
    const staleHours = await this.settings.staleHours();
    const rules = await this.settings.reminderRules();
    const { lists, counts } = await this.prisma.tenantTransaction(async (tx) => {
      const lists = await Promise.all([
        tx.ticket.findMany({
          where: spaceWhere({ promise: 'due' }, rules),
          include: listInclude,
          orderBy: [{ promisedDate: 'asc' }, { number: 'asc' }],
          take: 100,
        }),
        rules.staleBefore
          ? tx.ticket.findMany({
              where: spaceWhere({ stale: true }, rules),
              include: listInclude,
              orderBy: { lastActivityAt: 'asc' },
              take: 100,
            })
          : [],
        tx.ticket.findMany({
          where: spaceWhere({ overdue: true }),
          include: listInclude,
          orderBy: { dueAt: 'asc' },
          take: 100,
        }),
      ]);
      return { lists, counts: await countsOf(tx, lists.flat()) };
    }, readTransaction(5));
    const [promises, stale, overdue] = lists.map((rows) => rows.map((row) => listDto(row, rules, counts(row.id))));
    return { staleHours, promiseSoonDays: rules.promiseSoonDays, promises, stale, overdue };
  }

  async get(id: number): Promise<TicketDetailDto> {
    const ticket = await this.prisma.ticket.findUnique({ where: { id }, include: detailInclude });
    if (!ticket) throw new NotFoundException(TICKET_NOT_FOUND);
    return detailDto(ticket, await this.settings.reminderRules());
  }

  /**
   * A case by its code ("SOP-00012", as `parseTicketCode` reads it), in the current space: the case
   * whose number the code is made of, the same answer as `get` by its id. What the MCP server looks a
   * case up by, since the digits of a code are the id only while the space numbers by id
   * (docs/multi-tenant.md 3.9). A text that is not a code is answered as a case that is not there.
   */
  async getByCode(code: string): Promise<TicketDetailDto> {
    const number = parseTicketCode(code);
    if (number === null) throw new NotFoundException(TICKET_NOT_FOUND);
    const ticket = await this.prisma.ticket.findUnique({
      where: { spaceId_number: { spaceId: currentSpaceId(), number } },
      include: detailInclude,
    });
    if (!ticket) throw new NotFoundException(TICKET_NOT_FOUND);
    return detailDto(ticket, await this.settings.reminderRules());
  }

  /** Registers a case. One that starts resolved or archived asks `user` for what closing or archiving it would (`requiredTicketPermissions`). */
  async create(dto: TicketInput, user: AuthUser): Promise<TicketDetailDto> {
    await requirePermissions(this.prisma, user, requiredTicketPermissions(null, dto));
    const { companyId } = dto;
    const description = dto.description?.trim();
    if (companyId == null) throw new BadRequestException('La empresa es obligatoria');
    if (!description) throw new BadRequestException('La descripción es obligatoria');
    const spaceId = currentSpaceId();

    // One transaction for what the case points at, its number and the case itself. The number is
    // given in the transaction that inserts it (docs/multi-tenant.md 3.9). By id, the case is created
    // with the id the number was taken from, so the two stay the same whatever is registered at the
    // same time. With a counter, the row of the space stays locked until the case is in: two cases
    // registered at once never get the same number. Its timeouts are the defaults of
    // `tenantTransaction`: it waits for a connection as long as a single query would.
    const ticket = await this.prisma.tenantTransaction(async (tx) => {
      const { companyName, assignees, supportTypes, slaHours } = await this.lookups(tx, dto);
      // `lookups` has already refused a company that is not in the catalog: this only tells the compiler.
      if (companyName === null) throw new BadRequestException(MISSING_ENTRY.company);

      const now = new Date();
      assertReportDate(dto.date, now);
      const status = dto.status ?? 'PENDING';
      const note = dto.note?.trim();

      const data = {
        spaceId,
        date: dto.date ? parseDateOnly(dto.date) : todayDateOnly(now),
        time: dto.time ?? null,
        companyId,
        description,
        searchText: ticketSearchKey(companyName, description),
        status,
        // Nobody unless they are chosen: registering a case does not make a person responsible for it.
        // What is created with the case (responsibles, types, observation) takes its space from it.
        assignees: assignees?.length ? { create: assignees.map((person) => ({ assigneeId: person.id })) } : undefined,
        supportTypes: supportTypes?.length ? { create: supportTypes.map((type) => ({ supportTypeId: type.id })) } : undefined,
        archivedAt: dto.archived ? now : null,
        priority: dto.priority ?? null,
        estimatedMinutes: dto.estimatedMinutes ?? null,
        spentMinutes: dto.spentMinutes ?? 0,
        moduleId: dto.moduleId ?? null,
        dueAt: slaDueAt(now, slaHours),
        promisedDate: dto.promisedDate ? parseDateOnly(dto.promisedDate) : null,
        resolvedAt: status === 'RESOLVED' ? now : null,
        aiGenerated: dto.aiGenerated ?? false,
        createdById: user.id,
        createdAt: now,
        ...activityStamp(now),
        notes: note ? { create: { text: note, searchText: noteSearchKey(note), authorId: user.id } } : undefined,
      } satisfies Omit<Prisma.TicketUncheckedCreateInput, 'number'>;

      const [slot] = await allocateTicketNumbers(tx, spaceId, 1);
      const created = await tx.ticket.create({ data: { ...data, ...slot }, select: { id: true } });
      // Once the case has its id. Every responsible it has, it was given now.
      const told = await writeAssignmentNotices(tx, { id: created.id, spaceId }, { added: assignees?.map(({ id }) => id) ?? [], removed: [] }, user);
      return { ...created, told };
    });
    this.tell(spaceId, ticket.told);
    return this.get(ticket.id);
  }

  /** Edits a case. `user` needs a permission for each kind of change that `dto` makes (`requiredTicketPermissions`): the route asks for any of them. */
  async update(id: number, dto: TicketInput, user: AuthUser): Promise<TicketDetailDto> {
    // The case as it is, what the edit points at, and the edit with its history lines and its notices: one
    // transaction. One edit at a time: whether this one opens the case again depends on the state another one
    // may be writing.
    const spaceId = currentSpaceId();
    const told = await this.prisma.tenantTransaction(async (tx) => {
      await lockEdit(tx, 'ticket', spaceId, id);
      const before = await tx.ticket.findUnique({ where: { id }, include: baseInclude });
      if (!before) throw new NotFoundException(TICKET_NOT_FOUND);
      await requirePermissions(tx, user, requiredTicketPermissions(before, dto));

      const { data, history, assignees } = planTicketUpdate(before, dto, { now: new Date(), ...(await this.lookups(tx, dto)) });
      if (Object.keys(data).length > 0) await tx.ticket.update({ where: { id }, data });
      // In the space of the case: a line of its history can only point at it there (docs/multi-tenant.md 3.7).
      await tx.ticketHistory.createMany({ data: history.map((change) => ({ ...change, ticketId: id, spaceId: before.spaceId, userId: user.id })) });
      const assigned = await writeAssignmentNotices(tx, before, assignees, user);
      // Archived, the case leaves the bells that show it, read or not, and brought back it comes back to them
      // (`NoticesService.list`).
      return 'archivedAt' in data ? [...assigned, ...(await noticeHolders(tx, id))] : assigned;
    });
    this.tell(spaceId, told);
    return this.get(id);
  }

  /**
   * Tells the streams of each of `users`, once each, that their notices in the space changed: the browser asks
   * for them again. Only after the transaction that changed them: before, it would read them as they were.
   */
  private tell(spaceId: number, users: number[]): void {
    for (const userId of new Set(users)) this.events.noticesChanged({ spaceId, userId });
  }

  /**
   * Deletes a case for good, with its history and its notices: the audit keeps its code. Its files go once the
   * database let it go, and the bells that showed one of its notices are told.
   */
  async remove(id: number): Promise<void> {
    const spaceId = currentSpaceId();
    let deleted: { attachments: Attachment[]; told: number[] };
    try {
      deleted = await this.prisma.tenantTransaction(async (tx) => {
        const attachments = await tx.attachment.findMany({ where: { ticketId: id } });
        // Before the case, whose notices go with it (`onDelete: Cascade`): read or not, each was in a bell.
        const told = await noticeHolders(tx, id);
        const { number } = await tx.ticket.delete({ where: { id }, select: { number: true } });
        await this.audit.record(tx, { action: 'ticket.deleted', target: { type: 'ticket', id }, details: { code: ticketCode(number) } });
        return { attachments, told };
      });
    } catch (error) {
      // P2025 is Prisma's "the row to delete does not exist". Any other failure is not a 404.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new NotFoundException(TICKET_NOT_FOUND);
      }
      throw error;
    }
    this.tell(spaceId, deleted.told);
    await removeStoredFiles(deleted.attachments);
  }

  async addNote(id: number, text: string, user: AuthUser): Promise<TicketDetailDto> {
    const clean = text.trim();
    if (!clean) throw new BadRequestException(EMPTY_NOTE);
    await this.get(id);
    await this.prisma.tenantTransaction(async (tx) => {
      await tx.ticketNote.create({ data: { ticketId: id, spaceId: currentSpaceId(), text: clean, searchText: noteSearchKey(clean), authorId: user.id } });
      await tx.ticket.update({ where: { id }, data: activityStamp() });
    });
    return this.get(id);
  }

  async removeNote(id: number, noteId: number): Promise<TicketDetailDto> {
    await this.prisma.ticketNote.deleteMany({ where: { id: noteId, ticketId: id } });
    return this.get(id);
  }

  /**
   * Stores the message for the client when it does not come from a person editing the case,
   * as the AI draft does. Null or empty clears it.
   */
  async saveCustomerReply(id: number, reply: string | null): Promise<void> {
    const { count } = await this.prisma.ticket.updateMany({
      where: { id },
      data: { customerReply: cleanReply(reply), ...activityStamp() },
    });
    if (!count) throw new NotFoundException(TICKET_NOT_FOUND);
  }

  async startTimer(id: number): Promise<TicketDetailDto> {
    const ticket = await this.get(id);
    if (!ticket.timerStartedAt) {
      const now = new Date();
      await this.prisma.ticket.update({ where: { id }, data: { timerStartedAt: now, ...activityStamp(now) } });
    }
    return this.get(id);
  }

  /**
   * Stops the timer and adds its minutes to the time spent. The write only goes through while the
   * timer is still the one read, and adds the minutes to whatever the time spent is by then: of two
   * stops at once (a double click, two tabs), the second writes nothing (a count of 0) instead of
   * stopping a timer started again meanwhile, or undoing an edit of the time spent. Either way the
   * answer is the case as it is now.
   */
  async stopTimer(id: number): Promise<TicketDetailDto> {
    const ticket = await this.get(id);
    if (ticket.timerStartedAt) {
      const now = new Date();
      await this.prisma.ticket.updateMany({
        where: { id, timerStartedAt: ticket.timerStartedAt },
        data: {
          timerStartedAt: null,
          spentMinutes: { increment: elapsedMinutes(ticket.timerStartedAt, now) },
          ...activityStamp(now),
        },
      });
    }
    return this.get(id);
  }

  /**
   * Loads what the input points to: its company, its responsibles, its module, its support types
   * and the SLA of its priority. Any of the first four that does not exist is a 400. In the
   * transaction of the write that needs them (`tx`): the reads share its connection.
   */
  private async lookups(tx: ScopedTx, dto: TicketInput): Promise<Omit<TicketUpdateContext, 'now'>> {
    // Null for a null too: the lists are optional, and null means "not sent".
    const personIds = dto.assigneeIds ? [...new Set(dto.assigneeIds)] : null;
    const typeIds = dto.supportTypeIds ? [...new Set(dto.supportTypeIds)] : null;
    const [company, assignees, module, supportTypes, sla] = await Promise.all([
      dto.companyId != null ? tx.company.findUnique({ where: { id: dto.companyId }, select: { name: true } }) : null,
      personIds?.length ? tx.assignee.findMany({ where: { id: { in: personIds } }, select: { id: true, name: true } }) : [],
      dto.moduleId != null ? tx.systemModule.findUnique({ where: { id: dto.moduleId }, select: baseInclude.module.select }) : null,
      typeIds?.length ? tx.supportType.findMany({ where: { id: { in: typeIds } }, select: { id: true, name: true } }) : [],
      dto.priority ? tx.slaPolicy.findUnique({ where: { spaceId_priority: { spaceId: currentSpaceId(), priority: dto.priority } } }) : null,
    ]);
    if (dto.companyId != null && !company) throw new BadRequestException(MISSING_ENTRY.company);
    if (personIds && assignees.length !== personIds.length) throw new BadRequestException(MISSING_ENTRY.assignee);
    if (dto.moduleId != null && !module) throw new BadRequestException(MISSING_ENTRY.module);
    if (typeIds && supportTypes.length !== typeIds.length) throw new BadRequestException(MISSING_ENTRY.supportType);
    return {
      companyName: company?.name ?? null,
      assignees: personIds ? assignees : null,
      moduleName: moduleName(module),
      supportTypes: typeIds ? supportTypes : null,
      slaHours: sla?.hours ?? null,
    };
  }
}
