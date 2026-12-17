import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import type { SystemRole } from '@prisma/client';
import { AdminSpacesService, NO_ROW_SECURITY_MESSAGE } from '../admin/admin-spaces.service';
import type { AdminSpaceDto } from '../admin/admin.dto';
import type { SpacePurge } from '../admin/space-purge.service';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { sessionUser } from '../common/auth';
import { searchKey } from '../common/labels';
import { ADMIN_USER, inRequest, inSpace, superadminSession, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import type { SettingsService } from '../settings/settings.service';
import { bootProblems } from '../spaces/boot-checks';
import { readDefaultSpaceId } from '../spaces/default-space';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { NUMBERING_BUSY_MESSAGE, SWITCH_WAIT_MS, TICKET_NUMBERING_LOCK } from '../spaces/ticket-numbers';
import type { TicketDetailDto } from '../tickets/ticket-mappers';
import { TicketsService } from '../tickets/tickets.service';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The spaces as a superadmin manages them (docs/multi-tenant.md, phase 2) on a real PostgreSQL, as the
// role the API connects as: making one, with the change of the others to a counter while cases are being
// registered (3.9), renaming and suspending it, which one is the default, and putting people in it and out.
// And what keeps the API from starting with several. What a deletion takes is in space-purge.db-spec.ts.
// Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

describeDatabase(__filename, 'the spaces of the console', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables, a superuser: prepares the data, and reads past any filter. */
  let owner: PrismaClient;
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let audit: AuditService;
  let spaces: AdminSpacesService;
  let tickets: TicketsService;
  /** What the open streams were told, in order. */
  const told: string[] = [];
  const superadmin = superadminSession({ id: 900, username: 'raiz' });
  const ids: Record<string, number> = {};

  /** A request of the superadmin to the console, from no space. */
  const asRoot = <T>(work: () => Promise<T>): Promise<T> =>
    inSpace(null, work, { userId: superadmin.id, superadmin: true, actor: { id: superadmin.id, username: superadmin.username, asSuperadmin: true }, ip: '198.51.100.7' });

  let made = 0;
  const create = (slug = `espacio-hecho-${++made}`): Promise<AdminSpaceDto> => asRoot(() => spaces.create({ slug, name: `Espacio ${slug}` }, superadmin));

  const roleOf = async (spaceId: number, systemKey: SystemRole): Promise<number> =>
    (await owner.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey } } })).id;

  /** Every space that the list of the console has with `isDefault`. */
  const defaults = async (): Promise<number[]> => (await asRoot(() => spaces.list())).filter(({ isDefault }) => isDefault).map(({ id }) => id);

  const counterOf = async (id: number): Promise<number | null> => (await owner.space.findUniqueOrThrow({ where: { id } })).lastTicketNumber;

  /** The rows of the audit that `work` leaves. */
  const audited = async (work: () => Promise<unknown>) => {
    const last = await owner.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
    await work();
    const rows = await owner.auditLog.findMany({ where: { id: { gt: last?.id ?? 0 } }, orderBy: { id: 'asc' } });
    return rows.map(({ action, spaceId, spaceSlug, actorUsername, asSuperadmin, targetType, targetId, details }) => ({
      action,
      spaceId,
      spaceSlug,
      by: [actorUsername, asSuperadmin],
      target: [targetType, targetId],
      details,
    }));
  };

  /** A case of space `spaceId`, as the web registers one. */
  const register = (spaceId: number, description = 'Caso de prueba'): Promise<TicketDetailDto> =>
    inSpace(spaceId, () => tickets.create({ companyId: ids[`company ${spaceId}`], description }, { ...ADMIN_USER, id: ids.ana }));

  const company = async (spaceId: number): Promise<void> => {
    ids[`company ${spaceId}`] = (await owner.company.create({ data: { spaceId, name: 'Acme', sortKey: 'acme' } })).id;
  };

  /** Leaves space 1 as in an installation with one space: it numbers by id, with the sequence past every number there is. */
  const numberById = async (): Promise<void> => {
    await owner.$executeRaw`SELECT setval(pg_get_serial_sequence('"Ticket"', 'id'), (SELECT GREATEST(max("id"), max("number"), 1) FROM "Ticket"))`;
    await owner.space.update({ where: { id: 1 }, data: { lastTicketNumber: null } });
  };

  beforeAll(async () => {
    db = await createTestDatabase('adminspaces');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    const pooled = (href: string): string => {
      const url = new URL(href);
      url.searchParams.set('connection_limit', '20');
      url.searchParams.set('pool_timeout', '60');
      return url.href;
    };
    owner = new PrismaClient({ datasourceUrl: pooled(db.url) });
    root = new PrismaClient({ datasourceUrl: pooled(await db.apiUrl()) });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    audit = new AuditService(prisma);
    const events = new EventsService();
    events.membershipChanged$.subscribe(({ userId, spaceId }) => told.push(`${userId} changed in ${spaceId}`));
    events.membershipEnded$.subscribe(({ userId, spaceId }) => told.push(`${userId} out of ${spaceId}`));
    events.spaceClosed$.subscribe((id) => told.push(`${id} closed`));
    events.sessionsEnded$.subscribe((id) => told.push(`sessions of ${id} ended`));
    // A deletion says so here, and nothing of the space goes.
    const purge = { start: (id: number) => told.push(`${id} purged`) };
    spaces = new AdminSpacesService(prisma, new SpaceProvisioner(prisma), events, audit, purge as unknown as SpacePurge);
    const settings: Pick<SettingsService, 'staleHours' | 'reminderRules'> = {
      staleHours: () => Promise.resolve(0),
      reminderRules: () => Promise.resolve({ staleBefore: null, promiseSoonDays: 0 }),
    };
    tickets = new TicketsService(prisma, settings as SettingsService, audit, events);

    await owner.user.create({ data: { id: superadmin.id, username: superadmin.username, name: 'Raíz', isSuperadmin: true } });
    const agent = await roleOf(1, 'AGENT');
    for (const username of ['ana', 'claude']) {
      const { id } = await owner.user.create({ data: { username, name: username === 'ana' ? 'Ana' : 'Asistente', isAssistant: username === 'claude' } });
      ids[username] = id;
      await owner.membership.create({ data: { userId: id, spaceId: 1, roleId: agent } });
    }
    await company(1);
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([owner, root].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  beforeEach(() => {
    told.length = 0;
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('a new space', () => {
    it('has its roles and its SLA, no module and no member, and leaves a row of the installation and one of its own', async () => {
      let space!: AdminSpaceDto;
      const rows = await audited(async () => {
        space = await asRoot(() => spaces.create({ slug: 'equipo-norte', name: '  Equipo  Norte ' }, superadmin));
      });

      expect(space).toEqual({
        id: expect.any(Number) as unknown,
        slug: 'equipo-norte',
        name: 'Equipo Norte',
        status: 'ACTIVE',
        createdAt: expect.any(Date) as unknown,
        suspendedAt: null,
        isDefault: false,
        deleting: false,
        members: 0,
        cases: 0,
      });
      const { id } = space;
      const own = { where: { spaceId: id } };
      expect((await owner.spaceRole.findMany({ ...own, orderBy: { id: 'asc' } })).map(({ systemKey, name }) => [systemKey, name])).toEqual([
        ['ADMIN', 'Administrador'],
        ['AGENT', 'Agente'],
      ]);
      expect((await owner.slaPolicy.findMany({ ...own, orderBy: { hours: 'asc' } })).map(({ priority, hours }) => [priority, hours])).toEqual([
        ['CRITICAL', 4],
        ['HIGH', 8],
        ['MEDIUM', 24],
        ['LOW', 72],
      ]);
      expect([await owner.systemModule.count(own), await owner.membership.count(own), await counterOf(id)]).toEqual([0, 0, 0]);
      const row = {
        action: 'space.created',
        by: ['raiz', true],
        target: ['space', String(id)],
        details: { slug: 'equipo-norte', name: 'Equipo Norte' },
      };
      expect(rows).toEqual([
        { ...row, spaceId: null, spaceSlug: null },
        { ...row, spaceId: id, spaceSlug: 'equipo-norte' },
      ]);
      expect((await asRoot(() => spaces.list())).map(({ slug }) => slug)).toContain('equipo-norte');
    });

    it('is refused with the slug of another one, also one that was deleted, and leaves the numbering as it was', async () => {
      const taken = await create();
      await owner.space.update({ where: { id: taken.id }, data: { deletedAt: new Date() } });
      await numberById();
      const before = await owner.space.count();

      await expect(create(taken.slug)).rejects.toMatchObject({ status: 409, message: 'Ya existe un espacio con ese identificador.' });

      expect([await owner.space.count(), await counterOf(1)]).toEqual([before, null]);
      // It is there until it is gone, for the console to say why.
      expect((await asRoot(() => spaces.list())).find(({ id }) => id === taken.id)).toMatchObject({ slug: taken.slug, deleting: true });
    });

    // Only the code would keep the data of one team from another.
    it('is refused where the policies of the database do not hold the API', async () => {
      await numberById();
      const before = await owner.space.count();
      const asOwner = createTenantPrisma(owner, createScopedPrisma(owner));
      const unheld = new AdminSpacesService(asOwner, new SpaceProvisioner(asOwner), new EventsService(), new AuditService(asOwner), {} as SpacePurge);

      await expect(asRoot(() => unheld.create({ slug: 'equipo-sur', name: 'Equipo Sur' }, superadmin))).rejects.toMatchObject({ status: 409, message: NO_ROW_SECURITY_MESSAGE });

      expect([await owner.space.count(), await counterOf(1)]).toEqual([before, null]);
    });

    it('may be made at the same moment as others: each one whole, and one of each slug', async () => {
      await numberById();
      const slugs = ['a-la-vez', 'a-la-vez', 'otro-a-la-vez', 'tercero-a-la-vez'];

      // Each one with a name of its own.
      const results = await Promise.allSettled(slugs.map((slug, i) => asRoot(() => spaces.create({ slug, name: `A la vez ${i}` }, superadmin))));

      const spacesMade = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
      expect(spacesMade.map(({ slug }) => slug).sort()).toEqual(['a-la-vez', 'otro-a-la-vez', 'tercero-a-la-vez']);
      expect(results.flatMap((result) => (result.status === 'rejected' ? [(result.reason as Error).message] : []))).toEqual(['Ya existe un espacio con ese identificador.']);
      for (const { id } of spacesMade) expect([await owner.spaceRole.count({ where: { spaceId: id } }), await counterOf(id)]).toEqual([2, 0]);
      expect(await counterOf(1)).not.toBeNull();
    });
  });

  // docs/multi-tenant.md 3.9: until there is a second space, the number of a case is its id.
  describe('the spaces that numbered by id, when another one is made', () => {
    it('go on from the last number they gave, the one of a deleted case included, and the new one starts at 1', async () => {
      await numberById();
      const kept = await register(1);
      const deleted = await register(1);
      expect([kept.number, deleted.number]).toEqual([kept.id, deleted.id]);
      await inSpace(1, () => tickets.remove(deleted.id), { actor: { id: 900, username: 'raiz', asSuperadmin: true } });

      const { id } = await create();
      await company(id);

      expect(await counterOf(1)).toBe(deleted.number);
      const numbers = [(await register(id)).number, (await register(1)).number, (await register(id)).number, (await register(1)).number];
      expect(numbers).toEqual([1, deleted.number + 1, 2, deleted.number + 2]);
    });

    // Several rounds: where the change falls among the cases is never the same.
    it('never give a number twice, nor leave a case without one, while cases are being registered', async () => {
      for (let round = 1; round <= 5; round++) {
        await numberById();
        const before = await owner.ticket.findMany({ where: { spaceId: 1 }, select: { number: true } });
        const registering = Array.from({ length: 24 }, async (_, index) => {
          await new Promise((resolve) => setTimeout(resolve, index * 4));
          return register(1, `Caso ${round}.${index}`);
        });
        await new Promise((resolve) => setTimeout(resolve, 10 * round));
        const { id } = await create();
        await company(id);
        const ofTheNewOne = await Promise.all(Array.from({ length: 12 }, () => register(id)));

        const numbers = (await Promise.all(registering)).map(({ number }) => number);
        expect(new Set(numbers).size).toBe(24);
        expect(Math.min(...numbers)).toBeGreaterThan(Math.max(0, ...before.map(({ number }) => number)));
        expect(await counterOf(1)).toBe(Math.max(...numbers));
        expect(ofTheNewOne.map(({ number }) => number).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
      }
    });

    // An import holds its numbers for as long as it takes to store its cases.
    it('are not waited for longer than a moment: the space is not made, and everything goes on by id', async () => {
      await numberById();
      const before = await owner.space.count();
      let release!: () => void;
      let held!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const isHeld = new Promise<void>((resolve) => (held = resolve));
      const importing = owner.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${TICKET_NUMBERING_LOCK}::int, 1::int)`;
          held();
          await released;
        },
        { timeout: 60_000 },
      );
      await isHeld;

      try {
        const startedAt = Date.now();
        const creating = create('mientras-importa').then(() => 'made', (error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 300));
        // Registered meanwhile: it waits behind the change, and is stored once the change gives up.
        const registered = register(1);
        expect(await creating).toMatchObject({ status: 503, message: NUMBERING_BUSY_MESSAGE });
        expect(Date.now() - startedAt).toBeLessThan(SWITCH_WAIT_MS + 2_000);
        const ticket = await registered;
        expect(ticket.number).toBe(ticket.id);
      } finally {
        release();
        await importing;
      }
      expect([await owner.space.count(), await counterOf(1)]).toEqual([before, null]);
      expect(await owner.space.findUnique({ where: { slug: 'mientras-importa' } })).toBeNull();
    });
  });

  it('closes a space for its members and opens it again, with a row for each time that changes something', async () => {
    const { id, slug, name } = await create();
    await asRoot(async () => spaces.putMember(id, ids.ana, await roleOf(id, 'AGENT'), superadmin));
    const enters = (userId: number): Promise<unknown> => inRequest(() => sessionUser(prisma, { sub: userId, ver: 0 }, slug));
    told.length = 0;

    const rows = await audited(async () => {
      // At the same moment: only one of them has something to change.
      const both = await Promise.all([1, 2].map(() => asRoot(() => spaces.update(id, { status: 'SUSPENDED' }, superadmin))));
      for (const space of both) expect(space).toMatchObject({ status: 'SUSPENDED', suspendedAt: expect.any(Date) as unknown });
      await expect(enters(ids.ana)).rejects.toMatchObject({ status: 404 });
      expect(await asRoot(() => spaces.update(id, { status: 'ACTIVE' }, superadmin))).toMatchObject({ status: 'ACTIVE', suspendedAt: null });
      expect(await enters(ids.ana)).toMatchObject({ space: { id } });
    });

    const row = { by: ['raiz', true], target: ['space', String(id)], details: { slug, name } };
    expect(rows).toEqual(
      ['space.suspended', 'space.reactivated'].flatMap((action) => [
        { action, spaceId: null, spaceSlug: null, ...row },
        { action, spaceId: id, spaceSlug: slug, ...row },
      ]),
    );
    expect(told).toEqual([`${id} closed`]);

    await owner.space.update({ where: { id }, data: { deletedAt: new Date() } });
    for (const gone of [id, 999_999]) {
      for (const change of [() => spaces.update(gone, { status: 'SUSPENDED' }, superadmin), () => spaces.setDefault(gone, superadmin), () => spaces.remove(gone, name, superadmin)]) {
        await expect(asRoot(change)).rejects.toMatchObject({ status: 404, message: 'El espacio no existe' });
      }
    }
  });

  it('lists every space with who and what is in it, as the role of the API sees them', async () => {
    const { id } = await create();
    await company(id);
    const agent = await roleOf(id, 'AGENT');
    await asRoot(() => spaces.putMember(id, ids.ana, agent, superadmin));
    const gone = await owner.user.create({ data: { username: 'elisa', name: 'Elisa' } });
    await asRoot(() => spaces.putMember(id, gone.id, agent, superadmin));
    await asRoot(() => spaces.removeMember(id, gone.id, superadmin));
    await owner.membership.update({ where: { userId_spaceId: { userId: ids.ana, spaceId: id } }, data: { active: false } });
    const [first] = [await register(id), await register(id), await register(id)];
    await owner.ticket.update({ where: { id: first.id }, data: { archivedAt: new Date() } });

    const listed = await asRoot(() => spaces.list());

    const row = listed.find((space) => space.id === id);
    expect(row).toMatchObject({ members: 1, cases: 3, deleting: false, isDefault: false });
    // As each change of it answers it.
    expect(await asRoot(() => spaces.update(id, {}, superadmin))).toEqual(row);
    expect(listed.map((space) => space.id)).toEqual((await owner.space.findMany({ orderBy: { id: 'asc' } })).map((space) => space.id));
    expect(listed.find((space) => space.id === 1)?.cases).toBe(await owner.ticket.count({ where: { spaceId: 1 } }));
  });

  // The dialogs and the selector name a space by it.
  it('gives no two spaces the same name, also when they ask for it at once, until one is deleted', async () => {
    const taken = { status: 409, message: 'Ya existe un espacio con ese nombre.' };
    const [first, second] = [await create(), await create()];
    const rename = (id: number, name: string) => asRoot(() => spaces.update(id, { name }, superadmin));

    const results = await Promise.allSettled([rename(first.id, 'Equipo Único'), rename(second.id, 'equipo  unico'), asRoot(() => spaces.create({ slug: 'equipo-unico', name: 'EQUIPO ÚNICO' }, superadmin))]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected', 'rejected']);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject(taken);

    const { id, name } = (await asRoot(() => spaces.list())).find((space) => searchKey(space.name) === 'equipo unico')!;
    const other = [first.id, second.id].find((one) => one !== id)!;
    await expect(rename(other, 'Equipo unico')).rejects.toMatchObject(taken);
    await asRoot(() => spaces.remove(id, name, superadmin));
    expect(await rename(other, 'Equipo unico')).toMatchObject({ name: 'Equipo unico' });
  });

  it('changes the name of a space, and nothing else of it, with a row for the installation and one for the space', async () => {
    const { id, slug, name } = await create();
    const rename = (to: string) => asRoot(() => spaces.update(id, { name: to }, superadmin));

    const rows = await audited(async () => {
      // Three at the same moment: each one sees what the one before left, and the repeated one changes nothing.
      const renamed = await Promise.all(['Equipo Sur', ' Equipo  Sur ', 'Equipo Sur'].map(rename));
      expect(renamed.map((space) => space.name)).toEqual(Array(3).fill('Equipo Sur'));
      await rename('Equipo del Sur');
    });

    const row = { action: 'space.renamed', by: ['raiz', true], target: ['space', String(id)] };
    expect(rows).toEqual(
      [
        [name, 'Equipo Sur'],
        ['Equipo Sur', 'Equipo del Sur'],
      ].flatMap(([before, after]) => {
        const details = { slug, before: { name: before }, after: { name: after } };
        return [
          { ...row, spaceId: null, spaceSlug: null, details },
          { ...row, spaceId: id, spaceSlug: slug, details },
        ];
      }),
    );
    expect(await owner.space.findUnique({ where: { id } })).toMatchObject({ slug, name: 'Equipo del Sur', status: 'ACTIVE', deletedAt: null });
    expect(told).toEqual([]);
  });

  describe('the default space', () => {
    afterEach(() => asRoot(() => spaces.setDefault(1, superadmin)));

    it('changes to another one, with nobody moved and a row in the new one', async () => {
      const { id, slug, name } = await create();
      const members = () => owner.membership.findMany({ orderBy: [{ spaceId: 'asc' }, { userId: 'asc' }] });
      const before = await members();
      expect(await defaults()).toEqual([1]);

      const rows = await audited(async () => {
        for (let i = 0; i < 2; i++) expect(await asRoot(() => spaces.setDefault(id, superadmin))).toMatchObject({ id, isDefault: true });
      });

      expect(await defaults()).toEqual([id]);
      expect(await readDefaultSpaceId(prisma)).toBe(id);
      expect(await members()).toEqual(before);
      const row = { action: 'space.default_changed', by: ['raiz', true], target: ['space', String(id)], details: { slug, name } };
      expect(rows).toEqual([
        { ...row, spaceId: null, spaceSlug: null },
        { ...row, spaceId: id, spaceSlug: slug },
      ]);
      expect(told).toEqual([]);
    });

    it('is never suspended nor deleted, also when it becomes the default at that very moment', async () => {
      for (let round = 0; round < 8; round++) {
        await asRoot(() => spaces.setDefault(1, superadmin));
        const { id, name } = await create();
        const closing = round % 2 ? () => spaces.remove(id, name, superadmin) : () => spaces.update(id, { status: 'SUSPENDED' }, superadmin);

        const results = await Promise.allSettled([asRoot(() => spaces.setDefault(id, superadmin)), asRoot(closing)]);

        // One of the two, whichever came first.
        expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
        const space = await owner.space.findUniqueOrThrow({ where: { id } });
        const open = space.status === 'ACTIVE' && space.deletedAt === null;
        expect(await defaults()).toEqual([open ? id : 1]);
      }
    });
  });

  it('marks a deleted space at once, with what it had, and leaves the rest for later', async () => {
    const { id, slug, name } = await create();
    await company(id);
    await asRoot(async () => spaces.putMember(id, ids.ana, await roleOf(id, 'AGENT'), superadmin));
    await register(id);
    told.length = 0;

    const rows = await audited(async () => {
      await expect(asRoot(() => spaces.remove(id, 'Otro espacio', superadmin))).rejects.toMatchObject({ status: 400 });
      // Twice at the same moment: the second one finds it deleted.
      const results = await Promise.allSettled([1, 2].map(() => asRoot(() => spaces.remove(id, name, superadmin))));
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find(({ status }) => status === 'fulfilled')).toMatchObject({ value: { id, deleting: true, members: 1, cases: 1 } });
    });

    const row = { action: 'space.deleted', by: ['raiz', true], target: ['space', String(id)], details: { slug, name, members: 1, cases: 1 } };
    expect(rows).toEqual([
      { ...row, spaceId: null, spaceSlug: null },
      { ...row, spaceId: id, spaceSlug: slug },
    ]);
    expect(told).toEqual([`${id} closed`, `${id} purged`]);
    await expect(inRequest(() => sessionUser(prisma, { sub: ids.ana, ver: 0 }, slug))).rejects.toMatchObject({ status: 404 });
    // Their session goes on, in the space they have left.
    expect(await inRequest(() => sessionUser(prisma, { sub: ids.ana, ver: 0 }))).toMatchObject({ space: { id: 1 } });
  });

  describe('the members of a space', () => {
    // A superadmin who is in no space reads them: the policies hide them from a request of another one.
    it('have the roles of that space and no other, read without a row, and none of one being deleted', async () => {
      const { id, name } = await create();
      const [admin, agent] = [await roleOf(id, 'ADMIN'), await roleOf(id, 'AGENT')];
      const own = await owner.spaceRole.create({ data: { spaceId: id, name: 'Auditor', nameKey: 'auditor', permissions: ['CASOS_VER'] } });

      const rows = await audited(async () => {
        expect(await asRoot(() => spaces.roles(id))).toEqual([
          { id: admin, name: 'Administrador', systemKey: 'ADMIN' },
          { id: agent, name: 'Agente', systemKey: 'AGENT' },
          { id: own.id, name: 'Auditor', systemKey: null },
        ]);
        await expect(asRoot(() => spaces.roles(999_999))).rejects.toMatchObject({ status: 404, message: 'El espacio no existe' });
      });
      expect(rows).toEqual([]);

      await asRoot(() => spaces.remove(id, name, superadmin));
      await expect(asRoot(() => spaces.roles(id))).rejects.toMatchObject({ status: 404 });
    });

    it('come from another one, change their role and leave, with a row each time, and their sessions go on', async () => {
      const { id, slug } = await create();
      const [admin, agent] = [await roleOf(id, 'ADMIN'), await roleOf(id, 'AGENT')];
      const put = (roleId: number) => asRoot(() => spaces.putMember(id, ids.ana, roleId, superadmin));

      const rows = await audited(async () => {
        expect(await put(agent)).toEqual({
          id: ids.ana,
          username: 'ana',
          name: 'Ana',
          active: true,
          accountActive: true,
          accountEditable: true,
          canLogin: false,
          superadmin: false,
          assistant: false,
          spaceRole: { id: agent, name: 'Agente', systemKey: 'AGENT' },
          role: 'AGENT',
        });
        await put(agent);
        // At the same moment: one of them finds it done.
        await Promise.all([put(admin), put(admin)]);
        await asRoot(() => spaces.removeMember(id, ids.ana, superadmin));
        await expect(asRoot(() => spaces.removeMember(id, ids.ana, superadmin))).rejects.toMatchObject({ code: 'P2025' });
        // Back in the same membership.
        expect(await put(agent)).toMatchObject({ role: 'AGENT', active: true });
      });

      const role = (roleId: number) => ({ id: roleId, name: roleId === admin ? 'Administrador' : 'Agente' });
      const row = { spaceId: id, spaceSlug: slug, by: ['raiz', true], target: ['user', String(ids.ana)] };
      expect(rows).toEqual([
        { action: 'memberships.added', ...row, details: { username: 'ana', role: role(agent) } },
        { action: 'memberships.role_changed', ...row, details: { username: 'ana', before: role(agent), after: role(admin) } },
        { action: 'memberships.removed', ...row, details: { username: 'ana', role: role(admin) } },
        { action: 'memberships.added', ...row, details: { username: 'ana', role: role(agent) } },
      ]);
      const changed = `${ids.ana} changed in ${id}`;
      expect(told).toEqual([changed, changed, `${ids.ana} out of ${id}`, changed]);
      expect((await owner.user.findUniqueOrThrow({ where: { id: ids.ana } })).tokenVersion).toBe(0);
      expect(await owner.membership.count({ where: { userId: ids.ana, spaceId: 1, active: true, removedAt: null } })).toBe(1);
    });

    it('are none with a role of another space, nobody who does not exist, and the assistant only as an agent and of one space', async () => {
      const { id } = await create();
      const put = (userId: number, roleId: number, spaceId = id) => asRoot(() => spaces.putMember(spaceId, userId, roleId, superadmin));

      await expect(put(ids.ana, await roleOf(1, 'AGENT'))).rejects.toMatchObject({ status: 400, message: 'El rol no existe' });
      await expect(put(999_999, await roleOf(id, 'AGENT'))).rejects.toMatchObject({ status: 404, message: 'El usuario no existe' });
      await expect(put(ids.ana, 1, 999_999)).rejects.toMatchObject({ status: 404, message: 'El espacio no existe' });
      await expect(put(ids.claude, await roleOf(id, 'ADMIN'))).rejects.toMatchObject({ status: 409, message: 'El usuario del asistente siempre tiene el rol Agente.' });
      await expect(put(ids.claude, await roleOf(id, 'AGENT'))).rejects.toMatchObject({
        status: 409,
        message: 'El usuario del asistente es de otro espacio, y solo puede estar en uno. Crea el de este en Asistentes.',
      });
      expect(await owner.membership.count({ where: { spaceId: id } })).toBe(0);
      expect(told).toEqual([]);

      // Back in its own, as anybody.
      await asRoot(() => spaces.removeMember(1, ids.claude, superadmin));
      expect(await put(ids.claude, await roleOf(1, 'AGENT'), 1)).toMatchObject({ assistant: true, role: 'AGENT', active: true });
    });

    // The list of cases says who registered each one without the list of users, which no longer has them.
    it('keep their name on the cases they registered after they leave', async () => {
      const { id } = await create();
      await company(id);
      const agent = await roleOf(id, 'AGENT');
      await asRoot(() => spaces.putMember(id, ids.ana, agent, superadmin));
      await register(id);
      await asRoot(() => spaces.removeMember(id, ids.ana, superadmin));

      const { items } = await inSpace(id, () => tickets.list({}));

      expect(items.map(({ createdById, createdByName }) => [createdById, createdByName])).toEqual([[ids.ana, 'Ana']]);
    });
  });

  // The whole way of a person of two teams, with the sessions of the API.
  it('makes a user of one space one of two, who then has to choose', async () => {
    const jwt = new JwtService({ secret: 'secreto-de-prueba-de-la-consola-'.padEnd(48, 'x') });
    const auth = new AuthService(prisma, jwt, new EventsService(), audit);
    const here = await create();
    const beto = await owner.user.create({ data: { username: 'beto', name: 'Beto' } });
    const summary = async (): Promise<string[]> =>
      (await inRequest(() => auth.spaces(testUser({ id: beto.id, username: 'beto', superadmin: false })))).map(({ slug, role }) => `${slug}: ${role}`);

    await asRoot(async () => spaces.putMember(1, beto.id, await roleOf(1, 'ADMIN'), superadmin));
    expect(await inRequest(() => sessionUser(prisma, { sub: beto.id, ver: 0 }))).toMatchObject({ space: { id: 1 }, role: 'ADMIN' });
    await asRoot(async () => spaces.putMember(here.id, beto.id, await roleOf(here.id, 'AGENT'), superadmin));

    expect(await inRequest(() => sessionUser(prisma, { sub: beto.id, ver: 0 }))).toMatchObject({ space: null });
    expect((await summary()).sort()).toEqual(['espacio-1: Administrador', `${here.slug}: Agente`].sort());
  });

  describe('the start of the API', () => {
    let uploads: string;
    const saved = process.env.UPLOAD_DIR;
    beforeEach(async () => {
      uploads = await mkdtemp(join(tmpdir(), 'soporte-arranque-'));
      process.env.UPLOAD_DIR = uploads;
    });
    afterEach(async () => {
      if (saved === undefined) delete process.env.UPLOAD_DIR;
      else process.env.UPLOAD_DIR = saved;
      await rm(uploads, { recursive: true, force: true });
    });
    const withFile = async (folder: string): Promise<void> => {
      await mkdir(join(uploads, folder), { recursive: true });
      await writeFile(join(uploads, folder, 'un-archivo'), 'x');
    };

    it('goes on with several spaces, each with its files, the deleted ones too', async () => {
      const { id } = await create();
      await owner.space.update({ where: { id }, data: { deletedAt: new Date() } });
      for (const folder of ['1', String(id), '.incoming']) await withFile(folder);
      // Empty: there is nothing of anybody in it.
      await mkdir(join(uploads, '777'));

      expect(await bootProblems(prisma)).toEqual([]);
    });

    // As after restoring a backup of v1 over an installation with several spaces.
    it('stops with the files of spaces that the database does not have', async () => {
      for (const folder of ['1', '888801', '888800']) await withFile(folder);

      const [problem, ...others] = await bootProblems(prisma);

      expect(others).toEqual([]);
      expect(problem).toContain('tiene archivos de espacios que no están en la base de datos: 888800, 888801.');
      expect(problem).toContain('al restaurar un respaldo');
    });

    it('stops with several spaces and a role that the policies do not hold, and goes on with one', async () => {
      const asOwner = createTenantPrisma(owner, createScopedPrisma(owner));
      await create();

      const problems = await bootProblems(asOwner);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/más de un espacio .* que es superusuario: la seguridad por filas \(RLS\)/);

      await owner.space.updateMany({ where: { id: { not: 1 } }, data: { deletedAt: new Date() } });
      expect(await bootProblems(asOwner)).toEqual([]);
    });
  });
});
