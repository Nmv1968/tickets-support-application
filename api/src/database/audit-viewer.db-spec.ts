import { PrismaClient } from '@prisma/client';
import { AuditReader, parseAuditQuery } from '../audit/audit-reader';
import { inSpace } from '../common/testing';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli, urlWithContext } from './testing';
import type { TestDatabase } from './testing';

// The viewer of the audit (docs/multi-tenant.md, phase 5) on a real PostgreSQL with 100,000 rows, as the role
// the API connects as, so under the row-level security: who reads which, and that a page far down the table
// costs what the first one does. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database, applying every migration and writing the rows can take a while. */
const SLOW_MS = 300_000;

const ALL = 100_000;
/** Of them, the ones of the space 1. The space 2 has 30,000; the space 3, one of each thousand; and none, 10,000. Mixed, as the days mix them. */
const OF_THE_FIRST = 59_900;
const OF_THE_THIRD = 100;

/** A node of a plan of EXPLAIN (ANALYZE, FORMAT JSON). */
interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Scan Direction'?: string;
  'Actual Rows': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

describeDatabase(__filename, 'the viewer of the audit', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables, a superuser. */
  let owner: PrismaClient;
  let apiUrl: string;
  let root: PrismaClient;
  let reader: AuditReader;
  const clientsOf = (client: PrismaClient): TenantPrisma => createTenantPrisma(client, createScopedPrisma(client));

  beforeAll(async () => {
    db = await createTestDatabase('auditviewer');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    apiUrl = await db.apiUrl();
    root = new PrismaClient({ datasourceUrl: apiUrl });
    reader = new AuditReader(clientsOf(root));
    for (const id of [2, 3]) await owner.space.create({ data: { id, slug: `espacio-${id}`, name: `Espacio ${id}`, lastTicketNumber: 0 } });
    // A minute apart.
    const actions = ['ticket.deleted', 'export.cases', 'users.created', 'auth.space_entered', 'config.sla.updated'];
    await owner.$executeRaw`
      INSERT INTO "AuditLog" ("createdAt", "spaceId", "spaceSlug", "actorUserId", "actorUsername", "action", "details")
      SELECT TIMESTAMP '2026-01-01' + g * INTERVAL '1 minute',
        CASE WHEN g % 1000 = 0 THEN 3 WHEN g % 10 < 6 THEN 1 WHEN g % 10 < 9 THEN 2 END,
        CASE WHEN g % 1000 = 0 THEN 'espacio-3' WHEN g % 10 < 6 THEN 'principal' WHEN g % 10 < 9 THEN 'espacio-2' END,
        CASE WHEN g % 10 < 9 THEN 10 + g % 7 END,
        CASE WHEN g % 10 < 9 THEN 'usuario' || (10 + g % 7) WHEN g % 20 = 9 THEN 'system' ELSE 'anonymous' END,
        (${actions}::text[])[1 + g % 5],
        jsonb_build_object('n', g)
      FROM generate_series(1, ${ALL}::int) g`;
    await owner.$executeRaw`ANALYZE "AuditLog"`;
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([owner, root].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  const inFirst = <T>(work: () => Promise<T>): Promise<T> => inSpace(1, work);
  const page = (query: Record<string, string> = {}) => inFirst(() => reader.page(parseAuditQuery(query)));
  const consolePage = (query: Record<string, string> = {}) => inSpace(null, () => reader.consolePage(parseAuditQuery(query)), { superadmin: true });
  const n = (row: { details: Record<string, unknown> | null }): number => row.details?.n as number;

  it(
    'walks every row of the space once, the newest first, while others come in',
    async () => {
      const seen: number[] = [];
      let before: string | null = null;
      for (let pages = 0; ; pages++) {
        const { items, next }: Awaited<ReturnType<typeof page>> = await page({ limit: '200', ...(before ? { before } : {}) });
        seen.push(...items.map(n));
        // A row that comes in between two pages moves none of the rest.
        if (pages < 5) await owner.auditLog.create({ data: { spaceId: 1, spaceSlug: 'principal', actorUsername: 'system', action: 'ticket.deleted', details: { n: -1 } } });
        if (!next) break;
        before = next;
      }

      expect(seen).toHaveLength(OF_THE_FIRST);
      expect(new Set(seen).size).toBe(OF_THE_FIRST);
      expect(seen.every((value, i) => i === 0 || value < seen[i - 1])).toBe(true);
      expect(seen.every((value) => value % 10 < 6 && value % 1000 > 0)).toBe(true);
    },
    SLOW_MS,
  );

  /** The statements a reading sends to AuditLog, as Prisma writes them. */
  const statementsOf = async (read: (reading: AuditReader) => Promise<unknown>): Promise<{ query: string; params: unknown[] }[]> => {
    const statements: { query: string; params: string }[] = [];
    const logging = new PrismaClient({ datasourceUrl: apiUrl, log: [{ emit: 'event', level: 'query' }] });
    logging.$on('query', (event) => statements.push(event));
    await read(new AuditReader(clientsOf(logging)));
    await logging.$disconnect();
    return statements.filter(({ query }) => /^SELECT .* FROM "public"\."AuditLog"/s.test(query)).map(({ query, params }) => ({ query, params: JSON.parse(params) as unknown[] }));
  };

  /** How the role of the API reads the table for a page of the space `spaceId`, or of everything: the one before the row `before`. */
  const planOf = async (spaceId: number | null, before?: bigint): Promise<PlanNode> => {
    const query = parseAuditQuery(before === undefined ? {} : { before: String(before) });
    const [statement] = await statementsOf((reading) =>
      inSpace(spaceId, () => (spaceId === null ? reading.consolePage(query) : reading.page(query)), { superadmin: true }),
    );
    const client = new PrismaClient({ datasourceUrl: urlWithContext(apiUrl, spaceId === null ? { allSpaces: true } : { spaceId }) });
    // The id goes as a BIGINT, as Prisma sends it: its log has it as a number.
    const params = statement.params.map((value) => (String(value) === String(before) ? before : value));
    // eslint-disable-next-line no-restricted-properties -- the EXPLAIN of a statement of Prisma, which is no template
    const [explained] = await client.$queryRawUnsafe<{ 'QUERY PLAN': { Plan: PlanNode }[] }[]>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.query}`, ...params);
    await client.$disconnect();
    const reads = nodesOf(explained['QUERY PLAN'][0].Plan).filter((node) => node['Relation Name'] === 'AuditLog');
    expect(reads).toHaveLength(1);
    return reads[0];
  };
  /** The row a good many pages down the list of the space, or of everything. */
  const farDown = async (spaceId?: number): Promise<bigint> =>
    (await owner.auditLog.findMany({ where: { spaceId }, orderBy: { id: 'asc' }, skip: 30_000, take: 1 }))[0].id;
  /** The rows the database went over to find the ones of the page: one more than it shows, to know whether there is another. */
  const wentOver = (read: PlanNode): number => read['Actual Rows'] + (read['Rows Removed by Filter'] ?? 0);

  // With so few, PostgreSQL either walks them from the newest or reads them all and sorts them: which one depends on the
  // rows ANALYZE happened to look at. What matters is that it goes over none of the 99,900 of the others.
  it('reads for a page of a space with few rows only rows of that space, by the index that starts with it', async () => {
    const read = await planOf(3);

    const indexes = nodesOf(read).filter((node) => node['Index Name']);
    expect(indexes.map((node) => node['Index Name'])).toEqual(['AuditLog_spaceId_id_idx']);
    expect(indexes[0]['Index Cond']).toMatch(/"spaceId" = /);
    expect(wentOver(read)).toBeGreaterThanOrEqual(51);
    expect(wentOver(read)).toBeLessThanOrEqual(OF_THE_THIRD);
  });

  // Not the thousands of rows that are newer, as an OFFSET would. By one index or the other: it has more than half of them.
  it('goes straight to a page far down the list', async () => {
    const read = await planOf(1, await farDown(1));

    expect(read).toMatchObject({ 'Node Type': 'Index Scan', 'Scan Direction': 'Backward', 'Actual Rows': 51 });
    expect(read['Index Cond']).toMatch(/id < /);
    expect(wentOver(read)).toBeLessThan(200);
  });

  it('does the same in the console, over every space', async () => {
    const read = await planOf(null, await farDown());

    expect(read).toMatchObject({ 'Node Type': 'Index Scan', 'Index Name': 'AuditLog_pkey', 'Scan Direction': 'Backward', 'Actual Rows': 51 });
    expect(wentOver(read)).toBe(51);
  });

  it('answers the filters of the viewer, each with the others', async () => {
    // Minutes 1000 to 1099 of the year: the second end is not in it.
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
    const between = { from: at(1000), to: at(1100), limit: '200' };

    expect((await page(between)).items.map(n)).toEqual(
      Array.from({ length: 100 }, (_, i) => 1099 - i).filter((value) => value % 10 < 6 && value !== 1000),
    );
    expect((await page({ ...between, action: 'ticket.deleted,users.created' })).items.every(({ action }) => ['ticket.deleted', 'users.created'].includes(action))).toBe(true);
    // As far as the dates it takes go, which the database takes too.
    expect((await page({ from: '0001-01-01T00:00:00Z', to: '9999-12-31T23:59:59.999Z' })).items).toHaveLength(50);
    const ofOne = (await page({ ...between, actor: '12' })).items;
    expect(ofOne.length).toBeGreaterThan(0);
    expect(ofOne.every(({ actor }) => actor.id === 12 && actor.username === 'usuario12')).toBe(true);
    expect((await page({ ...between, action: 'no.existe' })).items).toEqual([]);
    expect((await page({ ...between, actor: 'anonymous' })).items).toEqual([]);
  });

  it('gives a space its rows and no other, whatever it asks for, and the console all of them', async () => {
    // `space` is of the console alone: here it says nothing.
    for (const space of ['2', 'none']) expect((await page({ space, limit: '200' })).items.every((row) => n(row) < 0 || n(row) % 10 < 6)).toBe(true);

    const between = { from: '2026-01-02T00:00:00Z', to: '2026-01-02T01:00:00Z', limit: '200' };
    const all = await consolePage(between);
    expect(all.items).toHaveLength(60);
    expect(new Set(all.items.map(({ space }) => space?.slug ?? null))).toEqual(new Set([(await owner.space.findUniqueOrThrow({ where: { id: 1 } })).slug, 'espacio-2', null]));
    expect((await consolePage({ ...between, space: '2' })).items.every(({ space }) => space?.name === 'Espacio 2')).toBe(true);
    const ofNone = (await consolePage({ ...between, space: 'none' })).items;
    expect(ofNone).toHaveLength(6);
    expect(ofNone.every(({ space, actor }) => space === null && actor.id === null)).toBe(true);
    const [{ bytes }] = await owner.$queryRaw<{ bytes: bigint }[]>`SELECT pg_total_relation_size('"AuditLog"') AS bytes`;
    expect(all.tableBytes).toBe(Number(bytes));
  });

  it('lists who has rows in the space, and in the installation', async () => {
    const users = Array.from({ length: 7 }, (_, i) => ({ id: 10 + i, username: `usuario${10 + i}` }));

    expect(await inFirst(() => reader.actors())).toEqual([{ id: null, username: 'system' }, ...users]);
    expect(await inSpace(null, () => reader.consoleActors(), { superadmin: true })).toEqual([{ id: null, username: 'anonymous' }, { id: null, username: 'system' }, ...users]);
  });
});
