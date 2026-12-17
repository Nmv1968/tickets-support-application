import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Permission, Prisma } from '@prisma/client';
import type { SystemRole } from '@prisma/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PermissionKey } from '../common/permissions';
import { ADMIN_USER, AGENT_USER, EDIT_LOCK, day, fakeAudit, fakeTenantPrisma, inSpace, sqlText, testUser } from '../common/testing';
import type { FakeAudit, FakeTenantPrisma } from '../common/testing';
import { EventsService } from '../events/events.service';
import type { NoticeEvent } from '../events/events.service';
import type { SettingsService } from '../settings/settings.service';
import { spaceContext } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { readTransaction } from '../spaces/tenant-prisma';
import { ANA, CLIENT, FAILURE, LUIS, NOW, TODAY, TRAINING, USER_ERROR, assignedTo, carrying, stored } from './testing';
import type { TicketFilters } from './ticket-filters';
import { TicketInput } from './ticket-input';
import type { StoredTicket } from './ticket-mappers';
import { TicketsService } from './tickets.service';

describe('TicketsService', () => {
  const user = ADMIN_USER;
  /** With the reminder at 48 hours, a case not touched since before this moment is forgotten. */
  const CUTOFF = new Date(NOW.getTime() - 48 * 3_600_000);
  const open = { status: { not: 'RESOLVED' } };
  /** What every list asks for unless the filter says otherwise: the cases that are not archived. */
  const active = { archivedAt: null };
  const COMPANY_NAMES: Record<number, string> = { 2: 'ACME', 5: 'Corporación Ñandú' };
  /** The space of the requests of these tests. */
  const SPACE = 1;

  /**
   * A TicketsService over a fake database (`fakeTenantPrisma`): an object with only the Prisma calls
   * the test expects. Each call of the service runs as a request of the space `spaceId` runs once
   * JwtGuard filled its context (docs/multi-tenant.md 3.1). `staleHours` is the forgotten-case
   * reminder; 0 turns it off. Advance notice of promises: 3 days. Only the deletion of a case goes to
   * the audit: its tests give their own `audit`, and the ones of the notices of the bell their own `events`.
   */
  function serviceOn(db: object, staleHours = 48, spaceId = SPACE, audit: FakeAudit = fakeAudit(), events = new EventsService()): TicketsService {
    const settings: Pick<SettingsService, 'staleHours' | 'reminderRules'> = {
      staleHours: () => Promise.resolve(staleHours),
      reminderRules: () => Promise.resolve({ staleBefore: staleHours ? new Date(NOW.getTime() - staleHours * 3_600_000) : null, promiseSoonDays: 3 }),
    };
    const prisma = 'tenantTransaction' in db ? (db as FakeTenantPrisma).client : fakeTenantPrisma(db).client;
    const service = new TicketsService(prisma, settings as SettingsService, audit.service, events);
    return new Proxy(service, {
      get: (target, key): unknown => {
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): Promise<unknown> => inSpace(spaceId, () => (value as (...args: unknown[]) => unknown).apply(target, args));
      },
    });
  }

  /**
   * The context each call of `mock` runs in from now on, one store per call: whether it ran inside a
   * `tenantTransaction` (its store has `tx`, in the fake as in the real one), and in which space.
   */
  function contextsOf(mock: jest.Mock): (SpaceStore | undefined)[] {
    const contexts: (SpaceStore | undefined)[] = [];
    const answer = mock.getMockImplementation();
    mock.mockImplementation((...args: unknown[]): unknown => {
      contexts.push(spaceContext.getStore());
      return answer?.(...args);
    });
    return contexts;
  }

  /** Whether every one of `contexts` is inside a transaction of the space SPACE. */
  const inOneTransaction = (contexts: (SpaceStore | undefined)[]): boolean => contexts.length > 0 && contexts.every((store) => store?.tx !== undefined && store.spaceId === SPACE);

  /** A case as the list and the detail queries return it. */
  const row = (changes: Partial<StoredTicket> = {}): Record<string, unknown> => ({
    ...stored(changes),
    createdBy: null,
    notes: [],
    attachments: [],
    history: [],
  });

  /** Somebody with a role of the team that has only `permissions`. */
  const withOnly = (...permissions: PermissionKey[]) => testUser({ role: null, spaceRole: { id: 7, name: 'Mesa', systemKey: null }, permissions });

  /** Where the next case goes: `id`, the next id of the sequence of the cases; `counter`, the counter of a space that has one. */
  type NextCase = { id: number; counter?: number };

  /**
   * What the raw SQL of the numbering of the cases (src/spaces/ticket-numbers.ts) answers: a space that
   * numbers by id, or, with `next.counter`, one that numbers by its counter. Each reservation moves them on.
   */
  const numbering = (next: NextCase) => ({
    // The lock of the numbering of the space.
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn((sql: TemplateStringsArray, count: number) => {
      if (sql.join('').includes('nextval')) return Promise.resolve(Array.from({ length: count }, () => ({ id: next.id++ })));
      if (next.counter === undefined) return Promise.resolve([{ last: null, exists: true }]);
      next.counter += count;
      return Promise.resolve([{ last: next.counter, exists: true }]);
    }),
  });

  /** The membership of the space of the user a responsible is linked to, as `writeAssignmentNotices` reads it: an agent unless `more` says. */
  type Membership = {
    active: boolean;
    removedAt: Date | null;
    role: { systemKey: SystemRole | null; permissions: Permission[] };
    user: { active: boolean; isSuperadmin: boolean; isAssistant: boolean };
  };
  /** Their account: a person, active everywhere, unless `more` says. */
  const account = (more: Partial<Membership['user']> = {}): Membership['user'] => ({ active: true, isSuperadmin: false, isAssistant: false, ...more });
  const member = (more: Partial<Membership> = {}): Membership => ({
    active: true,
    removedAt: null,
    role: { systemKey: 'AGENT', permissions: [] },
    user: account(),
    ...more,
  });
  /** The user a responsible is linked to, by the id of the responsible, with their membership (null: none any more). */
  type Links = Record<number, { userId: number; membership: Membership | null }>;
  /** A notice of the case 7 in the bell of `userId`, read or not. */
  type Held = { userId: number; readAt: Date | null };
  /** What the notices of a case are read by: of some users only, the unread ones only. */
  type NoticeWhere = { ticketId: number; userId?: { in: number[] }; readAt?: null };

  /** An EventsService that keeps whose notices it is told changed, and whether a transaction was still open then. */
  const listening = () => {
    const events = new EventsService();
    const told: (NoticeEvent & { inTransaction: boolean })[] = [];
    events.notices$.subscribe((notice) => told.push({ ...notice, inTransaction: spaceContext.getStore()?.tx !== undefined }));
    return { events, told };
  };

  /**
   * A fake database that holds one case and records what is written to it. Its space numbers by id,
   * and the next case gets the id 7, unless `next` says otherwise. None of its responsibles is linked to a
   * user unless `links` says, and the case is in no bell unless `notices` says.
   */
  const caseDb = (found: Record<string, unknown> | null = row(), next: NextCase = { id: 7 }, links: Links = {}, notices: Held[] = []) =>
    // `tenantTransaction` runs its work with the fake itself as its client.
    fakeTenantPrisma({
      ...numbering(next),
      ticket: {
        findUnique: jest.fn().mockResolvedValue(found),
        create: jest.fn().mockResolvedValue({ id: 7 }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: found ? 1 : 0 }),
      },
      ticketNote: { create: jest.fn().mockResolvedValue({}), deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      ticketHistory: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      // The catalogs: the companies 2 and 5, the three responsibles and the three support types of testing.ts.
      company: { findUnique: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve(where.id in COMPANY_NAMES ? { name: COMPANY_NAMES[where.id] } : null)) },
      assignee: {
        // Their names, for the case; or the user each one is, for the bell, only of the ones that are somebody.
        findMany: jest.fn(({ where, select }: { where: { id: { in: number[] }; userId?: { not: null } }; select: object }) => {
          const people = [LUIS, ANA, CLIENT].filter((person) => where.id.in.includes(person.id));
          if (!('membership' in select)) return Promise.resolve(people);
          expect(where.userId).toEqual({ not: null });
          return Promise.resolve(people.filter(({ id }) => id in links).map(({ id }) => ({ id, ...links[id] })));
        }),
      },
      notice: {
        findMany: jest.fn(({ where }: { where: NoticeWhere }) =>
          Promise.resolve(
            notices.filter(({ userId, readAt }) => where.ticketId === 7 && (!where.userId || where.userId.in.includes(userId)) && (where.readAt === undefined || readAt === null)),
          ),
        ),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      supportType: {
        findMany: jest.fn(({ where }: { where: { id: { in: number[] } } }) =>
          Promise.resolve([FAILURE, TRAINING, USER_ERROR].filter((type) => where.id.in.includes(type.id)).map(({ id, name }) => ({ id, name }))),
        ),
      },
      // Every priority gives 8 hours.
      slaPolicy: { findUnique: jest.fn().mockResolvedValue({ hours: 8 }) },
      // One space, for the text of a 403.
      space: { count: jest.fn().mockResolvedValue(1) },
    });

  /** How many observations and files the cases have, as the database groups them: `{ 7: 2 }` is two of the case 7, and a case that is not there has none. */
  const countsDb = (notes: Record<number, number> = {}, attachments: Record<number, number> = {}) => {
    const grouped = (counts: Record<number, number>) =>
      jest.fn(({ where }: { where: { ticketId: { in: number[] } } }) =>
        Promise.resolve(where.ticketId.in.filter((id) => id in counts).map((ticketId) => ({ ticketId, _count: counts[ticketId] }))),
      );
    return { ticketNote: { groupBy: grouped(notes) }, attachment: { groupBy: grouped(attachments) } };
  };

  /** A fake database whose list of cases is `rows`. */
  const listDb = (rows: Record<string, unknown>[], total = rows.length, counts = countsDb()) =>
    fakeTenantPrisma({ ticket: { findMany: jest.fn().mockResolvedValue(rows), count: jest.fn().mockResolvedValue(total) }, ...counts });

  beforeAll(() => jest.useFakeTimers({ now: NOW }));
  afterAll(() => jest.useRealTimers());

  describe('list', () => {
    it('asks for the page requested and says which one it answered', async () => {
      const db = listDb([], 120);

      expect(await serviceOn(db).list({ page: 3, pageSize: 25 })).toEqual({ items: [], total: 120, page: 3, pageSize: 25 });
      // Counted with the same filter as the page: the archived cases are in neither. Both in the
      // space of the request, which the indexes of the cases start with.
      const where = { spaceId: SPACE, AND: [active] };
      expect(db.ticket.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where, orderBy: [{ number: 'desc' }], skip: 50, take: 25 }));
      expect(db.ticket.count).toHaveBeenLastCalledWith({ where });
    });

    // One connection for the request, and the space named to the database once (docs/multi-tenant.md 3.3).
    it('asks for the page, the count and what its cases have in one transaction of the space of the request', async () => {
      const db = listDb([row()], 120);
      const reads = [db.ticket.findMany, db.ticket.count, db.ticketNote.groupBy, db.attachment.groupBy].map(contextsOf);

      await serviceOn(db).list({});

      expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
      // 30 s for each of the four reads: a slow search loads slowly instead of answering a 503.
      expect(db.tenantTransaction.mock.calls[0][1]).toEqual(readTransaction(4));
      expect(reads.map((contexts) => contexts.length)).toEqual([1, 1, 1, 1]);
      expect(inOneTransaction(reads.flat())).toBe(true);
    });

    // Of those cases alone, however many the space has: see `countsOf` and database/large-import.db-spec.ts.
    it('says how many observations and files each case of the page has, and asks only for those cases', async () => {
      const db = listDb([row({ id: 31 }), row({ id: 12 }), row({ id: 40 })], 900, countsDb({ 31: 2, 40: 1 }, { 12: 3 }));

      const { items } = await serviceOn(db).list({});

      expect(items.map(({ id, notesCount, attachmentsCount }) => [id, notesCount, attachmentsCount])).toEqual([
        [31, 2, 0],
        [12, 0, 3],
        [40, 1, 0],
      ]);
      const asked = { by: ['ticketId'], where: { ticketId: { in: [31, 12, 40] } }, _count: true };
      expect([db.ticketNote.groupBy.mock.calls, db.attachment.groupBy.mock.calls]).toEqual([[[asked]], [[asked]]]);
      const [{ include }] = db.ticket.findMany.mock.calls[0] as [{ include: object }];
      expect(include).not.toHaveProperty('_count');
    });

    it('counts nothing for a page without cases', async () => {
      const db = listDb([]);

      await serviceOn(db).list({});

      expect([db.ticketNote.groupBy, db.attachment.groupBy].map((read) => read.mock.calls.length)).toEqual([0, 0]);
    });

    // The database compares text by code point: by the name itself, "Óptica" and "acme" would go
    // after "Zapatería". The key of the name is in lowercase and without accents.
    it('orders by company by the key of its name, and the cases of one company by number', async () => {
      const db = listDb([]);

      await serviceOn(db).list({ sort: 'company', dir: 'asc' });

      expect(db.ticket.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ orderBy: [{ company: { sortKey: 'asc' } }, { number: 'asc' }] }));
    });

    it('lists the archived cases only when the filter asks for them', async () => {
      const db = listDb([]);

      await serviceOn(db).list({ archived: 'only' });
      expect(db.ticket.count).toHaveBeenLastCalledWith({ where: { spaceId: SPACE, AND: [{ archivedAt: { not: null } }] } });

      await serviceOn(db).list({ archived: 'all' });
      expect(db.ticket.count).toHaveBeenLastCalledWith({ where: { spaceId: SPACE } });
    });

    it('shows each case with its company, its responsibles and its support types by name, and whether it is archived', async () => {
      const archivedAt = new Date('2026-11-05T12:00:00.000Z');
      const rows = [
        { ...row({ id: 1, assignees: assignedTo(LUIS, ANA), supportTypes: carrying(FAILURE, USER_ERROR, TRAINING), createdById: 4 }), createdBy: { name: 'Rosa' } },
        row({ id: 2, companyId: 5, company: { id: 5, name: 'Corporación Ñandú' }, assignees: [], archivedAt, createdById: null }),
      ];

      const { items } = await serviceOn(listDb(rows)).list({ archived: 'all' });

      expect(items[0]).toMatchObject({
        code: 'SOP-00001',
        companyId: 2,
        company: 'ACME',
        assignees: [ANA, LUIS],
        supportTypes: [TRAINING, USER_ERROR, FAILURE],
        archivedAt: null,
        createdById: 4,
        // Who registered it may be in the space no more, and then GET /users does not name them.
        createdByName: 'Rosa',
      });
      expect(items[1]).toMatchObject({ companyId: 5, company: 'Corporación Ñandú', assignees: [], supportTypes: [], archivedAt, createdById: null, createdByName: null });
      // The responsibles are people of the catalog or nobody: the client is no longer a switch of the case.
      expect(items[0]).not.toHaveProperty('assignedToClient');
      // The one responsible a case used to have is not answered any more.
      expect(items[0]).not.toHaveProperty('assigneeId');
      expect(items[0]).not.toHaveProperty('assigneeName');
    });

    // The id is what the routes go by; people know the case by its code, made of its number in its
    // space, which is the id only while the space numbers by id (docs/multi-tenant.md 3.9).
    it('answers the number of each case, and its code made of the number, not of the id', async () => {
      const { items } = await serviceOn(listDb([row({ id: 31, number: 12 })])).list({});

      expect(items[0]).toMatchObject({ id: 31, number: 12, code: 'SOP-00012' });
    });

    it('answers the first 50 cases when no page is asked for', async () => {
      const db = listDb([], 120);

      expect(await serviceOn(db).list({})).toEqual({ items: [], total: 120, page: 1, pageSize: 50 });
      expect(db.ticket.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 0, take: 50 }));
    });

    it('marks a case as forgotten only when it is open and its last activity is before the cut-off', async () => {
      const rows = [
        row({ id: 1, lastActivityAt: new Date(CUTOFF.getTime() - 1) }),
        row({ id: 2, lastActivityAt: CUTOFF }),
        row({ id: 3, lastActivityAt: new Date(CUTOFF.getTime() + 1) }),
        row({ id: 4, status: 'RESOLVED', lastActivityAt: new Date(CUTOFF.getTime() - 1) }),
      ];

      const { items } = await serviceOn(listDb(rows)).list({});
      expect(items.map((item) => [item.code, item.stale])).toEqual([
        ['SOP-00001', true],
        ['SOP-00002', false],
        ['SOP-00003', false],
        ['SOP-00004', false],
      ]);

      const reminderOff = await serviceOn(listDb(rows), 0).list({});
      expect(reminderOff.items.map((item) => item.stale)).toEqual([false, false, false, false]);
    });
  });

  describe('reminders', () => {
    it('shows promises that are due, forgotten cases oldest first and cases past their deadline', async () => {
      const db = fakeTenantPrisma({
        ticket: {
          findMany: jest
            .fn()
            .mockResolvedValueOnce([row({ id: 1 })])
            .mockResolvedValueOnce([row({ id: 2 })])
            .mockResolvedValueOnce([row({ id: 3 }), row({ id: 1 })]),
        },
        ...countsDb({ 1: 4 }, { 2: 1 }),
      });

      const result = await serviceOn(db).reminders();

      // The three lists in one transaction, and what their cases have, asked once for them all: one
      // connection for the bell (docs/multi-tenant.md 3.3), with 30 s for each of the five reads.
      expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
      expect(db.tenantTransaction.mock.calls[0][1]).toEqual(readTransaction(5));
      const asked = { by: ['ticketId'], where: { ticketId: { in: [1, 2, 3] } }, _count: true };
      expect([db.ticketNote.groupBy.mock.calls, db.attachment.groupBy.mock.calls]).toEqual([[[asked]], [[asked]]]);
      const [promises, forgotten, overdue] = db.ticket.findMany.mock.calls.map(([query]) => query as Record<string, unknown>);
      // "Due" is overdue, today or within the 3 days of advance notice: up to 14/11/2026.
      expect(promises).toMatchObject({
        where: { spaceId: SPACE, AND: [active, { ...open, promisedDate: { lte: day('2026-11-14') } }] },
        orderBy: [{ promisedDate: 'asc' }, { number: 'asc' }],
      });
      expect(forgotten).toMatchObject({ where: { spaceId: SPACE, AND: [active, { ...open, lastActivityAt: { lt: CUTOFF } }] }, orderBy: { lastActivityAt: 'asc' } });
      expect(overdue).toMatchObject({ where: { spaceId: SPACE, AND: [active, { ...open, dueAt: { lt: NOW } }] }, orderBy: { dueAt: 'asc' } });
      expect(result).toMatchObject({
        staleHours: 48,
        promiseSoonDays: 3,
        promises: [{ code: 'SOP-00001', notesCount: 4, attachmentsCount: 0 }],
        stale: [{ code: 'SOP-00002', notesCount: 0, attachmentsCount: 1 }],
        overdue: [{ code: 'SOP-00003', notesCount: 0, attachmentsCount: 0 }, { code: 'SOP-00001', notesCount: 4, attachmentsCount: 0 }],
      });
    });

    it('shows no forgotten case, and does not look for any, when that reminder is off', async () => {
      const db = { ticket: { findMany: jest.fn().mockResolvedValue([]) } };

      const result = await serviceOn(db, 0).reminders();

      expect(result).toEqual({ staleHours: 0, promiseSoonDays: 3, promises: [], stale: [], overdue: [] });
      expect(db.ticket.findMany).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(db.ticket.findMany.mock.calls)).not.toContain('lastActivityAt');
    });

    // An archived case is put away: the bell does not ring for it, whatever its promise or its deadline.
    it('never looks among the archived cases, in any of its three lists', async () => {
      const db = { ticket: { findMany: jest.fn().mockResolvedValue([]) } };

      await serviceOn(db).reminders();

      const wheres = db.ticket.findMany.mock.calls.map(([query]: [{ where: { AND: unknown[] } }]) => query.where.AND);
      expect(wheres).toHaveLength(3);
      for (const conditions of wheres) expect(conditions).toContainEqual(active);
    });
  });

  describe('an observation', () => {
    // Never the default of the column, space 1: an observation of another space could not point at the case.
    it('goes in the current space', async () => {
      const db = caseDb(row({ spaceId: 3 }));

      await serviceOn(db, 48, 3).addNote(7, 'Se reinició el servicio', user);

      const [{ data }] = db.ticketNote.create.mock.calls[0] as [{ data: Record<string, unknown> }];
      expect(data).toMatchObject({ ticketId: 7, spaceId: 3 });
    });

    it('is written with the activity of the case, in one transaction', async () => {
      const db = caseDb();
      const notes = contextsOf(db.ticketNote.create);
      const activity = contextsOf(db.ticket.update);

      await serviceOn(db).addNote(7, 'Se reinició el servicio', user);

      expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
      expect(inOneTransaction([...notes, ...activity])).toBe(true);
    });
  });

  // Only the writes that are someone working on the case move `lastActivityAt`: see `activityStamp`.
  describe('last activity of a case', () => {
    it('moves when an observation is added', async () => {
      const db = caseDb();

      await serviceOn(db).addNote(7, '  Se REINICIÓ el servicio ', user);

      expect(db.ticketNote.create).toHaveBeenCalledWith({
        data: { ticketId: 7, spaceId: SPACE, text: 'Se REINICIÓ el servicio', searchText: 'se reinicio el servicio', authorId: 1 },
      });
      expect(db.ticket.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { lastActivityAt: NOW } });
    });

    it('does not move when an observation is deleted', async () => {
      const db = caseDb();

      await serviceOn(db).removeNote(7, 4);

      expect(db.ticketNote.deleteMany).toHaveBeenCalledWith({ where: { id: 4, ticketId: 7 } });
      expect(db.ticket.update).not.toHaveBeenCalled();
      expect(db.ticket.updateMany).not.toHaveBeenCalled();
    });

    it('moves when the message for the client is saved', async () => {
      const db = caseDb();

      await serviceOn(db).saveCustomerReply(7, ' Listo ');

      expect(db.ticket.updateMany).toHaveBeenCalledWith({ where: { id: 7 }, data: { customerReply: 'Listo', lastActivityAt: NOW } });
    });

    it('moves when the timer starts', async () => {
      const db = caseDb();

      await serviceOn(db).startTimer(7);

      expect(db.ticket.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { timerStartedAt: NOW, lastActivityAt: NOW } });
    });

    it('moves when the timer stops, which adds its minutes', async () => {
      const started = new Date(NOW.getTime() - 25 * 60_000);
      const db = caseDb(row({ spentMinutes: 10, timerStartedAt: started }));

      await serviceOn(db).stopTimer(7);

      expect(db.ticket.updateMany).toHaveBeenCalledWith({
        where: { id: 7, timerStartedAt: started },
        data: { timerStartedAt: null, spentMinutes: { increment: 25 }, lastActivityAt: NOW },
      });
      expect(db.ticket.update).not.toHaveBeenCalled();
    });

    it('does not move when the timer was already in the state asked for', async () => {
      const running = caseDb(row({ timerStartedAt: new Date(NOW.getTime() - 25 * 60_000) }));
      await serviceOn(running).startTimer(7);
      expect(running.ticket.update).not.toHaveBeenCalled();

      const stopped = caseDb();
      await serviceOn(stopped).stopTimer(7);
      expect(stopped.ticket.update).not.toHaveBeenCalled();
      expect(stopped.ticket.updateMany).not.toHaveBeenCalled();
    });
  });

  // A stop reads the case, then writes. Another request can change the timer in between: these let
  // it happen at that moment, over a case stored as the database would keep it.
  describe('a stop of the timer that another request overtakes', () => {
    const STARTED = new Date(NOW.getTime() - 25 * 60_000);

    /**
     * One case, stored: its timer running for 25 minutes with 10 spent. `meanwhile` runs once,
     * after the first read and before the first write, as another request would.
     */
    function racedDb(meanwhile: (stored: Record<string, unknown>) => void) {
      const current = row({ spentMinutes: 10, timerStartedAt: STARTED });
      let pending: ((stored: Record<string, unknown>) => void) | null = meanwhile;
      const interrupt = () => {
        pending?.(current);
        pending = null;
      };
      type Write = { where: { id: number; timerStartedAt?: Date }; data: { timerStartedAt: null; spentMinutes: number | { increment: number }; lastActivityAt: Date } };
      const apply = (data: Write['data']) => {
        const spent = data.spentMinutes;
        Object.assign(current, data, { spentMinutes: typeof spent === 'number' ? spent : (current.spentMinutes as number) + spent.increment });
      };
      return {
        current,
        ticket: {
          findUnique: jest.fn(() => Promise.resolve({ ...current })),
          // As Prisma: `update` writes whatever is there, `updateMany` only the rows its filter still finds.
          update: jest.fn(({ data }: Write) => {
            interrupt();
            apply(data);
            return Promise.resolve({ ...current });
          }),
          updateMany: jest.fn(({ where, data }: Write) => {
            interrupt();
            const matches = where.timerStartedAt === undefined || (current.timerStartedAt as Date | null)?.getTime() === where.timerStartedAt.getTime();
            if (matches) apply(data);
            return Promise.resolve({ count: matches ? 1 : 0 });
          }),
        },
      };
    }

    it('adds the minutes once when another stop got there first', async () => {
      const db = racedDb((stored) => Object.assign(stored, { timerStartedAt: null, spentMinutes: 35 }));

      const answer = await serviceOn(db).stopTimer(7);

      expect(db.current).toMatchObject({ timerStartedAt: null, spentMinutes: 35 });
      expect(answer).toMatchObject({ timerStartedAt: null, spentMinutes: 35 });
    });

    it('leaves running a timer started again after the one it read was stopped', async () => {
      const restarted = new Date(NOW.getTime() - 60_000);
      const db = racedDb((stored) => Object.assign(stored, { timerStartedAt: restarted, spentMinutes: 35 }));

      const answer = await serviceOn(db).stopTimer(7);

      expect(db.current).toMatchObject({ timerStartedAt: restarted, spentMinutes: 35 });
      expect(answer).toMatchObject({ timerStartedAt: restarted, spentMinutes: 35 });
    });

    it('keeps an edit of the time spent made while it ran, and adds its minutes to it', async () => {
      const db = racedDb((stored) => Object.assign(stored, { spentMinutes: 50 }));

      await serviceOn(db).stopTimer(7);

      expect(db.current).toMatchObject({ timerStartedAt: null, spentMinutes: 75 });
    });
  });

  describe('the deletion of a case', () => {
    /** A case in the bells of `holders`, one user for each of its notices. */
    const deleteDb = (holders: number[] = []) => ({
      attachment: { findMany: jest.fn().mockResolvedValue([]) },
      notice: { findMany: jest.fn().mockResolvedValue(holders.map((userId) => ({ userId }))) },
      ticket: { delete: jest.fn().mockResolvedValue({ number: 12 }) },
    });

    // Its notices go with it (`onDelete: Cascade`), the read ones too, which the bell also shows.
    it('tells once each the users who had a notice of it, read before it goes and told once it is gone', async () => {
      const db = deleteDb([21, 30, 21]);
      const reads = contextsOf(db.notice.findMany);
      const { events, told } = listening();

      await serviceOn(db, 48, SPACE, fakeAudit(), events).remove(31);

      expect(db.notice.findMany).toHaveBeenCalledWith({ where: { ticketId: 31 }, select: { userId: true } });
      expect(inOneTransaction(reads)).toBe(true);
      expect(db.notice.findMany.mock.invocationCallOrder[0]).toBeLessThan(db.ticket.delete.mock.invocationCallOrder[0]);
      expect(told).toEqual([
        { spaceId: SPACE, userId: 21, inTransaction: false },
        { spaceId: SPACE, userId: 30, inTransaction: false },
      ]);
    });

    it('tells nobody when the case is not deleted', async () => {
      const { events, told } = listening();
      const failing = deleteDb([21]);
      failing.ticket.delete.mockRejectedValue(new Error('connection lost'));
      await expect(serviceOn(failing, 48, SPACE, fakeAudit(), events).remove(31)).rejects.toThrow('connection lost');

      const audit = fakeAudit();
      audit.record.mockRejectedValueOnce(new Error('sin auditoría'));
      await expect(serviceOn(deleteDb([21]), 48, SPACE, audit, events).remove(31)).rejects.toThrow('sin auditoría');

      expect(told).toEqual([]);
    });

    it('leaves in the audit the code of the case, in the transaction that deletes it', async () => {
      const db = deleteDb();
      const deletions = contextsOf(db.ticket.delete);
      const audit = fakeAudit();

      await serviceOn(db, 48, SPACE, audit).remove(31);

      expect(db.ticket.delete).toHaveBeenCalledWith({ where: { id: 31 }, select: { number: true } });
      expect(inOneTransaction(deletions)).toBe(true);
      // By the number of the case in its space, not by its id: the code people knew it by.
      expect(audit.events).toEqual([{ action: 'ticket.deleted', target: { type: 'ticket', id: 31 }, details: { code: 'SOP-00012' }, spaceId: SPACE }]);
    });

    it('leaves none when the delete fails, and fails when its row cannot be written', async () => {
      const audit = fakeAudit();
      const failing = deleteDb();
      failing.ticket.delete.mockRejectedValue(new Error('connection lost'));
      await expect(serviceOn(failing, 48, SPACE, audit).remove(31)).rejects.toThrow('connection lost');

      audit.record.mockRejectedValueOnce(new Error('sin auditoría'));
      await expect(serviceOn(deleteDb(), 48, SPACE, audit).remove(31)).rejects.toThrow('sin auditoría');

      expect(audit.events).toEqual([]);
    });
  });

  describe('a case that does not exist', () => {
    const missing = new Prisma.PrismaClientKnownRequestError('No record was found for a delete.', { code: 'P2025', clientVersion: Prisma.prismaVersion.client });
    const deleteDb = (failure: Error) => ({
      attachment: { findMany: jest.fn().mockResolvedValue([]) },
      notice: { findMany: jest.fn().mockResolvedValue([]) },
      ticket: { delete: jest.fn().mockRejectedValue(failure) },
    });

    it('answers 404 "El caso no existe" when it is deleted', async () => {
      const failure = await serviceOn(deleteDb(missing)).remove(99).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(NotFoundException);
      expect(failure).toHaveProperty('message', 'El caso no existe');
    });

    it('lets any other failure of the delete through as it is', async () => {
      const broken = new Error('connection lost');

      await expect(serviceOn(deleteDb(broken)).remove(7)).rejects.toBe(broken);
    });

    it('answers 404 "El caso no existe" when the message for the client is saved', async () => {
      const failure = await serviceOn(caseDb(null)).saveCustomerReply(99, 'Listo').catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(NotFoundException);
      expect(failure).toHaveProperty('message', 'El caso no existe');
    });
  });

  // What the MCP server looks a case up by: the digits of a code are the id only while the space
  // numbers by id (docs/multi-tenant.md 3.9).
  describe('a case by its code', () => {
    it('is the case of the current space whose number the code is made of, with the answer a case has by its id', async () => {
      const db = caseDb(row({ id: 31, number: 12 }));

      const answer = await serviceOn(db).getByCode('SOP-00012');

      expect(db.ticket.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { spaceId_number: { spaceId: SPACE, number: 12 } } }));
      expect(answer).toEqual(await serviceOn(caseDb(row({ id: 31, number: 12 }))).get(31));
      expect(answer).toMatchObject({ id: 31, number: 12, code: 'SOP-00012' });
    });

    it('is read the way people write a code', async () => {
      for (const code of ['sop-12', 'SOP12', '12', ' SOP-00012 ']) {
        const db = caseDb(row({ number: 12 }));
        await serviceOn(db).getByCode(code);
        expect(db.ticket.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { spaceId_number: { spaceId: SPACE, number: 12 } } }));
      }
    });

    it('answers 404 "El caso no existe" for a code no case has', async () => {
      const failure = await serviceOn(caseDb(null)).getByCode('SOP-00099').catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(NotFoundException);
      expect(failure).toHaveProperty('message', 'El caso no existe');
    });

    it('answers the same 404 for a text that is not a code, without looking for it', async () => {
      for (const text of ['abc', 'SOP-', 'SOP-00000', 'SOP-12x', '1234567890', '../7']) {
        const db = caseDb();
        const failure = await serviceOn(db).getByCode(text).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(NotFoundException);
        expect(failure).toHaveProperty('message', 'El caso no existe');
        expect(db.ticket.findUnique).not.toHaveBeenCalled();
      }
    });
  });

  describe('create', () => {
    /** What the service stores for this input. */
    const created = async (db: ReturnType<typeof caseDb>, input: Partial<TicketInput>): Promise<Record<string, unknown>> => {
      await serviceOn(db).create({ companyId: 2, description: 'No abre', ...input }, user);
      return (db.ticket.create.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data;
    };

    // docs/multi-tenant.md 3.9. By id, `number = id` holds whatever is registered at the same time,
    // and an MCP server of v1, which reads the id from the digits of the code, finds the right case.
    it('gives the case, in its space, the number taken in the transaction that inserts it: by id, the id it is created with', async () => {
      const db = caseDb(row(), { id: 7 });
      const contexts = [db.company.findUnique, db.$executeRaw, db.$queryRaw, db.ticket.create].map(contextsOf);

      expect(await created(db, {})).toMatchObject({ id: 7, number: 7, spaceId: SPACE });
      // One transaction, with the defaults of tenantTransaction: it waits for a connection as long as
      // a single query would (Prisma's 2 s would turn a busy pool into a 503), and may last 5 s.
      expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
      expect(db.tenantTransaction).toHaveBeenCalledWith(expect.any(Function));
      // What the case points at, then the lock of the numbering, then the numbers, then the case: all in that one transaction.
      expect(inOneTransaction(contexts.flat())).toBe(true);
      const moment = (mock: jest.Mock): number => mock.mock.invocationCallOrder[0];
      expect(moment(db.tenantTransaction)).toBeLessThan(moment(db.company.findUnique));
      expect(moment(db.company.findUnique)).toBeLessThan(moment(db.$executeRaw));
      expect(moment(db.$executeRaw)).toBeLessThan(moment(db.$queryRaw));
      expect(moment(db.$queryRaw)).toBeLessThan(moment(db.ticket.create));
    });

    it('in a space with a counter, gives the case the number after it and leaves its id to the sequence', async () => {
      const db = caseDb(row(), { id: 40, counter: 11 });

      const data = await created(db, {});

      expect(data).toMatchObject({ number: 12, spaceId: SPACE });
      expect(data).not.toHaveProperty('id');
    });

    it('takes the deadline from the SLA of the priority in its own space', async () => {
      const db = caseDb();

      expect(await created(db, { priority: 'HIGH' })).toMatchObject({ priority: 'HIGH', dueAt: new Date(NOW.getTime() + 8 * 3_600_000) });
      expect(db.slaPolicy.findUnique).toHaveBeenCalledWith({ where: { spaceId_priority: { spaceId: SPACE, priority: 'HIGH' } } });
    });

    it('reads a null as "not sent" in the fields a case cannot be left without', async () => {
      const db = caseDb();
      const dto = { companyId: 2, description: ' No abre ', date: null, status: null, spentMinutes: null, supportTypeIds: null, archived: null, aiGenerated: null, note: null };

      await serviceOn(db).create(dto as unknown as TicketInput, user);

      expect(db.ticket.create.mock.calls).toMatchObject([
        [
          {
            data: {
              date: TODAY,
              companyId: 2,
              description: 'No abre',
              searchText: 'acme no abre',
              status: 'PENDING',
              spentMinutes: 0,
              assignees: undefined,
              supportTypes: undefined,
              archivedAt: null,
              aiGenerated: false,
              createdById: 1,
              lastActivityAt: NOW,
              notes: undefined,
            },
          },
        ],
      ]);
    });

    // The search box matches the name of the company, which the case no longer carries as text.
    it('takes the search key from the name the company has in the catalog', async () => {
      const db = caseDb();

      expect(await created(db, { companyId: 5, description: 'No abre la Facturación' })).toMatchObject({
        companyId: 5,
        searchText: 'corporacion nandu no abre la facturacion',
      });
      expect(db.company.findUnique).toHaveBeenCalledWith({ where: { id: 5 }, select: { name: true } });
    });

    // Whoever registers a case used to take it. Users are not responsibles any more: id 1 only registers it.
    it('leaves the case without a responsible unless one is chosen', async () => {
      const none = caseDb();
      expect(await created(none, {})).toMatchObject({ assignees: undefined, createdById: 1 });
      expect((await created(caseDb(), { assigneeIds: [] })).assignees).toBeUndefined();
      // Nothing to look up in the catalog.
      expect(none.assignee.findMany).not.toHaveBeenCalled();
    });

    it('gives the case the responsibles chosen, each once however many times its id is sent', async () => {
      const db = caseDb();

      expect(await created(db, { assigneeIds: [5, 3, 5] })).toMatchObject({ assignees: { create: [{ assigneeId: 5 }, { assigneeId: 3 }] } });
      expect(db.assignee.findMany).toHaveBeenCalledWith({ where: { id: { in: [5, 3] } }, select: { id: true, name: true } });
    });

    it('refuses a responsible that is not in the catalog, and registers nothing', async () => {
      const db = caseDb();

      await expect(serviceOn(db).create({ companyId: 2, description: 'No abre', assigneeIds: [3, 9] }, user)).rejects.toThrow('El responsable no existe');
      expect(db.ticket.create).not.toHaveBeenCalled();
    });

    it('refuses a case without company, saying that it is required', async () => {
      const db = caseDb();
      const service = serviceOn(db);

      for (const companyId of [undefined, null]) {
        const failure = await service.create({ companyId, description: 'No abre' } as unknown as TicketInput, user).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(BadRequestException);
        expect(failure).toHaveProperty('message', 'La empresa es obligatoria');
      }
      expect(db.ticket.create).not.toHaveBeenCalled();
    });

    it('refuses a company that is not in the catalog', async () => {
      const db = caseDb();

      const failure = await serviceOn(db).create({ companyId: 99, description: 'No abre' }, user).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(BadRequestException);
      expect(failure).toHaveProperty('message', 'La empresa no existe');
      expect(db.ticket.create).not.toHaveBeenCalled();
    });

    it('refuses a case without description', async () => {
      const db = caseDb();
      const service = serviceOn(db);

      for (const description of [undefined, null, '', '   ']) {
        await expect(service.create({ companyId: 2, description } as unknown as TicketInput, user)).rejects.toThrow('La descripción es obligatoria');
      }
      expect(db.ticket.create).not.toHaveBeenCalled();
    });

    describe('support types', () => {
      it('gives the case the types chosen, each once however many times its id is sent', async () => {
        const db = caseDb();

        expect(await created(db, { supportTypeIds: [2, 1, 2] })).toMatchObject({
          supportTypes: { create: [{ supportTypeId: 2 }, { supportTypeId: 1 }] },
        });
        expect(db.supportType.findMany).toHaveBeenCalledWith({ where: { id: { in: [2, 1] } }, select: { id: true, name: true } });
      });

      it('registers a case without types when none is sent, or an empty list', async () => {
        const none = caseDb();
        expect((await created(none, {})).supportTypes).toBeUndefined();
        expect((await created(caseDb(), { supportTypeIds: [] })).supportTypes).toBeUndefined();
        // Nothing to look up in the catalog.
        expect(none.supportType.findMany).not.toHaveBeenCalled();
      });

      it('refuses a type that is not in the catalog, and registers nothing', async () => {
        const db = caseDb();

        const failure = await serviceOn(db).create({ companyId: 2, description: 'No abre', supportTypeIds: [1, 99] }, user).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(BadRequestException);
        expect(failure).toHaveProperty('message', 'El tipo de soporte no existe');
        expect(db.ticket.create).not.toHaveBeenCalled();
      });
    });

    it('registers a case already archived when asked to', async () => {
      expect(await created(caseDb(), { archived: true })).toMatchObject({ archivedAt: NOW });
      expect(await created(caseDb(), { archived: false })).toMatchObject({ archivedAt: null });
    });

    // What each field asks for is in ticket-permissions.spec.ts.
    it('asks who registers it closed or archived for what closing or archiving it would', async () => {
      const refused = new ForbiddenException('No tienes permiso para hacer esto.');
      const base = { companyId: 2, description: 'No abre' };

      for (const [input, permissions] of [
        [{ status: 'RESOLVED' }, ['casos.ver', 'casos.editar', 'casos.archivar']],
        [{ archived: true }, ['casos.ver', 'casos.editar', 'casos.cerrar']],
        [{}, ['casos.ver', 'casos.cerrar', 'casos.archivar']],
      ] as [Partial<TicketInput>, PermissionKey[]][]) {
        const db = caseDb();
        await expect(serviceOn(db).create({ ...base, ...input }, withOnly(...permissions))).rejects.toEqual(refused);
        // Before a number is taken for it.
        expect(db.$queryRaw).not.toHaveBeenCalled();
        expect(db.ticket.create).not.toHaveBeenCalled();
      }

      const db = caseDb();
      await serviceOn(db).create({ ...base, status: 'RESOLVED', archived: true }, withOnly('casos.ver', 'casos.editar', 'casos.cerrar', 'casos.archivar'));
      await serviceOn(db).create(base, withOnly('casos.ver', 'casos.editar'));
      await serviceOn(db).create({ ...base, status: 'RESOLVED', archived: true }, AGENT_USER);
      expect(db.ticket.create).toHaveBeenCalledTimes(3);
    });
  });

  describe('update', () => {
    /** The case the edit writes, and the history lines that go with it. */
    const written = (db: ReturnType<typeof caseDb>): { data: Record<string, unknown>; history: unknown } => ({
      data: (db.ticket.update.mock.calls[0] as [{ data: Record<string, unknown> }])[0].data,
      history: (db.ticketHistory.createMany.mock.calls[0] as [{ data: unknown }])[0].data,
    });

    it('writes the edit and its history lines together, signed by who made it', async () => {
      const db = caseDb();
      // The case as it was, what the edit points at, the edit and its history: one transaction.
      const contexts = [db.ticket.findUnique, db.company.findUnique, db.assignee.findMany, db.ticket.update, db.ticketHistory.createMany].map(contextsOf);

      await serviceOn(db).update(7, { companyId: 5, assigneeIds: [5] }, user);

      expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
      // The first read of the case is the edit's; the one after it is the answer, read once the edit is in.
      expect(inOneTransaction([contexts[0][0], ...contexts.slice(1).flat()])).toBe(true);
      expect(contexts[0][1]?.tx).toBeUndefined();
      expect(db.ticket.update).toHaveBeenCalledWith({
        where: { id: 7 },
        data: {
          lastActivityAt: NOW,
          companyId: 5,
          searchText: 'corporacion nandu no abre la factura',
          assignees: { deleteMany: { assigneeId: { in: [3] } }, createMany: { data: [{ assigneeId: 5 }] } },
        },
      });
      expect(written(db).history).toEqual([
        { field: 'Empresa', oldValue: 'ACME', newValue: 'Corporación Ñandú', ticketId: 7, spaceId: 1, userId: 1 },
        { field: 'Responsables', oldValue: 'Ana', newValue: 'Luis', ticketId: 7, spaceId: 1, userId: 1 },
      ]);
    });

    // Never the default of the column, space 1: a line of another space could not point at the case.
    it('writes the history lines in the space of the case', async () => {
      const db = caseDb(row({ spaceId: 3 }));

      await serviceOn(db).update(7, { companyId: 5 }, user);

      expect(written(db).history).toEqual([{ field: 'Empresa', oldValue: 'ACME', newValue: 'Corporación Ñandú', ticketId: 7, spaceId: 3, userId: 1 }]);
    });

    it('replaces the responsibles of the case with the ones sent, a repeated id counting once', async () => {
      const db = caseDb(row({ assignees: assignedTo(ANA, CLIENT) }));

      await serviceOn(db).update(7, { assigneeIds: [5, 3, 5] }, user);

      expect(written(db).data.assignees).toEqual({ deleteMany: { assigneeId: { in: [8] } }, createMany: { data: [{ assigneeId: 5 }] } });
      expect(written(db).history).toEqual([{ field: 'Responsables', oldValue: 'Ana, Cliente', newValue: 'Ana, Luis', ticketId: 7, spaceId: 1, userId: 1 }]);
    });

    it('leaves the case without responsibles with an empty list, and keeps them when the list is not sent', async () => {
      const emptied = caseDb(row({ assignees: assignedTo(ANA, LUIS) }));
      await serviceOn(emptied).update(7, { assigneeIds: [] }, user);
      expect(written(emptied).data.assignees).toEqual({ deleteMany: { assigneeId: { in: [3, 5] } }, createMany: undefined });
      expect(written(emptied).history).toEqual([{ field: 'Responsables', oldValue: 'Ana, Luis', newValue: null, ticketId: 7, spaceId: 1, userId: 1 }]);

      const kept = caseDb(row({ assignees: assignedTo(ANA, LUIS) }));
      await serviceOn(kept).update(7, { status: 'RESOLVED' }, user);
      expect(written(kept).data).not.toHaveProperty('assignees');
      expect(kept.assignee.findMany).not.toHaveBeenCalled();
    });

    it('replaces the support types of the case with the ones sent, a repeated id counting once', async () => {
      const db = caseDb(row({ supportTypes: carrying(TRAINING, FAILURE) }));

      await serviceOn(db).update(7, { supportTypeIds: [3, 2, 3] }, user);

      expect(written(db).data.supportTypes).toEqual({ deleteMany: { supportTypeId: { in: [1] } }, createMany: { data: [{ supportTypeId: 3 }] } });
      expect(written(db).history).toEqual([
        { field: 'Tipos de soporte', oldValue: 'Capacitación, Falla del sistema', newValue: 'Error de usuario, Falla del sistema', ticketId: 7, spaceId: 1, userId: 1 },
      ]);
    });

    it('takes every type off the case with an empty list', async () => {
      const db = caseDb(row({ supportTypes: carrying(TRAINING, FAILURE) }));

      await serviceOn(db).update(7, { supportTypeIds: [] }, user);

      expect(written(db).data.supportTypes).toEqual({ deleteMany: { supportTypeId: { in: [1, 2] } }, createMany: undefined });
      expect(written(db).history).toEqual([{ field: 'Tipos de soporte', oldValue: 'Capacitación, Falla del sistema', newValue: null, ticketId: 7, spaceId: 1, userId: 1 }]);
    });

    it('leaves the types as they are when the list is not sent', async () => {
      const db = caseDb(row({ supportTypes: carrying(TRAINING) }));

      await serviceOn(db).update(7, { status: 'RESOLVED' }, user);

      expect(written(db).data).not.toHaveProperty('supportTypes');
      expect(db.supportType.findMany).not.toHaveBeenCalled();
    });

    it.each([
      [{ supportTypeIds: [2, 99] }, 'El tipo de soporte no existe'],
      [{ assigneeIds: [3, 99] }, 'El responsable no existe'],
      [{ companyId: 99 }, 'La empresa no existe'],
    ])('refuses %j, which is not in the catalog, and writes nothing', async (input, message) => {
      const db = caseDb(row({ supportTypes: carrying(TRAINING) }));

      const failure = await serviceOn(db).update(7, input, user).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(BadRequestException);
      expect(failure).toHaveProperty('message', message);
      expect(db.ticket.update).not.toHaveBeenCalled();
      expect(db.ticketHistory.createMany).not.toHaveBeenCalled();
    });

    it('archives a case without moving its last activity, and says so in the history', async () => {
      const db = caseDb();

      await serviceOn(db).update(7, { archived: true }, user);

      expect(db.ticket.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { archivedAt: NOW } });
      expect(written(db).history).toEqual([{ field: 'Archivado', oldValue: 'No', newValue: 'Sí', ticketId: 7, spaceId: 1, userId: 1 }]);
    });

    it('answers 404 "El caso no existe" for a case that is not there', async () => {
      const db = caseDb(null);

      // Also for who could not edit it.
      for (const who of [user, withOnly('casos.ver', 'casos.cerrar')]) {
        const failure = await serviceOn(db).update(99, { archived: true }, who).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(NotFoundException);
        expect(failure).toHaveProperty('message', 'El caso no existe');
      }
      expect(db.ticket.update).not.toHaveBeenCalled();
    });

    // The route lets in who has any of the three (docs/multi-tenant.md 4): what each one changes is checked here.
    describe('by who has some of the permissions', () => {
      const closes = withOnly('casos.ver', 'casos.cerrar');
      const archives = withOnly('casos.ver', 'casos.archivar');
      const edits = withOnly('casos.ver', 'casos.editar');
      const resolved = row({ status: 'RESOLVED', resolvedAt: NOW });

      it.each([
        ['closes it', row(), { status: 'RESOLVED' }, closes],
        ['closes it and tells the client', row(), { status: 'RESOLVED', customerReply: 'Buen día.' }, closes],
        ['opens it again', resolved, { status: 'PENDING' }, closes],
        ['archives it', resolved, { archived: true }, archives],
        ['brings it back', row({ archivedAt: NOW }), { archived: false }, archives],
        ['edits it', row(), { description: 'Otra', status: 'UNRESOLVED', customerReply: 'Buen día.' }, edits],
        // The state and the archive as the case has them are no change of them.
        ['edits a closed one', resolved, { description: 'Otra', status: 'RESOLVED', archived: false }, edits],
      ] as [string, Record<string, unknown>, TicketInput, typeof user][])('is written when it %s', async (_case, found, dto, who) => {
        const db = caseDb(found);
        await serviceOn(db).update(7, dto, who);
        expect(db.ticket.update).toHaveBeenCalledTimes(1);
      });

      // It asks for no permission. Written, it would be activity, and the case would not be a forgotten one.
      it.each([
        ['nothing', {}],
        ['the state it has', { status: 'PENDING' }],
        ['a field without a value', { description: null }],
      ] as [string, TicketInput][])('writes nothing when it sends %s', async (_case, dto) => {
        for (const who of [closes, archives]) {
          const db = caseDb(row());
          await serviceOn(db).update(7, dto, who);
          expect(db.ticket.update).not.toHaveBeenCalled();
        }
      });

      it.each([
        ['closes it', row(), { status: 'RESOLVED' }, edits],
        ['opens it again', resolved, { status: 'PENDING' }, edits],
        ['closes it and edits it', row(), { status: 'RESOLVED', description: 'Otra' }, closes],
        ['writes to the client of a closed one', resolved, { customerReply: 'Buen día.' }, closes],
        ['archives it', row(), { archived: true }, edits],
        ['archives it and edits it', row(), { archived: true, priority: 'HIGH' }, archives],
        ['closes it and archives it', row(), { status: 'RESOLVED', archived: true }, closes],
      ] as [string, Record<string, unknown>, TicketInput, typeof user][])('is refused whole when it %s', async (_case, found, dto, who) => {
        const db = caseDb(found);
        await expect(serviceOn(db).update(7, dto, who)).rejects.toEqual(new ForbiddenException('No tienes permiso para hacer esto.'));
        expect(db.ticket.update).not.toHaveBeenCalled();
        expect(db.ticketHistory.createMany).not.toHaveBeenCalled();
      });
    });

    // Whether an edit opens the case again depends on the state another edit may be writing.
    it('reads the case under the lock of its edits', async () => {
      const db = caseDb();

      await serviceOn(db).update(7, { status: 'PENDING' }, user);

      const [sql, ...values] = db.$executeRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
      expect([sqlText(sql), ...values]).toEqual([EDIT_LOCK, 7313, 'ticket:1:7']);
      expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.ticket.findUnique.mock.invocationCallOrder[0]);
    });
  });

  // What the bell tells the user a responsible is, when somebody else gives them a case or takes them off one,
  // and when the case of one of their notices is archived (src/notices/).
  describe('the notices of the bell', () => {
    /** Luis is the user 21, an agent of the space. Ana is the user 1, who makes the writes of these tests. Cliente is nobody. */
    const LINKS: Links = {
      [LUIS.id]: { userId: 21, membership: member() },
      [ANA.id]: { userId: user.id, membership: member({ role: { systemKey: 'ADMIN', permissions: [] } }) },
    };

    it('tells the user of each responsible a new case is given, once it is stored, and not who registers it', async () => {
      const db = caseDb(row(), { id: 7 }, LINKS);
      const { events, told } = listening();
      const writes = contextsOf(db.notice.createMany);

      await serviceOn(db, 48, SPACE, fakeAudit(), events).create({ companyId: 2, description: 'No abre', assigneeIds: [5, 3, 8] }, user);

      expect(db.notice.createMany.mock.calls).toEqual([[{ data: [{ spaceId: SPACE, userId: 21, ticketId: 7, actorId: user.id }] }]]);
      // In the transaction of the case, after it: the notice points at it.
      expect(inOneTransaction(writes)).toBe(true);
      expect(db.ticket.create.mock.invocationCallOrder[0]).toBeLessThan(db.notice.createMany.mock.invocationCallOrder[0]);
      expect(told).toEqual([{ spaceId: SPACE, userId: 21, inTransaction: false }]);
      expect(db.notice.deleteMany).not.toHaveBeenCalled();
    });

    // The link stays when its user leaves the space or may no longer see the cases (`ASSIGNEES`): the bell does not.
    // The assistant attends no case: no link to it is left by the API, and one left in the database tells it nothing.
    it.each<[string, Membership | null, boolean]>([
      ['an agent of the space', member(), true],
      ['of a role of the team that sees the cases', member({ role: { systemKey: null, permissions: [Permission.CASOS_VER] } }), true],
      ['a superadmin, whatever their role', member({ role: { systemKey: null, permissions: [Permission.DASHBOARD_VER] }, user: account({ isSuperadmin: true }) }), true],
      ['of a role of the team that does not see the cases', member({ role: { systemKey: null, permissions: [Permission.DASHBOARD_VER] } }), false],
      ['taken out of the space', member({ removedAt: NOW }), false],
      ['deactivated in the space', member({ active: false }), false],
      ['deactivated in every space', member({ user: account({ active: false }) }), false],
      ['the assistant of the space, an agent that sees the cases', member({ user: account({ isAssistant: true }) }), false],
    ])('tells the user of a responsible who is %s only while they may see the case', async (_who, membership, tellsThem) => {
      const db = caseDb(row(), { id: 7 }, { [LUIS.id]: { userId: 21, membership } });
      const { events, told } = listening();

      await serviceOn(db, 48, SPACE, fakeAudit(), events).create({ companyId: 2, description: 'No abre', assigneeIds: [5] }, user);

      expect(db.notice.createMany).toHaveBeenCalledTimes(tellsThem ? 1 : 0);
      expect(told.map(({ userId }) => userId)).toEqual(tellsThem ? [21] : []);
    });

    it('tells the users of the responsibles an edit adds, and not of the ones the case keeps', async () => {
      const db = caseDb(row({ assignees: assignedTo(CLIENT) }), { id: 7 }, { ...LINKS, [CLIENT.id]: { userId: 30, membership: member() } });
      const { events, told } = listening();
      const writes = contextsOf(db.notice.createMany);

      await serviceOn(db, 48, SPACE, fakeAudit(), events).update(7, { assigneeIds: [8, 5, 3] }, user);

      expect(db.notice.createMany.mock.calls).toEqual([[{ data: [{ spaceId: 1, userId: 21, ticketId: 7, actorId: user.id }] }]]);
      expect(inOneTransaction(writes)).toBe(true);
      expect(db.notice.deleteMany).not.toHaveBeenCalled();
      expect(told).toEqual([{ spaceId: SPACE, userId: 21, inTransaction: false }]);
    });

    // Their bell has one less: told nothing, it would go on counting it.
    it('takes from the user of a responsible an edit takes off their unread notice of the case, and tells them', async () => {
      const db = caseDb(row({ assignees: assignedTo(ANA, LUIS) }), { id: 7 }, LINKS, [{ userId: 21, readAt: null }]);
      const { events, told } = listening();
      const writes = [db.notice.findMany, db.notice.deleteMany].map(contextsOf);

      await serviceOn(db, 48, SPACE, fakeAudit(), events).update(7, { assigneeIds: [3] }, user);

      // Who has one is read before it goes: the delete answers only how many went.
      expect(db.notice.findMany.mock.calls).toEqual([[{ where: { userId: { in: [21] }, readAt: null, ticketId: 7 }, select: { userId: true } }]]);
      expect(db.notice.deleteMany.mock.calls).toEqual([[{ where: { ticketId: 7, userId: { in: [21] }, readAt: null } }]]);
      expect(db.notice.findMany.mock.invocationCallOrder[0]).toBeLessThan(db.notice.deleteMany.mock.invocationCallOrder[0]);
      expect(inOneTransaction(writes.flat())).toBe(true);
      expect(db.notice.createMany).not.toHaveBeenCalled();
      expect(told).toEqual([{ spaceId: SPACE, userId: 21, inTransaction: false }]);
    });

    // A notice that is read stays: it says what happened, and the bell shows it as it did.
    it('deletes nothing and tells nobody when the user of a responsible an edit takes off had read their notice of the case', async () => {
      const db = caseDb(row({ assignees: assignedTo(ANA, LUIS) }), { id: 7 }, LINKS, [{ userId: 21, readAt: NOW }]);
      const { events, told } = listening();

      await serviceOn(db, 48, SPACE, fakeAudit(), events).update(7, { assigneeIds: [3] }, user);

      expect(db.notice.findMany).toHaveBeenCalledTimes(1);
      expect([db.notice.createMany, db.notice.deleteMany].map((write) => write.mock.calls.length)).toEqual([0, 0]);
      expect(told).toEqual([]);
    });

    // The bell leaves out the notices of an archived case (`NoticesService.list`), read or not.
    it.each([
      ['archived', row(), true],
      ['brought back', row({ archivedAt: NOW }), false],
    ])('tells once each the users with a notice of a case that is %s', async (_how, found, archived) => {
      const db = caseDb(found, { id: 7 }, LINKS, [
        { userId: 21, readAt: null },
        { userId: 30, readAt: NOW },
        { userId: 21, readAt: NOW },
      ]);
      const { events, told } = listening();
      const reads = contextsOf(db.notice.findMany);

      await serviceOn(db, 48, SPACE, fakeAudit(), events).update(7, { archived }, user);

      expect(db.notice.findMany.mock.calls).toEqual([[{ where: { ticketId: 7 }, select: { userId: true } }]]);
      expect(inOneTransaction(reads)).toBe(true);
      expect(told).toEqual([
        { spaceId: SPACE, userId: 21, inTransaction: false },
        { spaceId: SPACE, userId: 30, inTransaction: false },
      ]);
    });

    it('tells a user once of an edit that takes them off the case and archives it', async () => {
      const db = caseDb(row({ assignees: assignedTo(ANA, LUIS) }), { id: 7 }, LINKS, [{ userId: 21, readAt: null }]);
      const { events, told } = listening();

      await serviceOn(db, 48, SPACE, fakeAudit(), events).update(7, { assigneeIds: [3], archived: true }, user);

      expect(db.notice.deleteMany).toHaveBeenCalledTimes(1);
      expect(told).toEqual([{ spaceId: SPACE, userId: 21, inTransaction: false }]);
    });

    it('reads, writes and tells nothing for an edit that leaves the responsibles and the archive as they are', async () => {
      const db = caseDb(row({ assignees: assignedTo(LUIS) }), { id: 7 }, LINKS, [{ userId: 21, readAt: null }]);
      const { events, told } = listening();

      await serviceOn(db, 48, SPACE, fakeAudit(), events).update(7, { assigneeIds: [5], status: 'RESOLVED', archived: false }, user);

      expect([db.notice.findMany, db.notice.createMany, db.notice.deleteMany].map((query) => query.mock.calls.length)).toEqual([0, 0, 0]);
      expect(told).toEqual([]);
    });

    // Told before the commit, the browser would ask for a notice that is not there, or never will be.
    it('tells nobody of a write that is undone', async () => {
      const db = caseDb(row({ assignees: [] }), { id: 7 }, LINKS);
      const run = db.tenantTransaction.getMockImplementation()!;
      db.tenantTransaction.mockImplementation(async (work, options) => {
        await run(work, options);
        throw new Error('no se pudo confirmar');
      });
      const { events, told } = listening();

      await expect(serviceOn(db, 48, SPACE, fakeAudit(), events).update(7, { assigneeIds: [5] }, user)).rejects.toThrow('no se pudo confirmar');

      expect(db.notice.createMany).toHaveBeenCalledTimes(1);
      expect(told).toEqual([]);
    });
  });

  // A column the cases are filtered or ordered by without an index makes every list, export and
  // reminder that uses it read the whole table. The exports and the dashboard filter with the same
  // `buildWhere` as the list, so the list with every filter and every order, and the bell, cover them.
  describe('indexes of the database', () => {
    type Model = { fields: Map<string, string>; indexed: Set<string> };
    type Query = { where: Record<string, unknown>; orderBy: Record<string, unknown> | Record<string, unknown>[] };
    /** Used without an index on purpose. */
    const UNINDEXED = [
      // Four values, each a large part of the cases: through an index PostgreSQL still reads most of
      // the table, and counts them no faster (measured on 200,000 cases).
      'Ticket.priority',
      // Searched with `contains`, anywhere in the text: an index finds only what a text starts with.
      'Ticket.searchText',
      'TicketNote.searchText',
    ];

    /**
     * The models of prisma/schema.prisma: the type of each field, and the fields an index starts with.
     * The lists and the bell look at the cases of one space and name it (`spaceWhere`; from phase 1C
     * every query of a table of a space does, docs/multi-tenant.md 3.2): an index that starts with the
     * space serves the field after it, as `@@index([spaceId, status])` serves the status and
     * `@@unique([spaceId, number])` the number. The test below checks that they name it.
     */
    function schemaModels(): Map<string, Model> {
      const schema = readFileSync(join(__dirname, '../../prisma/schema.prisma'), 'utf8');
      const models = new Map<string, Model>();
      for (const [, name, body] of schema.matchAll(/^model (\w+) \{\r?\n([\s\S]*?)^\}/gm)) {
        const model: Model = { fields: new Map(), indexed: new Set() };
        for (const line of body.split(/\r?\n/).map((text) => text.trim())) {
          const index = /^@@(?:id|index|unique)\(\[(\w+)(?:\s*,\s*(\w+))?/.exec(line);
          const field = /^(\w+)\s+(\w+)/.exec(line);
          if (index) {
            model.indexed.add(index[1]);
            if (index[1] === 'spaceId' && index[2]) model.indexed.add(index[2]);
          } else if (field) {
            model.fields.set(field[1], field[2]);
            if (/\s@(?:id|unique)\b/.test(line)) model.indexed.add(field[1]);
          }
        }
        models.set(name, model);
      }
      return models;
    }

    /** `Model.field` of each column `where` compares, the ones of a relation under the model of the relation. */
    function filtered(models: Map<string, Model>, model: string, where: Record<string, unknown>, columns: Set<string>): void {
      for (const [key, value] of Object.entries(where)) {
        const related = models.get(model)?.fields.get(key);
        if (['AND', 'OR', 'NOT'].includes(key)) {
          for (const part of [value].flat() as Record<string, unknown>[]) filtered(models, model, part, columns);
        } else if (related && models.has(related)) {
          // Under `some`, `every`, `none` or `is`: a filter of the related model.
          for (const part of Object.values(value as object) as Record<string, unknown>[]) filtered(models, related, part, columns);
        } else columns.add(`${model}.${key}`);
      }
    }

    /** `Model.field` an order starts with. What comes after it only breaks ties. */
    function orderedBy(models: Map<string, Model>, model: string, orderBy: Query['orderBy']): string {
      const [[key, value]] = Object.entries([orderBy].flat()[0]);
      const related = models.get(model)?.fields.get(key);
      return related && models.has(related) ? orderedBy(models, related, value as Query['orderBy']) : `${model}.${key}`;
    }

    /** What the list of cases asks for with every filter, in each of its orders, and what the bell asks for. */
    async function queries(): Promise<Query[]> {
      // Required: a new filter does not compile until it is added here.
      const every: Required<TicketFilters> = {
        status: ['PENDING'],
        assignee: 3,
        companyId: 2,
        priority: 'HIGH',
        moduleId: 4,
        supportType: 1,
        createdBy: 1,
        archived: 'only',
        from: '2026-11-01',
        to: '2026-11-30',
        overdue: true,
        stale: true,
        promise: 'due',
        q: 'SOP-00012',
        sort: 'date',
        dir: 'asc',
        page: 1,
        pageSize: 50,
      };
      const list = listDb([]);
      for (const sort of [undefined, 'date', 'company', 'status'] as const) await serviceOn(list).list({ ...every, sort });
      const bell = { ticket: { findMany: jest.fn().mockResolvedValue([]) } };
      await serviceOn(bell).reminders();
      return [list.ticket.findMany, bell.ticket.findMany].flatMap((findMany) => (findMany.mock.calls as [Query][]).map(([query]) => query));
    }

    it('has one for each column the list, with any filter or order, and the bell filter or order the cases by', async () => {
      const models = schemaModels();
      const used = new Set<string>();
      for (const { where, orderBy } of await queries()) {
        // PostgreSQL 17 has no skip scan: for a query that does not name the space, an index that
        // starts with it serves neither the filter nor the order, and the whole table is read and sorted.
        expect(where).toMatchObject({ spaceId: SPACE });
        filtered(models, 'Ticket', where, used);
        used.add(orderedBy(models, 'Ticket', orderBy));
      }

      const unindexed = [...used].filter((column) => {
        const [model, field] = column.split('.');
        return !models.get(model)?.indexed.has(field);
      });
      // Both ways: a column left out on purpose that is no longer used, or got an index, leaves the list too.
      expect(unindexed.sort()).toEqual([...UNINDEXED].sort());
      // A code in the search box and the default order go by the number of the case, which the
      // unique index of its space serves; the id is what the routes go by.
      expect(used).toContain('Ticket.number');
      expect(models.get('Ticket')?.indexed.has('number')).toBe(true);
    });

    it('reads an index that starts with the space as one of the field after it, and only that one', () => {
      const ticket = schemaModels().get('Ticket');
      for (const field of ['id', 'spaceId', 'number', 'status', 'date', 'dueAt', 'lastActivityAt', 'promisedDate', 'archivedAt', 'companyId', 'moduleId']) {
        expect(ticket?.indexed.has(field)).toBe(true);
      }
      // `@@unique([id, spaceId])` starts with the id: it says nothing of the space alone, which `@@index([spaceId, ...])` covers.
      expect(ticket?.indexed.has('priority')).toBe(false);
      expect(ticket?.indexed.has('time')).toBe(false);
    });
  });
});
