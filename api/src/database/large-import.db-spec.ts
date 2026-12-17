import { PrismaClient } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { requestSpace } from '../common/auth';
import { askerOf, inSpace, openQueue, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import { SettingsService } from '../settings/settings.service';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TicketListDto } from '../tickets/ticket-mappers';
import { TicketsService } from '../tickets/tickets.service';
import { uploaded } from '../transfer/testing';
import { TransferService } from '../transfer/transfer.service';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The list of cases and the bell on a real PostgreSQL right after the first large import, before
// autovacuum looks at the tables, which takes it a minute or more: the planner still believes that they
// hold next to nothing. With the observations of each case counted in the query of the list, these
// cases took 13 s and 20 000 were a 503 (docs/multi-tenant.md, 1F). Run with `npm run test:db` (see
// database/testing.ts).

/** Creating the database, applying every migration and the import can take a while. */
const SLOW_MS = 300_000;
const CASES = 12_000;
/** What each read may take at most. It takes some 50 ms: the margin is for a slow machine, not for a slow query. */
const READ_MS = 3_000;

describeDatabase(__filename, 'the cases right after a large import, without statistics', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables. */
  let owner: PrismaClient;
  /** The API: its role of the database, which the policies hold. */
  let api: PrismaClient;
  let tickets: TicketsService;

  beforeAll(async () => {
    db = await createTestDatabase('largeimport');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    owner = new PrismaClient({ datasourceUrl: db.url });
    api = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    // Or the result would depend on when autovacuum goes by.
    await owner.$executeRaw`ALTER TABLE "Ticket" SET (autovacuum_enabled = false)`;
    await owner.$executeRaw`ALTER TABLE "TicketNote" SET (autovacuum_enabled = false)`;

    const prisma = createTenantPrisma(api, createScopedPrisma(api));
    const audit = new AuditService(prisma);
    const settings = new SettingsService(prisma, audit, new EventsService());
    tickets = new TicketsService(prisma, settings, audit, new EventsService());
    const { id } = await owner.user.create({ data: { username: 'ana', name: 'Ana' }, select: { id: true } });
    // Old enough for the bell to say that they are forgotten: the last activity is the day of the case.
    const lines = ['Fecha,Empresa,Descripción,Observación'];
    for (let i = 0; i < CASES; i++) lines.push(`11/${1 + (i % 28)}/2025,Empresa ${i % 50},Caso ${i},Nota del caso ${i}`);
    const file = await uploaded({ buffer: Buffer.from(lines.join('\n')), originalname: 'casos.csv' });
    const ana = testUser({ id, username: 'ana', name: 'Ana' });
    const transfer = new TransferService(prisma, settings, audit, openQueue());
    const imported = await inSpace(1, () => transfer.import(file, { dryRun: false, dateOrder: 'mdy', createMissing: true }, askerOf(ana)), requestSpace(ana));
    expect(imported.toCreate).toBe(CASES);
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([owner, api].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  /** What `read` answers, as a request of the space. */
  async function timed<T>(read: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    const answer = await inSpace(1, read);
    expect(Date.now() - startedAt).toBeLessThan(READ_MS);
    return answer;
  }

  /** How many observations and files each of `cases` says it has, without repeats. */
  const counted = (cases: TicketListDto[]): string[] => [...new Set(cases.map(({ notesCount, attachmentsCount }) => `${notesCount} ${attachmentsCount}`))];

  it.each([
    ['by number', {}],
    ['by company, with the largest page', { sort: 'company', dir: 'asc', pageSize: 200 }],
    ['of a search', { q: 'nota del caso 77' }],
  ] as const)('answers the list in time, %s', async (_what, filters) => {
    const { items, total } = await timed(() => tickets.list(filters));

    expect(total).toBe('q' in filters ? 111 : CASES);
    expect(items).toHaveLength('pageSize' in filters ? filters.pageSize : 50);
    expect(counted(items)).toEqual(['1 0']);
  }, SLOW_MS);

  it('answers the bell in time', async () => {
    const { stale } = await timed(() => tickets.reminders());

    expect(stale).toHaveLength(100);
    expect(counted(stale)).toEqual(['1 0']);
  }, SLOW_MS);
});
