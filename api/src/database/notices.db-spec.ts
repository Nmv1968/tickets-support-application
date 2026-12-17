import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Permission, PrismaClient } from '@prisma/client';
import { SpacePurge } from '../admin/space-purge.service';
import { AssigneesService } from '../assignees/assignees.service';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/auth';
import { inSpace, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import type { NoticeEvent } from '../events/events.service';
import { NoticesService } from '../notices/notices.service';
import type { SettingsService } from '../settings/settings.service';
import { spaceContext } from '../spaces/space-context';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { TicketsService } from '../tickets/tickets.service';
import { SCHEMA, createTestDatabase, describeDatabase, failureOf, newCase, prismaCli, urlWithContext } from './testing';
import type { ConnectionContext, TestDatabase } from './testing';

// The notices of the bell (src/notices/, migration 20261217110000_notices) on a real PostgreSQL, as the role
// the API connects as: who sees each one, the ones a write of a case leaves and takes away, the ones an edit of
// a responsible takes from the user it stops being, what a person reads and marks of theirs (and that their streams
// hear of a mark), and that they go with their case, their user and their space. Which write tells whom: tickets/tickets.service.spec.ts and
// assignees/assignees.controller.spec.ts. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

describeDatabase(__filename, 'the notices of the bell', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables, a superuser: prepares the data, and reads past any policy. */
  let owner: PrismaClient;
  let apiUrl: string;
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let tickets: TicketsService;
  let notices: NoticesService;
  let assignees: AssigneesService;
  /** The same, with an audit that writes nothing, and says so: its edits fail at the end of their transaction. */
  let brokenAssignees: AssigneesService;
  let events: EventsService;
  let uploads: string;
  const saved = { ...process.env };
  const told: NoticeEvent[] = [];

  /** Clients of the role of the API without TenantPrisma, one for each context. */
  const clients = new Map<string, PrismaClient>();
  const api = (context: ConnectionContext = {}): PrismaClient => {
    const key = JSON.stringify(context);
    const made = clients.get(key) ?? new PrismaClient({ datasourceUrl: urlWithContext(apiUrl, context) });
    clients.set(key, made);
    return made;
  };

  /** Who works in space 2: Ana registers and edits the cases, Luis attends them. Each is a responsible of the catalog. */
  let ana: AuthUser;
  let luis: AuthUser;
  /** The company of space 2, and its responsibles by name. */
  let company: number;
  const responsible: Record<'ana' | 'luis', number> = { ana: 0, luis: 0 };

  /** `work` as a request of `user` in space 2, once JwtGuard let them in. */
  const as = <T>(user: AuthUser, work: () => Promise<T>, spaceId = 2): Promise<T> =>
    inSpace(spaceId, work, { userId: user.id, permissions: user.permissions, actor: { id: user.id, username: user.username, asSuperadmin: false } });

  /** A case of space 2 that Ana registers, with the responsibles `assigneeIds`. */
  const registered = (assigneeIds: number[]) => as(ana, () => tickets.create({ companyId: company, description: 'No imprime la factura', assigneeIds }, ana));

  /** The notices of a case as the table has them, oldest first. */
  const noticesOf = (ticketId: number) => owner.notice.findMany({ where: { ticketId }, orderBy: { id: 'asc' } });

  beforeAll(async () => {
    db = await createTestDatabase('notices');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    apiUrl = await db.apiUrl();
    root = new PrismaClient({ datasourceUrl: apiUrl });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    const audit = new AuditService(prisma);
    const settings = { reminderRules: () => Promise.resolve({ staleBefore: null, promiseSoonDays: 0 }) } as unknown as SettingsService;
    events = new EventsService();
    events.notices$.subscribe((notice) => told.push(notice));
    tickets = new TicketsService(prisma, settings, audit, events);
    notices = new NoticesService(prisma, settings, events);
    assignees = new AssigneesService(prisma, audit, events);
    brokenAssignees = new AssigneesService(prisma, { record: () => Promise.reject(new Error('sin auditoría')) } as unknown as AuditService, events);
    uploads = await mkdtemp(join(tmpdir(), 'soporte-avisos-'));
    process.env.UPLOAD_DIR = uploads;

    for (const id of [2, 3]) await owner.space.create({ data: { id, slug: `espacio-${id}`, name: `Espacio ${id}`, lastTicketNumber: 0 } });
    await owner.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 3)`;
    const role = await owner.spaceRole.create({ data: { spaceId: 2, name: 'Mesa', nameKey: 'mesa', permissions: [Permission.CASOS_VER, Permission.CASOS_EDITAR] } });
    const member = async (username: string, name: string): Promise<AuthUser> => {
      const { id } = await owner.user.create({ data: { username, name } });
      await owner.membership.create({ data: { spaceId: 2, userId: id, roleId: role.id } });
      return testUser({ id, username, name, role: null, spaceRole: { id: role.id, name: role.name, systemKey: null }, permissions: ['casos.ver', 'casos.editar'] });
    };
    ana = await member('ana', 'Ana');
    luis = await member('luis', 'Luis');
    company = (await owner.company.create({ data: { spaceId: 2, name: 'Ferretería Norte', sortKey: 'ferreteria norte' } })).id;
    for (const user of [ana, luis] as const) {
      const key = user.username as 'ana' | 'luis';
      responsible[key] = (await owner.assignee.create({ data: { spaceId: 2, name: user.name, nameKey: key, userId: user.id } })).id;
    }
  }, SLOW_MS);

  afterAll(async () => {
    process.env = { ...saved };
    await Promise.all([owner, root, ...clients.values()].map((client) => client?.$disconnect()));
    await db?.drop();
    if (uploads) await rm(uploads, { recursive: true, force: true });
  }, SLOW_MS);

  beforeEach(() => {
    told.length = 0;
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('the policies', () => {
    /** A notice for Luis of a new case of `spaceId`, written by the owner. */
    const add = async (spaceId: number) => {
      const companyId = (await owner.company.findFirstOrThrow({ where: { spaceId } })).id;
      const { id: ticketId } = await owner.ticket.create({ data: { ...newCase({ company: companyId }, 900 + (await owner.ticket.count())), spaceId } });
      return owner.notice.create({ data: { spaceId, userId: luis.id, ticketId } });
    };

    beforeAll(async () => {
      await owner.company.create({ data: { spaceId: 3, name: 'Panadería Sur', sortKey: 'panaderia sur' } });
    });

    it('show a space its own, every one to a read of all of them, and none without a context', async () => {
      await add(2);
      await add(3);

      expect(new Set((await api({ spaceId: 2 }).notice.findMany()).map(({ spaceId }) => spaceId))).toEqual(new Set([2]));
      expect(await api({ spaceId: 3 }).notice.count()).toBe(await owner.notice.count({ where: { spaceId: 3 } }));
      expect(await api({ allSpaces: true }).notice.count()).toBe(await owner.notice.count());
      for (const context of [{}, { console: true }, { userId: luis.id }] as const) expect(await api(context).notice.count()).toBe(0);
    });

    it('let a space add, mark and delete its own, and none of another', async () => {
      const theirs = await add(3);
      const data = { userId: luis.id, ticketId: theirs.ticketId };

      for (const context of [{ spaceId: 2 }, {}, { allSpaces: true }] as const) {
        expect(JSON.stringify(await failureOf(api(context).notice.createMany({ data: [{ ...data, spaceId: 3 }] })))).toContain('42501');
      }
      expect(await api({ spaceId: 2 }).notice.updateMany({ where: { id: theirs.id }, data: { readAt: new Date() } })).toEqual({ count: 0 });
      expect(await api({ spaceId: 2 }).notice.deleteMany({ where: { id: theirs.id } })).toEqual({ count: 0 });
      expect(await owner.notice.findUniqueOrThrow({ where: { id: theirs.id } })).toEqual(theirs);

      expect(await api({ spaceId: 3 }).notice.updateMany({ where: { id: theirs.id }, data: { readAt: new Date() } })).toEqual({ count: 1 });
      expect(await api({ spaceId: 3 }).notice.deleteMany({ where: { id: theirs.id } })).toEqual({ count: 1 });
    });
  });

  describe('a write of a case, through the role of the API', () => {
    it('leaves a notice for the user of each responsible somebody else gives the case, which their bell shows', async () => {
      const { id, code } = await registered([responsible.ana, responsible.luis]);

      expect((await noticesOf(id)).map(({ spaceId, userId, actorId, readAt }) => ({ spaceId, userId, actorId, readAt }))).toEqual([
        { spaceId: 2, userId: luis.id, actorId: ana.id, readAt: null },
      ]);
      expect(told).toEqual([{ spaceId: 2, userId: luis.id }]);
      const bell = await as(luis, () => notices.list(luis));
      expect(bell.items[0]).toMatchObject({ actor: 'Ana', readAt: null, ticket: { id, code, company: 'Ferretería Norte', assignees: [{ id: responsible.ana, name: 'Ana' }, { id: responsible.luis, name: 'Luis' }] } });
      expect(bell.unread).toBeGreaterThan(0);
      // Nothing for who did it.
      expect((await as(ana, () => notices.list(ana))).items.map(({ ticket }) => ticket.id)).not.toContain(id);
    });

    it('takes from the user of a responsible taken off the case the notice they had not read, and keeps a read one', async () => {
      const unread = await registered([responsible.luis]);
      const read = await registered([responsible.luis]);
      const [notice] = await noticesOf(read.id);
      await as(luis, () => notices.markOne(luis, notice.id));
      told.length = 0;

      for (const { id } of [unread, read]) await as(ana, () => tickets.update(id, { assigneeIds: [responsible.ana] }, ana));

      expect(await noticesOf(unread.id)).toEqual([]);
      expect(await noticesOf(read.id)).toEqual([{ ...notice, readAt: expect.any(Date) as Date }]);
      // Their bell has one less, which their stream hears of; of the read one, it shows what it did.
      expect(told).toEqual([{ spaceId: 2, userId: luis.id }]);
      // Given back, it is news again.
      await as(ana, () => tickets.update(unread.id, { assigneeIds: [responsible.luis] }, ana));
      expect((await noticesOf(unread.id)).map(({ userId, readAt }) => [userId, readAt])).toEqual([[luis.id, null]]);
    });

    it('leaves none for the user of a responsible who is no longer in the space', async () => {
      await owner.membership.update({ where: { userId_spaceId: { userId: luis.id, spaceId: 2 } }, data: { removedAt: new Date() } });
      try {
        const { id } = await registered([responsible.luis]);
        expect(await noticesOf(id)).toEqual([]);
        expect(told).toEqual([]);
      } finally {
        await owner.membership.update({ where: { userId_spaceId: { userId: luis.id, spaceId: 2 } }, data: { removedAt: null } });
      }
    });
  });

  // An unread notice goes when its person is taken off the case (README, "Asignados a ti"), and a responsible that stops
  // being them takes them off every case it has at once: in the transaction of that edit, through the role of the API.
  describe('an edit of a responsible that stops being its user', () => {
    /** Another member of space 2, who is no responsible. */
    let marta: number;
    /** The cases of each test. */
    const made: number[] = [];

    beforeAll(async () => {
      const role = await owner.spaceRole.findFirstOrThrow({ where: { spaceId: 2, nameKey: 'mesa' } });
      marta = (await owner.user.create({ data: { username: 'marta', name: 'Marta' } })).id;
      await owner.membership.create({ data: { spaceId: 2, userId: marta, roleId: role.id } });
    });

    // The other tests give cases to Luis through his responsible, and count what his bell shows: these leave it as it was.
    afterEach(async () => {
      await owner.assignee.update({ where: { id: responsible.luis }, data: { name: 'Luis', nameKey: 'luis', active: true, userId: luis.id } });
      await owner.ticket.deleteMany({ where: { id: { in: made.splice(0) } } });
    });

    /**
     * Cases of the responsible of Luis, and the notices they leave: one he has not read, where Luis gave Ana the case
     * too, and she has not read hers; one he read; one archived, which he has not read either. And one of a case
     * of Ana only, which came to him without his responsible.
     */
    const bells = async () => {
      const mine = async (assigneeIds: number[]): Promise<number> => {
        const { id } = await registered(assigneeIds);
        made.push(id);
        return id;
      };
      const shared = await mine([responsible.luis]);
      await as(luis, () => tickets.update(shared, { assigneeIds: [responsible.luis, responsible.ana] }, luis));
      const read = await mine([responsible.luis]);
      const [readNotice] = await noticesOf(read);
      await as(luis, () => notices.markOne(luis, readNotice.id));
      const archived = await mine([responsible.luis]);
      await owner.ticket.update({ where: { id: archived }, data: { archivedAt: new Date() } });
      const other = await mine([responsible.ana]);
      await owner.notice.create({ data: { spaceId: 2, userId: luis.id, ticketId: other, actorId: ana.id } });
      const cases = { shared, read, archived, other };
      const before = { shared: await noticesOf(shared), read: await noticesOf(read), archived: await noticesOf(archived), other: await noticesOf(other) };
      expect(before.shared.map(({ userId, readAt }) => [userId, readAt])).toEqual([
        [luis.id, null],
        [ana.id, null],
      ]);
      expect([before.read, before.archived, before.other].map((rows) => rows.map(({ userId, readAt }) => [userId, readAt === null]))).toEqual([
        [[luis.id, false]],
        [[luis.id, true]],
        [[luis.id, true]],
      ]);
      told.length = 0;
      return { cases, before };
    };

    it.each([
      ['to another member', (): number | null => marta],
      ['away', (): number | null => null],
    ])('takes from that user the notices of its cases they had not read when the link goes %s, and tells them once it is committed', async (_how, userOf) => {
      const { cases, before } = await bells();
      const heard: boolean[] = [];
      const listening = events.notices$.subscribe(() => heard.push(spaceContext.getStore()?.tx !== undefined));

      try {
        expect(await as(ana, () => assignees.update(responsible.luis, { userId: userOf() }))).toMatchObject({ id: responsible.luis, userId: userOf() });
      } finally {
        listening.unsubscribe();
      }

      // His of the shared case and of the archived one go. The one of Ana, the one he read and the one of a case of another responsible stay.
      expect(await noticesOf(cases.shared)).toEqual(before.shared.filter(({ userId }) => userId !== luis.id));
      expect(await noticesOf(cases.archived)).toEqual([]);
      expect(await noticesOf(cases.read)).toEqual(before.read);
      expect(await noticesOf(cases.other)).toEqual(before.other);
      expect(told).toEqual([{ spaceId: 2, userId: luis.id }]);
      expect(heard).toEqual([false]);
      const bell = await as(luis, () => notices.list(luis));
      expect(bell.items.map(({ ticket }) => ticket.id)).toEqual(expect.arrayContaining([cases.read, cases.other]));
      expect(bell.items.map(({ ticket }) => ticket.id)).not.toContain(cases.shared);
    });

    it('takes nothing, and tells nobody, when the edit fails: its transaction puts the notices back', async () => {
      const { cases, before } = await bells();

      await expect(as(ana, () => brokenAssignees.update(responsible.luis, { userId: null }))).rejects.toThrow('sin auditoría');

      for (const key of ['shared', 'read', 'archived', 'other'] as const) expect([key, await noticesOf(cases[key])]).toEqual([key, before[key]]);
      expect(await owner.assignee.findUniqueOrThrow({ where: { id: responsible.luis } })).toMatchObject({ userId: luis.id });
      expect(told).toEqual([]);
    });

    it('takes nothing with a rename, a change of state or the same user again', async () => {
      const { cases, before } = await bells();

      await as(ana, () => assignees.update(responsible.luis, { name: 'Luis M.', active: false, userId: luis.id }));

      for (const key of ['shared', 'read', 'archived', 'other'] as const) expect([key, await noticesOf(cases[key])]).toEqual([key, before[key]]);
      expect(told).toEqual([]);
    });

    // A responsible with cases is deactivated, not deleted: nobody is taken off them.
    it('cannot be deleted while it has cases, which keep their notices', async () => {
      const { cases, before } = await bells();

      await expect(as(ana, () => assignees.remove(responsible.luis))).rejects.toMatchObject({ status: 409 });

      expect(await noticesOf(cases.shared)).toEqual(before.shared);
      expect(told).toEqual([]);
    });
  });

  describe('what a person reads', () => {
    it('marks read their own, up to the one they saw or one by one, and none of anybody else', async () => {
      const [first, second, third] = [await registered([responsible.luis]), await registered([responsible.luis]), await registered([responsible.luis])];
      const [one, two, three] = await Promise.all([first, second, third].map(async ({ id }) => (await noticesOf(id))[0].id));

      // Ana may see the cases too: the notices of Luis are not hers to mark.
      await expect(as(ana, () => notices.markOne(ana, three))).rejects.toThrow('El aviso no existe');
      await as(ana, () => notices.markUpTo(ana, three));
      expect((await owner.notice.findMany({ where: { id: { in: [one, two, three] } } })).every(({ readAt }) => readAt === null)).toBe(true);

      const upTo = await as(luis, () => notices.markUpTo(luis, two));
      expect(upTo.items.filter(({ id }) => [one, two, three].includes(id)).map(({ id, readAt }) => [id, readAt === null])).toEqual([
        [three, true],
        [two, false],
        [one, false],
      ]);
      const after = await as(luis, () => notices.markOne(luis, three));
      expect(after.items.find(({ id }) => id === three)?.readAt).not.toBeNull();
      expect(after.unread).toBe(await owner.notice.count({ where: { userId: luis.id, spaceId: 2, readAt: null } }));
    });

    // Their other tabs and devices would go on counting them as new: their streams hear of a mark once it is committed.
    it('tells the streams of who read some, and nobody when the mark reads none', async () => {
      const [first, second] = [await registered([responsible.luis]), await registered([responsible.luis])];
      const [one, two] = await Promise.all([first, second].map(async ({ id }) => (await noticesOf(id))[0].id));
      told.length = 0;
      const heard: boolean[] = [];
      const listening = events.notices$.subscribe(() => heard.push(spaceContext.getStore()?.tx !== undefined));

      try {
        await as(luis, () => notices.markUpTo(luis, one));
        // Read already, or not theirs: no bell changed.
        await as(luis, () => notices.markUpTo(luis, one));
        await as(luis, () => notices.markOne(luis, one));
        await as(ana, () => notices.markUpTo(ana, two));
        expect(told).toEqual([{ spaceId: 2, userId: luis.id }]);

        await as(luis, () => notices.markOne(luis, two));
      } finally {
        listening.unsubscribe();
      }

      expect(told).toEqual([
        { spaceId: 2, userId: luis.id },
        { spaceId: 2, userId: luis.id },
      ]);
      // Once the mark is committed, outside its transaction.
      expect(heard).toEqual([false, false]);
    });

    // As the case leaves the list of cases (README): the archive of a case leaves its notices where they are.
    it('leaves out the notices of an archived case, read or not, from the bell and its number, until it is brought back', async () => {
      const [kept, unread, read] = [await registered([responsible.luis]), await registered([responsible.luis]), await registered([responsible.luis])];
      const [[readNotice], [unreadNotice]] = [await noticesOf(read.id), await noticesOf(unread.id)];
      await as(luis, () => notices.markOne(luis, readNotice.id));
      const bell = async () => {
        const { items, unread: count } = await as(luis, () => notices.list(luis));
        return { ids: items.map(({ id }) => id), unread: count };
      };
      const before = await bell();
      expect(before.ids).toEqual(expect.arrayContaining([readNotice.id, unreadNotice.id]));

      await owner.ticket.updateMany({ where: { id: { in: [unread.id, read.id] } }, data: { archivedAt: new Date() } });
      try {
        const archived = await bell();
        expect(archived.ids).toEqual(before.ids.filter((id) => id !== readNotice.id && id !== unreadNotice.id));
        expect(archived.ids).toContain((await noticesOf(kept.id))[0].id);
        expect(archived.unread).toBe(before.unread - 1);
      } finally {
        await owner.ticket.updateMany({ where: { id: { in: [unread.id, read.id] } }, data: { archivedAt: null } });
      }

      expect(await bell()).toEqual(before);
      expect(await noticesOf(unread.id)).toEqual([unreadNotice]);
    });

    it('names who assigned the case while that account is there, and nobody once it is gone', async () => {
      const { id } = await registered([responsible.luis]);
      const gone = await owner.user.create({ data: { username: 'temporal', name: 'Temporal' } });
      await owner.membership.create({ data: { spaceId: 2, userId: gone.id, roleId: (await owner.spaceRole.findFirstOrThrow({ where: { spaceId: 2 } })).id } });
      const { id: noticeId } = await owner.notice.create({ data: { spaceId: 2, userId: luis.id, ticketId: id, actorId: gone.id } });
      expect((await as(luis, () => notices.list(luis))).items.find((item) => item.id === noticeId)?.actor).toBe('Temporal');

      await owner.user.delete({ where: { id: gone.id } });

      expect((await as(luis, () => notices.list(luis))).items.find((item) => item.id === noticeId)?.actor).toBeNull();
    });
  });

  describe('a notice goes', () => {
    it('with its case, and the bell of whom it was for hears of it', async () => {
      const { id } = await registered([responsible.luis]);
      expect(await noticesOf(id)).toHaveLength(1);
      told.length = 0;

      await as(ana, () => tickets.remove(id));

      expect(await noticesOf(id)).toEqual([]);
      expect(told).toEqual([{ spaceId: 2, userId: luis.id }]);
    });

    it('with the user it is for', async () => {
      const { id } = await registered([responsible.luis]);
      const passing = await owner.user.create({ data: { username: 'de-paso', name: 'De Paso' } });
      await owner.notice.create({ data: { spaceId: 2, userId: passing.id, ticketId: id, actorId: ana.id } });

      await owner.user.delete({ where: { id: passing.id } });

      expect((await noticesOf(id)).map(({ userId }) => userId)).toEqual([luis.id]);
    });

    // With a responsible linked to somebody of the space, which the purge takes before the memberships.
    it('with its space, once it is deleted', async () => {
      const role = await owner.spaceRole.create({ data: { spaceId: 3, name: 'Mesa', nameKey: 'mesa', permissions: [Permission.CASOS_VER] } });
      const { id: userId } = await owner.user.create({ data: { username: 'beto', name: 'Beto' } });
      await owner.membership.create({ data: { spaceId: 3, userId, roleId: role.id } });
      await owner.assignee.create({ data: { spaceId: 3, name: 'Beto', nameKey: 'beto', userId } });
      const companyId = (await owner.company.findFirstOrThrow({ where: { spaceId: 3 } })).id;
      const { id: ticketId } = await owner.ticket.create({ data: { ...newCase({ company: companyId }, 1), spaceId: 3 } });
      await owner.notice.create({ data: { spaceId: 3, userId, ticketId, actorId: ana.id } });
      const others = await owner.notice.count({ where: { spaceId: { not: 3 } } });
      await owner.space.update({ where: { id: 3 }, data: { deletedAt: new Date() } });

      const purge = new SpacePurge(prisma, new EventsService(), new AuditService(prisma));
      purge.start(3);
      await purge.settled();

      expect(await owner.space.findUnique({ where: { id: 3 } })).toBeNull();
      expect(await owner.notice.count({ where: { spaceId: 3 } })).toBe(0);
      expect(await owner.notice.count()).toBe(others);
    });
  });
});
