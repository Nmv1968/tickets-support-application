import { PrismaClient } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/auth';
import { ticketCode } from '../common/labels';
import { ADMIN_USER, inSpace as inSpaceAs } from '../common/testing';
import { EventsService } from '../events/events.service';
import type { SettingsService } from '../settings/settings.service';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import type { TicketDetailDto } from '../tickets/ticket-mappers';
import { TicketsService } from '../tickets/tickets.service';
import { importSheet } from '../transfer/sheet-import';
import type { ImportResult } from '../transfer/sheet-import';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The numbers of the cases as the API gives them (docs/multi-tenant.md 3.9), on a real PostgreSQL:
// the cases a person registers (TicketsService.create, what the web and the MCP server call) and the
// ones an import stores (importSheet), at the same time, in a space that numbers by id and in one
// that numbers by its counter; and the case a code finds, in the search box and by the route of a
// case by its code. In space 2, also that the history and the observations of a case, and the SLA an
// import reads, are the ones of its space, not of space 1, and so are the rows that an import and the
// deletion of a case leave in the audit. allocateTicketNumbers by itself is tested
// in spaces.db-spec.ts. Connected as the owner of the tables, as the other db-specs. Run with
// `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

/** A request of the space `spaceId`, of someone the audit can name: an import and a deletion leave a row there. */
const inSpace = <T>(spaceId: number, work: () => T | Promise<T>): Promise<T> =>
  inSpaceAs(spaceId, work, { actor: { id: 1, username: 'usuario-numeracion', asSuperadmin: false } });

/** How long the registrations made while an import is stopped may take: they must not wait for it. */
const NO_WAIT_MS = 20_000;

/**
 * A sheet of `count` cases of the company `company`, each with a description of its own. Without
 * digits in them: the search box would find a description with the digits of a code it is given.
 */
function sheet(company: string, label: string, count: number): { buffer: Buffer; originalname: string } {
  const letters = (index: number): string => (index < 26 ? '' : letters(Math.floor(index / 26) - 1)) + String.fromCharCode(97 + (index % 26));
  const rows = Array.from({ length: count }, (_, index) => `7/27/2023,${company},Caso importado ${label} ${letters(index)}`);
  return { buffer: Buffer.from(['Fecha,Empresa,Descripción', ...rows].join('\n'), 'utf8'), originalname: 'casos.csv' };
}

/** `work`, or a failure that names `what` when it takes longer than `ms`. */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

describeDatabase(__filename, 'the numbers of the cases (docs/multi-tenant.md 3.9)', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and looks at what was written past any policy. */
  let client: PrismaClient;
  /** The API: its role of the database, which the policies hold. */
  let api: PrismaClient;
  /** The client of the services over `api`: every query in the space of the context of the test. */
  let prisma: TenantPrisma;
  let audit: AuditService;
  let user: AuthUser;
  let tickets: TicketsService;

  /** Creates a company of the space `spaceId`. */
  const company = async (spaceId: number, name: string): Promise<number> =>
    (await client.company.create({ data: { spaceId, name, sortKey: name.toLowerCase() } })).id;

  /** A case registered as the web and the MCP server register one, in the current space. */
  const register = (companyId: number, description: string): Promise<TicketDetailDto> => tickets.create({ companyId, description }, user);

  /** Imports `sheet` as a person does, in the current space. */
  const importing = (file: { buffer: Buffer; originalname: string }): Promise<ImportResult> =>
    importSheet(prisma, audit, file, { dryRun: false, dateOrder: 'mdy', createMissing: false }, user);

  /** The cases of the company `companyId`: id and number, by number. */
  const casesOf = (companyId: number): Promise<{ id: number; number: number }[]> =>
    client.ticket.findMany({ where: { companyId }, select: { id: true, number: true }, orderBy: { number: 'asc' } });

  /**
   * Holds the row of the company `companyId` (`FOR UPDATE`) in a transaction of its own until
   * `release`. A case of that company cannot be inserted meanwhile: its foreign key takes `FOR KEY
   * SHARE` on the row. An import of its cases stops so right before inserting them, with its numbers
   * already reserved, for as long as a test needs.
   */
  async function holdCompany(companyId: number): Promise<{ release: () => Promise<void> }> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holding = client.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Company" WHERE "id" = ${companyId}::int FOR UPDATE`;
        locked();
        await released;
      },
      { maxWait: 10_000, timeout: 120_000 },
    );
    await Promise.race([isLocked, holding]);
    return {
      release: async () => {
        release();
        await holding;
      },
    };
  }

  /** Waits until a statement of the test database waits for a lock: the import, at the insert of its cases. */
  async function untilSomeoneWaits(): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const [{ waiting }] = await client.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (waiting > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('The import never stopped at the insert of its cases');
  }

  /**
   * Imports `count` cases of the company `importedName` (id `importedId`) and, while the import
   * holds its transaction open with its numbers reserved, registers `registrations` cases of the
   * company `registeredId` at the same time, as the web and the MCP server would. Fails if the
   * registrations wait for the import. Returns what each of them answered.
   */
  async function registerDuringImport(
    importedName: string,
    importedId: number,
    count: number,
    registeredId: number,
    registrations: number,
  ): Promise<{ imported: ImportResult; registered: TicketDetailDto[] }> {
    const hold = await holdCompany(importedId);
    // Not awaited yet: it stops at the held row. A failure before that ends the race below.
    const imported = importing(sheet(importedName, importedName, count));
    let registered: TicketDetailDto[];
    try {
      await Promise.race([untilSomeoneWaits(), imported.then(() => Promise.reject(new Error('The import ended without waiting for the company')))]);
      registered = await within(
        NO_WAIT_MS,
        'Registering cases during an import',
        Promise.all(Array.from({ length: registrations }, (_, index) => register(registeredId, `Caso registrado durante la importación ${index + 1}`))),
      );
    } finally {
      await hold.release();
      // On a failure above, the import still ends before the test does.
      await imported.catch(() => undefined);
    }
    return { imported: await imported, registered };
  }

  beforeAll(async () => {
    db = await createTestDatabase('numbering');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    // Enough connections for an import, the row it waits for and the registrations made meanwhile.
    const pooled = (href: string): string => {
      const url = new URL(href);
      url.searchParams.set('connection_limit', '30');
      url.searchParams.set('pool_timeout', '60');
      return url.href;
    };
    client = new PrismaClient({ datasourceUrl: pooled(db.url) });
    api = new PrismaClient({ datasourceUrl: pooled(await db.apiUrl()) });
    prisma = createTenantPrisma(api, createScopedPrisma(api));
    audit = new AuditService(prisma);

    const stored = await client.user.create({ data: { username: 'usuario-numeracion', name: 'Usuario Numeración' } });
    user = { ...ADMIN_USER, id: stored.id, username: stored.username, name: stored.name };
    // Only what TicketsService reads of the settings: no reminders.
    const settings: Pick<SettingsService, 'staleHours' | 'reminderRules'> = {
      staleHours: () => Promise.resolve(0),
      reminderRules: () => Promise.resolve({ staleBefore: null, promiseSoonDays: 0 }),
    };
    tickets = new TicketsService(prisma, settings as SettingsService, audit, new EventsService());
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([client, api].map((each) => each?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  // Space 1 of an installation with one space, migrated or new: `number = id`, so an MCP server of
  // v1, which reads the id from the digits of a code, still finds the right case.
  describe('a space that numbers by id (space 1)', () => {
    let imported: number;
    let registered: number;

    beforeAll(async () => {
      imported = await company(1, 'Empresa Importada Uno');
      registered = await company(1, 'Empresa Registrada Uno');
    });

    it('keeps number = id for the cases registered from the web and the MCP server while an import stores its own', () => inSpace(1, async () => {
      const result = await registerDuringImport('Empresa Importada Uno', imported, 40, registered, 8);

      expect(result.imported.toCreate).toBe(40);
      const importedCases = await casesOf(imported);
      const registeredCases = await casesOf(registered);
      expect(importedCases).toHaveLength(40);
      expect(registeredCases).toHaveLength(8);
      for (const ticket of [...importedCases, ...registeredCases]) expect(ticket.number).toBe(ticket.id);
      // The answers say so too: the code is made of the id.
      for (const answer of result.registered) expect(answer).toMatchObject({ number: answer.id, code: ticketCode(answer.id) });
      // The import had reserved its numbers when the registrations came: they got the ones after them.
      expect(Math.max(...importedCases.map((ticket) => ticket.number))).toBeLessThan(Math.min(...registeredCases.map((ticket) => ticket.number)));
    }));

    it('gives each of the cases registered at the same time a number of its own, its id', () => inSpace(1, async () => {
      const answers = await Promise.all(Array.from({ length: 20 }, (_, index) => register(registered, `Caso simultáneo ${index + 1}`)));

      expect(new Set(answers.map((answer) => answer.number)).size).toBe(20);
      for (const answer of answers) expect(answer.number).toBe(answer.id);
    }));

    it('never gives again the number of the last case after it is deleted', () => inSpace(1, async () => {
      const last = await register(registered, 'Caso que se borra');
      await tickets.remove(last.id);

      const next = await register(registered, 'Caso después del borrado');

      expect(next.number).toBe(last.number + 1);
      expect(next.number).toBe(next.id);
    }));

    it('finds a case by its code with the answer it has by its id', () => inSpace(1, async () => {
      const [first] = await casesOf(imported);

      expect(await tickets.getByCode(ticketCode(first.number))).toEqual(await tickets.get(first.id));
      await expect(tickets.getByCode('SOP-99999')).rejects.toThrow('El caso no existe');
    }));
  });

  // From the second space on (phase 2) a space numbers its cases by a counter of its own, and the
  // number of a case is no longer its id, which is global. Space 2 is made here with its counter at 0.
  describe('a space that numbers by its counter (space 2)', () => {
    let imported: number;
    let registered: number;

    beforeAll(async () => {
      await client.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
      await client.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
      imported = await company(2, 'Empresa Importada Dos');
      registered = await company(2, 'Empresa Registrada Dos');
    });

    it('gives the cases registered while an import stores its own numbers after its block, without waiting for it', () => inSpace(2, async () => {
      // The import reserves its block before its transaction, in one of its own: inside it, the row
      // of the space would stay locked until the import ends, and the registrations would wait.
      const result = await registerDuringImport('Empresa Importada Dos', imported, 30, registered, 8);

      expect(result.imported.toCreate).toBe(30);
      const importedCases = await casesOf(imported);
      const registeredCases = await casesOf(registered);
      // The block, in the order of the sheet: 1 to 30. The registrations, the 8 after it.
      expect(importedCases.map((ticket) => ticket.number)).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));
      expect(registeredCases.map((ticket) => ticket.number)).toEqual(Array.from({ length: 8 }, (_, index) => 31 + index));
      expect(result.registered.map((answer) => answer.code).sort()).toEqual(registeredCases.map((ticket) => ticketCode(ticket.number)));
      // The ids come from the sequence of every space: the number is not the id.
      for (const ticket of [...importedCases, ...registeredCases]) expect(ticket.id).not.toBe(ticket.number);
      expect(await client.space.findUniqueOrThrow({ where: { id: 2 }, select: { lastTicketNumber: true } })).toEqual({ lastTicketNumber: 38 });
      // One row for the import, in its space.
      expect(await client.auditLog.findMany({ where: { spaceId: 2 }, select: { action: true, actorUsername: true, details: true } })).toEqual([
        {
          action: 'import.completed',
          actorUsername: 'usuario-numeracion',
          details: { file: 'casos.csv', rows: 30, created: 30, rejected: 0, duplicates: 0, newNames: { companies: [], assignees: [], supportTypes: [] } },
        },
      ]);
    }));

    it('gives the cases registered at the same time numbers that follow each other, never twice', () => inSpace(2, async () => {
      const { lastTicketNumber } = await client.space.findUniqueOrThrow({ where: { id: 2 }, select: { lastTicketNumber: true } });
      const before = lastTicketNumber ?? 0;

      const answers = await Promise.all(Array.from({ length: 20 }, (_, index) => register(registered, `Caso simultáneo del espacio 2 ${index + 1}`)));

      expect(answers.map((answer) => answer.number).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, index) => before + 1 + index));
    }));

    it('never gives again the number of the last case after it is deleted', () => inSpace(2, async () => {
      const last = await register(registered, 'Caso del espacio 2 que se borra');
      await tickets.remove(last.id);
      // What is left of it: its code, the one people knew it by.
      expect(await client.auditLog.findMany({ where: { targetType: 'ticket', targetId: String(last.id) }, select: { spaceId: true, action: true, details: true } })).toEqual([
        { spaceId: 2, action: 'ticket.deleted', details: { code: last.code } },
      ]);

      const next = await register(registered, 'Caso del espacio 2 después del borrado');

      expect(next.number).toBe(last.number + 1);
    }));

    // In space 2 the case number 12 is not the case with the id 12.
    it('finds with q=SOP-00012 the case number 12, not the case whose id is 12', () => inSpace(2, async () => {
      const twelve = await client.ticket.findUniqueOrThrow({ where: { spaceId_number: { spaceId: 2, number: 12 } }, select: { id: true } });
      expect(twelve.id).not.toBe(12);

      for (const q of ['SOP-00012', 'sop-12', 'SOP12']) {
        const { items } = await tickets.list({ q, companyId: imported });
        expect(items.map((item) => [item.id, item.number, item.code])).toEqual([[twelve.id, 12, 'SOP-00012']]);
      }
    }));

    it('finds a case by its code in the current space only', () => inSpace(2, async () => {
      const inTwo = await tickets.getByCode('SOP-00012');
      expect(inTwo).toMatchObject({ number: 12, companyId: imported });
      expect(inTwo).toEqual(await tickets.get(inTwo.id));

      // In space 1 the code names the case whose id is 12.
      expect(await inSpace(1, () => tickets.getByCode('SOP-00012'))).toMatchObject({ id: 12, number: 12 });
    }));

    // Every query goes to the space of the request (docs/multi-tenant.md 3.2): from space 2, a case of
    // space 1 is answered as one that is not there, is in no list, and nothing is written on it.
    it('does not find, list nor edit a case of space 1 from space 2', () => inSpace(2, async () => {
      const ofOne = await client.ticket.findFirstOrThrow({ where: { spaceId: 1 }, select: { id: true, status: true, updatedAt: true } });

      await expect(tickets.get(ofOne.id)).rejects.toThrow('El caso no existe');
      await expect(tickets.update(ofOne.id, { status: 'RESOLVED' }, user)).rejects.toThrow('El caso no existe');
      await expect(tickets.addNote(ofOne.id, 'Observación desde otro espacio', user)).rejects.toThrow('El caso no existe');
      await expect(tickets.remove(ofOne.id)).rejects.toThrow('El caso no existe');
      expect(await client.auditLog.count({ where: { targetType: 'ticket', targetId: String(ofOne.id) } })).toBe(0);
      const { items, total } = await tickets.list({ archived: 'all', pageSize: 200 });
      expect(total).toBe(await client.ticket.count({ where: { spaceId: 2 } }));
      expect(items.map((item) => item.id)).not.toContain(ofOne.id);

      expect(await client.ticket.findUniqueOrThrow({ where: { id: ofOne.id }, select: { id: true, status: true, updatedAt: true } })).toEqual(ofOne);
      expect(await client.ticketNote.count({ where: { ticketId: ofOne.id } })).toBe(0);
    }));

    // What hangs from a case of space 2 goes in its space, never in space 1, the default of the
    // column: a line of its history or an observation of space 1 could not point at it (P2003).
    it('edits a case of space 2 and adds an observation to it, both in its space', () => inSpace(2, async () => {
      const ticket = await register(registered, 'Caso del espacio 2 que se edita');

      await tickets.update(ticket.id, { status: 'RESOLVED' }, user);
      const answer = await tickets.addNote(ticket.id, 'Observación del espacio 2', user);

      expect(answer).toMatchObject({ status: 'RESOLVED', notes: [expect.objectContaining({ text: 'Observación del espacio 2' })] });
      expect(answer.history.length).toBeGreaterThan(0);
      const written = [
        ...(await client.ticketHistory.findMany({ where: { ticketId: ticket.id }, select: { spaceId: true } })),
        ...(await client.ticketNote.findMany({ where: { ticketId: ticket.id }, select: { spaceId: true } })),
      ];
      expect(written.map((row) => row.spaceId)).toEqual(written.map(() => 2));
    }));

    // Each space has its own hours for each priority. Space 1's go in last: read together with the
    // ones of space 2, they would be the ones a priority keeps.
    it('gives the cases of an import the deadline of the SLA of their space', () => inSpace(2, async () => {
      await client.slaPolicy.create({ data: { spaceId: 2, priority: 'HIGH', hours: 2 } });
      await client.slaPolicy.create({ data: { spaceId: 1, priority: 'HIGH', hours: 50 } });
      const file = {
        buffer: Buffer.from(['Fecha,Empresa,Descripción,Prioridad', '7/27/2023,Empresa Registrada Dos,Caso importado con prioridad,Alta'].join('\n'), 'utf8'),
        originalname: 'casos.csv',
      };
      const before = Date.now();

      expect((await importing(file)).toCreate).toBe(1);

      const { dueAt } = await client.ticket.findFirstOrThrow({ where: { companyId: registered, description: 'Caso importado con prioridad' }, select: { dueAt: true } });
      expect(dueAt?.getTime()).toBeGreaterThanOrEqual(before + 2 * 3_600_000);
      expect(dueAt?.getTime()).toBeLessThanOrEqual(Date.now() + 2 * 3_600_000);
    }));
  });
});
