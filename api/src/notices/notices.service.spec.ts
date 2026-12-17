import { NotFoundException } from '@nestjs/common';
import { TEST_SPACE, fakeTenantPrisma, inRequests, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import type { NoticeEvent } from '../events/events.service';
import type { SettingsService } from '../settings/settings.service';
import { spaceContext } from '../spaces/space-context';
import { readTransaction } from '../spaces/tenant-prisma';
import { NOW, stored } from '../tickets/testing';
import { MAX_SHOWN, NoticesService } from './notices.service';

describe('NoticesService', () => {
  const ana = testUser({ id: 1, username: 'ana', name: 'Ana', role: 'AGENT' });
  const luis = testUser({ id: 2, username: 'luis', name: 'Luis', role: 'AGENT' });
  const DAY_MS = 86_400_000;

  /** A notice as the table holds it. */
  interface Row {
    id: number;
    userId: number;
    ticketId: number;
    actorId: number | null;
    createdAt: Date;
    readAt: Date | null;
  }
  /** What the service filters the notices by. The space is the filter of TenantPrisma, not the service's. */
  interface Where {
    userId?: number;
    id?: number | { lte: number };
    readAt?: null;
    createdAt?: { gte: Date };
    ticket?: { archivedAt: null };
  }
  /** Whether `row` is one `where` picks, the cases `archived` being the archived ones. */
  const matches = (row: Row, where: Where, archived: readonly number[]): boolean =>
    (where.userId === undefined || row.userId === where.userId) &&
    (where.id === undefined || (typeof where.id === 'number' ? row.id === where.id : row.id <= where.id.lte)) &&
    (where.readAt === undefined || row.readAt === null) &&
    (where.createdAt === undefined || row.createdAt >= where.createdAt.gte) &&
    (where.ticket?.archivedAt !== null || !archived.includes(row.ticketId));

  /** Who assigned the cases, by id. */
  const NAMES: Record<number, string> = { 9: 'Marta' };

  /** A notice of `userId`, `days` old, of the case `ticketId`, assigned by Marta unless `more` says. */
  const notice = (id: number, userId: number, more: Partial<Row> = {}): Row => ({
    id,
    userId,
    ticketId: 7,
    actorId: 9,
    createdAt: new Date(NOW.getTime() - id * 60_000),
    readAt: null,
    ...more,
  });

  /**
   * The service over a fake table of notices (`rows`), whose cases have 2 observations and no file, and are not
   * archived unless `archived` says. `told` keeps whose streams it told their notices changed, and whether a
   * transaction was still open then.
   */
  const setup = (rows: Row[], archived: number[] = []) => {
    const picks = (where: Where) => (row: Row) => matches(row, where, archived);
    const db = fakeTenantPrisma({
      notice: {
        findMany: jest.fn(({ where, orderBy, take }: { where: Where; orderBy: { id: 'desc' }; take: number }) => {
          expect(orderBy).toEqual({ id: 'desc' });
          const found = rows.filter(picks(where)).sort((a, b) => b.id - a.id);
          return Promise.resolve(
            found.slice(0, take).map((row) => ({
              ...row,
              actor: row.actorId === null ? null : { name: NAMES[row.actorId] },
              ticket: { ...stored({ id: row.ticketId }), createdBy: null, notes: [] },
            })),
          );
        }),
        count: jest.fn(({ where }: { where: Where }) => Promise.resolve(rows.filter(picks(where)).length)),
        updateMany: jest.fn(({ where, data }: { where: Where; data: { readAt: Date } }) => {
          const changed = rows.filter(picks(where));
          for (const row of changed) row.readAt = data.readAt;
          return Promise.resolve({ count: changed.length });
        }),
        findFirst: jest.fn(({ where }: { where: Where }) => Promise.resolve(rows.find(picks(where)) ?? null)),
      },
      ticketNote: { groupBy: jest.fn(({ where }: { where: { ticketId: { in: number[] } } }) => Promise.resolve(where.ticketId.in.map((ticketId) => ({ ticketId, _count: 2 })))) },
      attachment: { groupBy: jest.fn().mockResolvedValue([]) },
    });
    const settings: Pick<SettingsService, 'reminderRules'> = { reminderRules: () => Promise.resolve({ staleBefore: null, promiseSoonDays: 3 }) };
    const events = new EventsService();
    const told: (NoticeEvent & { inTransaction: boolean })[] = [];
    events.notices$.subscribe((notice) => told.push({ ...notice, inTransaction: spaceContext.getStore()?.tx !== undefined }));
    return { db, rows, told, service: inRequests(new NoticesService(db.client, settings as SettingsService, events)) };
  };

  beforeAll(() => jest.useFakeTimers({ now: NOW }));
  afterAll(() => jest.useRealTimers());

  describe('the list', () => {
    it('has the notices of who asks of the last 30 days, the newest first, each with who assigned the case and the case as the list shows it', async () => {
      const { service } = setup([
        notice(1, ana.id, { createdAt: new Date(NOW.getTime() - 31 * DAY_MS) }),
        notice(2, ana.id, { ticketId: 12 }),
        notice(3, ana.id, { readAt: NOW, actorId: null }),
        notice(4, ana.id),
        notice(5, luis.id),
      ]);

      const { items, unread } = await service.list(ana);

      expect(items.map(({ id, readAt, actor }) => ({ id, readAt, actor }))).toEqual([
        { id: 4, readAt: null, actor: 'Marta' },
        { id: 3, readAt: NOW, actor: null },
        { id: 2, readAt: null, actor: 'Marta' },
      ]);
      expect(items[2]).toMatchObject({ createdAt: new Date(NOW.getTime() - 2 * 60_000), ticket: { id: 12, code: 'SOP-00012', company: 'ACME', notesCount: 2, attachmentsCount: 0 } });
      expect(unread).toBe(2);
    });

    it(`shows the newest ${MAX_SHOWN}, and counts every one of the last days that is unread`, async () => {
      const { service } = setup(Array.from({ length: 25 }, (_, index) => notice(index + 1, ana.id)));

      const { items, unread } = await service.list(ana);

      expect(items.map(({ id }) => id)).toEqual(Array.from({ length: MAX_SHOWN }, (_, index) => 25 - index));
      expect(unread).toBe(25);
    });

    // As the case leaves the list of cases (README), and comes back to the bell with it.
    it('leaves out the notices of an archived case, read or not, from the list and from the count', async () => {
      const { service } = setup(
        [notice(1, ana.id, { ticketId: 12 }), notice(2, ana.id), notice(3, ana.id, { ticketId: 12, readAt: NOW }), notice(4, ana.id, { ticketId: 12 })],
        [12],
      );

      const { items, unread } = await service.list(ana);

      expect(items.map(({ id }) => id)).toEqual([2]);
      expect(unread).toBe(1);
    });

    // What is marked does not look at the archive: every one up to the newest they saw, also one whose case is archived.
    it('marks read the notices of an archived case too, and answers without them', async () => {
      const { rows, service } = setup([notice(1, ana.id, { ticketId: 12 }), notice(2, ana.id), notice(3, ana.id, { ticketId: 12 })], [12]);

      const answer = await service.markUpTo(ana, 2);

      expect(rows.map(({ readAt }) => readAt)).toEqual([NOW, NOW, null]);
      expect(answer).toMatchObject({ items: [{ id: 2 }], unread: 0 });
    });

    // One connection, the space named once, and a read of the cases as the list of cases reads them.
    it('reads the notices, how many are unread and what their cases have in one transaction of reads', async () => {
      const { db, service } = setup([notice(1, ana.id), notice(2, ana.id, { ticketId: 12 })]);

      await service.list(ana);

      expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
      expect(db.tenantTransaction.mock.calls[0][1]).toEqual(readTransaction(4));
      expect(db.ticketNote.groupBy).toHaveBeenCalledWith({ by: ['ticketId'], where: { ticketId: { in: [12, 7] } }, _count: true });
    });
  });

  describe('marking them read', () => {
    it('marks the ones of who asks up to the one they saw, and none of anybody else', async () => {
      const { rows, service } = setup([notice(1, ana.id), notice(2, luis.id), notice(3, ana.id), notice(4, ana.id)]);

      const answer = await service.markUpTo(ana, 3);

      expect(rows.map(({ id, readAt }) => [id, readAt])).toEqual([
        [1, NOW],
        [2, null],
        [3, NOW],
        [4, null],
      ]);
      expect(answer.unread).toBe(1);
      expect(answer.items.map(({ id }) => id)).toEqual([4, 3, 1]);
    });

    it('keeps the moment a notice was read the first time', async () => {
      const before = new Date(NOW.getTime() - DAY_MS);
      const { rows, service } = setup([notice(1, ana.id, { readAt: before }), notice(2, ana.id)]);

      await service.markUpTo(ana, 2);
      await service.markOne(ana, 1);

      expect(rows.map(({ readAt }) => readAt)).toEqual([before, NOW]);
    });

    it('marks one, of who asks, and answers the list', async () => {
      const { rows, service } = setup([notice(1, ana.id), notice(2, ana.id)]);

      const answer = await service.markOne(ana, 1);

      expect(rows.map(({ readAt }) => readAt)).toEqual([NOW, null]);
      expect(answer.unread).toBe(1);
    });

    it('answers 404 "El aviso no existe" for one of somebody else, or none, and marks nothing', async () => {
      const { rows, told, service } = setup([notice(1, luis.id)]);

      for (const id of [1, 99]) await expect(service.markOne(ana, id)).rejects.toEqual(new NotFoundException('El aviso no existe'));

      expect(rows[0].readAt).toBeNull();
      expect(told).toEqual([]);
    });

    // Their other tabs and devices would go on counting them as new. Only theirs: the bell of nobody else changed.
    it('tells the streams of who read some in the space once the mark is committed, once for each mark', async () => {
      const { told, service } = setup([notice(1, ana.id), notice(2, luis.id), notice(3, ana.id), notice(4, ana.id)]);

      await service.markUpTo(ana, 3);
      await service.markOne(ana, 4);

      expect(told).toEqual([
        { spaceId: TEST_SPACE, userId: ana.id, inTransaction: false },
        { spaceId: TEST_SPACE, userId: ana.id, inTransaction: false },
      ]);
    });

    // Nothing changed in any bell: a stream told of it would only ask for the same list again.
    it('tells nobody when the mark reads none: the ones up to it, or that one, were read already', async () => {
      const { rows, told, service } = setup([notice(1, ana.id, { readAt: NOW }), notice(2, luis.id), notice(3, ana.id)]);

      await service.markUpTo(ana, 2);
      await service.markOne(ana, 1);

      expect(rows.map(({ readAt }) => readAt)).toEqual([NOW, null, null]);
      expect(told).toEqual([]);
    });
  });
});
