import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { compareSync, hashSync } from 'bcryptjs';
import { SpacePurge } from '../admin/space-purge.service';
import { READ_KEY } from '../alerts/alert-reader';
import { AuditService } from '../audit/audit.service';
import { inSpace } from '../common/testing';
import { EventsService } from '../events/events.service';
import { SpaceExporter } from '../spaces/export/space-exporter';
import type { ExportOptions } from '../spaces/export/space-exporter';
import { inspect } from '../spaces/import/import-inspection';
import { ImportPlanner } from '../spaces/import/import-plan';
import type { ImportPreview, UserAnswer } from '../spaces/import/import-plan';
import type { ImportSource } from '../spaces/import/import-source';
import { SourceOpener } from '../spaces/import/source-opener';
import { ImportStopped, SpaceImporter } from '../spaces/import/space-importer';
import type { ImportOptions, ImportResult } from '../spaces/import/space-importer';
import { runCommand } from '../spaces/space-commands';
import { NOT_IN_PACKAGE, TABLES } from '../spaces/package/package-format';
import type { RowOf, TableName } from '../spaces/package/package-format';
import { INITIAL_SLA, SpaceProvisioner } from '../spaces/space-provisioner';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { NEW_ROWS, SCHEMA, SPACE_TABLES, baseRows, containerPgRestore, createTestDatabase, describeDatabase, prismaCli, setSpace } from './testing';
import type { TestDatabase } from './testing';

// The package of a space and the backup of v1, on a real PostgreSQL and as the role the API connects as
// (docs/multi-tenant.md 6.2): what is imported is what was exported, column by column and file by file; what
// fails halfway leaves nothing; and no other space is touched. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while, and so can starting a container. */
const SLOW_MS = 300_000;

const FIXTURE = join(__dirname, '..', '..', '..', 'e2e', 'fixtures', 'v1');

/** What fixture.json says of its backup, as far as these tests look. */
interface Fixture {
  counts: Record<string, number>;
  tickets: { codes: string[]; nextCode: string };
  users: { id: number; username: string; name: string; role: string; active: boolean }[];
  attachments: { filename: string; code: string; sha256: string }[];
  sla: Record<string, number>;
  preferences: { username: string; key: string; value: string }[];
  logo: { version: string };
  ai: { provider: string; apiKey: string }[];
  appSecret: string;
}

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('un logo inventado')]);
const sha256 = (content: Buffer): string => createHash('sha256').update(content).digest('hex');
/** A JSON that Prisma would write another way: its numbers, its spaces and the order of its keys. */
const ODD_JSON = '{"z": 1.0, "a" : [1e2, "ñ\\u0000"]}';

type AnyRow = Record<string, unknown>;

describeDatabase(__filename, 'the export and the import of a space', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables, a superuser: prepares the data, and reads past any filter. */
  let owner: PrismaClient;
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let folder: string;
  let uploads: string;
  let error: jest.SpyInstance;
  const saved = { ...process.env };
  let eva: number;

  /** What the API has for this, on `prismaOf`. */
  const api = (prismaOf: TenantPrisma = prisma) => {
    const audit = new AuditService(prismaOf);
    const events = new EventsService();
    const purge = new SpacePurge(prismaOf, events, audit);
    const planner = new ImportPlanner(prismaOf);
    return {
      audit,
      planner,
      purge,
      exporter: new SpaceExporter(prismaOf, audit),
      opener: new SourceOpener(containerPgRestore()),
      importer: new SpaceImporter(prismaOf, new SpaceProvisioner(prismaOf), planner, audit, events, purge),
    };
  };

  const asRoot = <T>(work: () => Promise<T>): Promise<T> =>
    inSpace(null, work, { userId: eva, superadmin: true, console: true, actor: { id: eva, username: 'eva', asSuperadmin: true }, ip: '198.51.100.7' });

  const exported = (spaceId: number, options: Partial<ExportOptions> = {}) => asRoot(() => api().exporter.export(spaceId, { folder: join(folder, randomUUID()), ...options }));

  /** The source in `path`, and what is known of it, for `work`. */
  const reading = async <T>(path: string, work: (read: { source: ImportSource; inspection: ImportOptions['inspection']; preview: ImportPreview }) => Promise<T>, passphrase?: string): Promise<T> => {
    const workFolder = join(folder, randomUUID());
    const source = await api().opener.open(path, { workFolder, passphrase, onServer: true });
    try {
      const inspection = await inspect(source);
      const preview = await api().planner.preview(source.facts, inspection);
      return await work({ source, inspection, preview });
    } finally {
      await source.close();
      await rm(workFolder, { recursive: true, force: true });
    }
  };

  /** What the preview suggests for every user; `said` for the ones named. */
  const answersTo = ({ users }: ImportPreview, said: Record<string, Partial<UserAnswer>> = {}): UserAnswer[] =>
    users.map(({ sourceId, username, suggestion }) => ({ sourceId, action: suggestion.action ?? 'create', username: suggestion.username, ...said[username] }));

  let names = 0;
  interface Import extends Partial<Omit<ImportOptions, 'answers'>> {
    users?: Record<string, Partial<UserAnswer>>;
    passphrase?: string;
    /** Changes the source before it is imported, once it was read. */
    broken?: (source: ImportSource) => ImportSource;
    on?: ReturnType<typeof api>;
    slug?: string;
  }
  const imported = (path: string, { users, passphrase, broken = (source) => source, on = api(), slug = `importado-${++names}`, ...options }: Import = {}): Promise<ImportResult> =>
    reading(
      path,
      ({ source, inspection, preview }) =>
        asRoot(() =>
          on.importer.import({
            source: broken(source),
            inspection,
            answers: { slug, name: `Importado ${slug}`, users: answersTo(preview, users), assistantSourceId: preview.users.find(({ assistant }) => assistant)?.sourceId ?? null },
            origin: 'console',
            ...options,
          }),
        ),
      passphrase,
    );

  /** The rows of `table` in the space, in the order of its key. */
  const rowsOf = async (table: TableName, spaceId: number): Promise<AnyRow[]> => {
    if (table === 'User') {
      const inside = { OR: [{ memberships: { some: { spaceId } } }, { created: { some: { spaceId } } }, { notes: { some: { spaceId } } }, { history: { some: { spaceId } } }] };
      return owner.user.findMany({ where: inside, orderBy: { id: 'asc' } });
    }
    if (table === 'UserPreference') {
      // How far each one read the alerts does not travel: they are the ones of that installation.
      return owner.$queryRaw<AnyRow[]>`
        SELECT "userId", "spaceId", "key", "value"::text AS "value", "updatedAt" FROM "UserPreference" WHERE "spaceId" = ${spaceId}::int AND "key" <> ${READ_KEY} ORDER BY 1, 3`;
    }
    const model = owner[`${table[0].toLowerCase()}${table.slice(1)}` as 'company'] as unknown as { findMany(args: object): Promise<AnyRow[]> };
    return model.findMany({ where: { spaceId }, orderBy: TABLES[table].key.map((column) => ({ [column]: 'asc' })) });
  };

  /**
   * What is not the same in the two spaces, column by column: a row of `to` should say what the one in the same
   * place of `from` does, with each id for the one of the row in the same place of the table it names.
   */
  const differences = async (from: number, to: number): Promise<string[]> => {
    const found: string[] = [];
    const here = new Map<string, Map<number, number>>();
    for (const table of Object.keys(TABLES) as TableName[]) {
      const [before, after] = [await rowsOf(table, from), await rowsOf(table, to)];
      if (before.length !== after.length) found.push(`${table}: ${before.length} filas, y ${after.length}`);
      if ('id' in (before[0] ?? {})) here.set(table, new Map(before.map((row, index) => [row.id as number, after[index]?.id as number])));
      const columns: Record<string, { kind: string; of?: string }> = TABLES[table].columns;
      const left = NOT_IN_PACKAGE[table];
      before.forEach((row, index) => {
        for (const [column, value] of Object.entries(row)) {
          const now = after[index]?.[column];
          const { kind, of = table } = columns[column] ?? {};
          if (column === 'spaceId') {
            if (now !== to) found.push(`${table}.spaceId`);
          } else if (!kind) {
            if (typeof left !== 'object' || !(column in left)) found.push(`${table}.${column} no está en el paquete`);
          } else {
            const expected = kind === 'id' && value !== null ? here.get(of)?.get(value as number) : value;
            // No JSON would tell a Date from its text.
            if (JSON.stringify([now]) !== JSON.stringify([expected]) || now === undefined) found.push(`${table}.${column}: ${JSON.stringify(value)} es ${JSON.stringify(now)}`);
          }
        }
      });
    }
    return found;
  };

  /** Every column of every row of the space, the transaction that wrote it (`xmin`), its users, and its files. */
  const everythingOf = async (spaceId: number): Promise<Record<string, unknown>> => {
    const all: Record<string, unknown> = {};
    for (const table of [...SPACE_TABLES, 'Alert', 'AuditLog']) {
      const [{ rows }] = await owner.$queryRaw<{ rows: string }[]>`
        SELECT query_to_xml(format('SELECT xmin, t.* FROM %I t WHERE "spaceId" = %s ORDER BY t::text', ${table}::text, ${spaceId}::int), true, false, '')::text AS rows`;
      all[table] = rows;
    }
    all.space = await owner.$queryRaw`SELECT s::text || ' ' || s.xmin::text AS space FROM "Space" s WHERE "id" = ${spaceId}::int`;
    all.users = await owner.$queryRaw`SELECT u::text || ' ' || u.xmin::text AS "user" FROM "User" u JOIN "Membership" m ON m."userId" = u."id" WHERE m."spaceId" = ${spaceId}::int ORDER BY u."id"`;
    const files = await readdir(join(uploads, String(spaceId))).catch(() => [] as string[]);
    all.files = await Promise.all(files.sort().map(async (name) => [name, sha256(await readFile(join(uploads, String(spaceId), name)))]));
    return all;
  };

  /** How many rows of the space each table has, the audit aside. */
  const left = async (spaceId: number): Promise<Record<string, number>> => {
    const counts: [string, number][] = [];
    for (const table of [...SPACE_TABLES, 'Alert']) {
      const [{ rows }] = await owner.$queryRaw<{ rows: number }[]>`
        SELECT (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I WHERE "spaceId" = %s', ${table}::text, ${spaceId}::int), false, true, '')))[1]::text::int AS rows`;
      if (rows > 0) counts.push([table, rows]);
    }
    return Object.fromEntries(counts);
  };

  const audited = async (spaceId: number | null, target: number) =>
    (await owner.auditLog.findMany({ where: { spaceId, targetType: 'space', targetId: String(target) }, orderBy: { id: 'asc' } })).map(({ action, details, actorUsername }) => ({ action, details, actorUsername }));

  /** The id of the last space that was made, which an import that failed does not say. */
  const lastSpace = async (): Promise<number> => (await owner.$queryRaw<{ last: number }[]>`SELECT last_value::int AS last FROM "Space_id_seq"`)[0].last;

  /** Gives a space something in every column of every table. Its users are called `<slug>-…`. */
  const fill = async (id: number, slug: string): Promise<void> => {
    const at = (minute: number) => new Date(Date.UTC(2026, 2, 3, 14, minute, 7, 123));
    const inThisSpace = (...writes: Prisma.PrismaPromise<unknown>[]) => owner.$transaction([setSpace(owner, String(id)), ...writes]);
    const data = { spaceId: id };
    await new SpaceProvisioner(prisma).provision(id, { modules: true });
    const system = new Map((await owner.spaceRole.findMany({ where: data })).map((role) => [role.systemKey, role.id]));
    const custom = await owner.spaceRole.create({ data: { ...data, name: 'Solo lectura', nameKey: 'solo lectura', permissions: ['CASOS_VER', 'DASHBOARD_VER'] } });
    const user = async (name: string, more: Partial<Prisma.UserUncheckedCreateInput> = {}, membership?: Partial<Prisma.MembershipUncheckedCreateInput>) => {
      const { id: userId } = await owner.user.create({ data: { username: `${slug}-${name}`, name: `Persona ${name}`, passwordHash: hashSync(`clave-de-${name}`, 10), createdAt: at(1), ...more } });
      if (membership) await owner.membership.create({ data: { ...data, userId, roleId: system.get('AGENT')!, createdAt: at(2), ...membership } });
      return userId;
    };
    const admin = await user('admin', { isSuperadmin: true, alertsReadId: 5, tokenVersion: 3 }, { roleId: system.get('ADMIN')! });
    const reader = await user('lectora', { mustChangePassword: true }, { roleId: custom.id });
    await user('inactivo', {}, { active: false });
    const gone = await user('quitado', { active: false }, { removedAt: at(50) });
    await user('asistente', { isAssistant: true }, {});
    // Wrote in the space as a superadmin, and is not one any more: only the console sees them.
    const author = await user('autor');

    const [one, two] = [
      await owner.company.create({ data: { ...data, name: 'Empresa Uno', sortKey: 'empresa uno', createdAt: at(3) } }),
      await owner.company.create({ data: { ...data, name: 'Empresa Dos', sortKey: 'empresa dos', active: false, createdAt: at(4) } }),
    ];
    const assignees = [
      await owner.assignee.create({ data: { ...data, name: 'Responsable Uno', nameKey: 'responsable uno', userId: admin, createdAt: at(5) } }),
      await owner.assignee.create({ data: { ...data, name: 'Responsable Dos', nameKey: 'responsable dos', active: false, createdAt: at(6) } }),
    ];
    const types = [
      await owner.supportType.create({ data: { ...data, name: 'Consulta', nameKey: 'consulta', color: '#0000aa', createdAt: at(7) } }),
      await owner.supportType.create({ data: { ...data, name: 'Falla', nameKey: 'falla', color: '#aa0000', active: false, createdAt: at(8) } }),
    ];
    const outer = await owner.systemModule.findFirstOrThrow({ where: data, orderBy: { id: 'asc' } });
    const middle = await owner.systemModule.create({ data: { ...data, parentId: outer.id, name: 'Nivel dos', nameKey: 'nivel dos', active: false } });
    const inner = await owner.systemModule.create({ data: { ...data, parentId: middle.id, name: 'Nivel tres', nameKey: 'nivel tres' } });
    // A module inside of one that came after it.
    await owner.systemModule.update({ where: { id: outer.id }, data: { parentId: (await owner.systemModule.create({ data: { ...data, name: 'Nivel cero', nameKey: 'nivel cero' } })).id } });

    const ticket = async (number: number, more: Partial<Prisma.TicketUncheckedCreateInput>) =>
      (await owner.ticket.create({ data: { ...data, number, date: new Date('2026-03-02'), companyId: one.id, description: `Caso ${number}:\tcon «ñ»,\n\\. y "comillas"`, searchText: `caso ${number}`, createdAt: at(9), updatedAt: at(10), lastActivityAt: at(11), ...more } })).id;
    const full = await ticket(3, {
      time: '08:45',
      companyId: two.id,
      status: 'RESOLVED',
      priority: 'CRITICAL',
      estimatedMinutes: 90,
      spentMinutes: 35,
      timerStartedAt: at(12),
      moduleId: inner.id,
      dueAt: at(13),
      promisedDate: new Date('2026-03-09'),
      resolvedAt: at(14),
      aiGenerated: true,
      customerReply: 'Quedó resuelto.',
      createdById: admin,
      archivedAt: at(15),
    });
    const plain = await ticket(7, { createdById: author });
    const nobody = await ticket(4, {});
    await inThisSpace(
      owner.ticketAssignee.createMany({ data: [full, plain].flatMap((ticketId) => assignees.map(({ id: assigneeId }) => ({ ticketId, assigneeId }))) }),
      owner.ticketSupportType.createMany({ data: types.map(({ id: supportTypeId }) => ({ ticketId: full, supportTypeId })) }),
      owner.ticketNote.createMany({
        data: [
          { ticketId: full, text: 'Primera nota', searchText: 'primera nota', authorId: gone, createdAt: at(16) },
          { ticketId: nobody, text: 'Nota de nadie', searchText: 'nota de nadie', createdAt: at(17) },
        ],
      }),
      owner.ticketHistory.createMany({
        data: [
          { ticketId: full, userId: admin, field: 'Estado', oldValue: 'Pendiente', newValue: 'Resuelto', createdAt: at(18) },
          { ticketId: plain, field: 'Creado', createdAt: at(19) },
        ],
      }),
      owner.setting.createMany({
        data: [
          { key: 'reminders.staleHours', value: '36', updatedAt: at(20) },
          { key: 'logo', value: JSON.stringify({ mime: 'image/png', version: sha256(PNG).slice(0, 16), data: PNG.toString('base64') }), updatedAt: at(21) },
        ],
      }),
      owner.slaPolicy.update({ where: { spaceId_priority: { spaceId: id, priority: 'LOW' } }, data: { hours: 99 } }),
      owner.aiProviderConfig.createMany({ data: [{ provider: 'compatible', apiKeyEnc: 'v2:clave-falsa', baseUrl: 'http://ia-ficticia.invalid/v1', model: 'modelo-falso', active: true, updatedAt: at(22) }] }),
      owner.$executeRaw`INSERT INTO "UserPreference" ("userId", "key", "value", "updatedAt") VALUES (${admin}::int, 'tickets.columns', ${ODD_JSON}::text::json, ${at(23).toISOString()}::text::timestamp)`,
      owner.$executeRaw`INSERT INTO "UserPreference" ("userId", "key", "value", "updatedAt") VALUES (${reader}::int, ${READ_KEY}, '12'::json, ${at(24).toISOString()}::text::timestamp)`,
    );
    await mkdir(join(uploads, String(id)));
    // Two that are there, one of more than a piece, and one whose file was lost.
    const files = [Buffer.from('un archivo\r\n'), Buffer.alloc(300_000, 'contenido '), null];
    for (const [index, content] of files.entries()) {
      const storedName = `${randomUUID()}.${index === 1 ? 'pdf' : 'txt'}`;
      await owner.attachment.create({
        data: { ...data, ticketId: [full, plain, plain][index], filename: `archivo ñ ${index}.txt`, storedName, mime: 'text/plain', size: content?.length ?? 5, createdAt: at(25 + index) },
      });
      if (content) await writeFile(join(uploads, String(id), storedName), content);
    }
    await owner.space.update({ where: { id }, data: { lastTicketNumber: 9, logoHash: sha256(PNG).slice(0, 16) } });
  };

  let made = 0;
  /** A space with something in every column, whose users are called `<slug>-…`. */
  const filledSpace = async (): Promise<{ id: number; slug: string; name: string }> => {
    const slug = `origen-${++made}`;
    const name = `Equipo de origen ${made}`;
    const [{ id }] = await owner.$queryRaw<{ id: number }[]>`SELECT nextval(pg_get_serial_sequence('"Space"', 'id'))::int AS id`;
    await owner.space.create({ data: { id, slug, name, lastTicketNumber: 0 } });
    await fill(id, slug);
    return { id, slug, name };
  };

  /** Frees the usernames of a space, as if it was the one of another installation. Its users are the same ones. */
  const asElsewhere = async (slug: string): Promise<void> => {
    await owner.$executeRaw`UPDATE "User" SET "username" = 'otra.' || "username" WHERE "username" LIKE ${`${slug}-%`}`;
  };

  beforeAll(async () => {
    db = await createTestDatabase('spacepackage');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    root = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    folder = await mkdtemp(join(tmpdir(), 'soporte-paquete-'));
    uploads = join(folder, 'uploads');
    process.env.UPLOAD_DIR = uploads;
    eva = (await owner.user.create({ data: { username: 'eva', name: 'Eva', passwordHash: hashSync('clave-de-eva', 4), isSuperadmin: true } })).id;
    // Space 1, the default one, which still numbers its cases by their id, with something in every table and a file.
    const rows = await baseRows(owner, 1);
    for (const table of SPACE_TABLES.filter((name) => name !== 'SlaPolicy')) await owner.$transaction([setSpace(owner, '1'), NEW_ROWS[table](owner, rows)]);
    const { storedName } = await owner.attachment.findFirstOrThrow({ where: { spaceId: 1 } });
    await mkdir(join(uploads, '1'), { recursive: true });
    await writeFile(join(uploads, '1', storedName), 'de este');
  }, SLOW_MS);

  afterAll(async () => {
    process.env = { ...saved };
    await Promise.all([owner, root].map((client) => client?.$disconnect()));
    await db?.drop();
    if (folder) await rm(folder, { recursive: true, force: true });
  }, SLOW_MS);

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  // Fails for a table of a space that a migration adds and package-format.ts does not know.
  it('knows every table of a space that the database has', async () => {
    const tables = await owner.$queryRaw<{ name: string }[]>`
      SELECT c.relname::text AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'spaceId' AND NOT a.attisdropped
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')`;
    expect(tables.map(({ name }) => name).filter((name) => !(name in TABLES) && typeof NOT_IN_PACKAGE[name] !== 'string')).toEqual([]);
    // The one a package leaves out on purpose: the notices of the bell (`NOT_IN_PACKAGE`).
    expect(SPACE_TABLES.filter((name) => !(name in TABLES))).toEqual(['Notice']);
  });

  it('gives a counter to the space that was the only one, as any second space does, and changes nothing else of it', async () => {
    const { space: was, ...before } = await everythingOf(1);
    const from = await filledSpace();
    const { path } = await exported(from.id);
    await asElsewhere(from.slug);
    expect(was).toEqual([{ space: expect.stringContaining('ACTIVE,,') as string }]);

    await imported(path);

    const { space: now, ...after } = await everythingOf(1);
    expect(now).toEqual([{ space: expect.stringContaining('ACTIVE,101,') as string }]);
    expect(after).toEqual(before);
  }, SLOW_MS);

  it('imports what it exported, column by column and file by file', async () => {
    const from = await filledSpace();
    // What follows proves nothing of a column without a value.
    for (const [table, { columns }] of Object.entries(TABLES) as [TableName, { columns: object }][]) {
      const rows = await rowsOf(table, from.id);
      const empty = Object.keys(columns).filter((column) => rows.every((row) => row[column] === null));
      expect([table, empty]).toEqual([table, []]);
    }
    const file = await exported(from.id);
    expect(file).toMatchObject({ name: expect.stringMatching(/^soporte-origen-2-\d{4}-\d\d-\d\d\.zip$/) as string, encrypted: false, cases: 3, attachments: 2, missingFiles: 1 });
    await asElsewhere(from.slug);
    const before = await everythingOf(from.id);

    const result = await imported(file.path);

    expect(result).toMatchObject({ cases: 3, attachments: 2, missingFiles: 1, nextCode: 'SOP-00010', users: { linked: 0 } });
    const to = result.space.id;
    const different = await differences(from.id, to);
    // Only what is meant to: the provider of AI arrives inactive, each file with another name, who only wrote in the
    // space gets a membership, inactive, and the accounts are new ones, without a password.
    expect([...new Set(different.map((text) => text.replace(/:.*/, '')))].sort()).toEqual([
      'AiProviderConfig.active',
      'Attachment.storedName',
      'Membership',
      'User.active',
      'User.mustChangePassword',
      'User.passwordHash',
      'User.username',
    ]);
    expect(different).toContain('Membership: 5 filas, y 6');
    const alertsRead = (spaceId: number) => owner.userPreference.count({ where: { spaceId, key: READ_KEY } });
    expect([await alertsRead(from.id), await alertsRead(to)]).toEqual([1, 0]);

    const [files, copies] = [await rowsOf('Attachment', from.id), await rowsOf('Attachment', to)] as RowOf<'Attachment'>[][];
    const contentOf = (spaceId: number) => (row: RowOf<'Attachment'>) => readFile(join(uploads, String(spaceId), row.storedName)).then(sha256, () => 'no está');
    expect(await Promise.all(copies.map(contentOf(to)))).toEqual(await Promise.all(files.map(contentOf(from.id))));
    // Nothing else in its folder.
    expect((await readdir(join(uploads, String(to)))).sort()).toEqual(copies.filter((_, index) => index < 2).map(({ storedName }) => storedName).sort());

    const space = await owner.space.findUniqueOrThrow({ where: { id: to } });
    expect(space).toMatchObject({ status: 'ACTIVE', lastTicketNumber: 9, logoHash: sha256(PNG).slice(0, 16), deletedAt: null });
    expect(await owner.instanceSetting.count({ where: { key: { startsWith: 'spaceImport:' } } })).toBe(0);
    expect(await everythingOf(from.id)).toEqual(before);
    expect(error).not.toHaveBeenCalled();
  }, SLOW_MS);

  it('gives nobody powers over the installation, nor a password, nor a key of AI', async () => {
    const from = await filledSpace();
    const { path } = await exported(from.id);
    await asElsewhere(from.slug);

    const { space, users, assistant } = await imported(path);

    const members = await owner.membership.findMany({ where: { spaceId: space.id }, include: { user: true, role: true }, orderBy: { userId: 'asc' } });
    expect(
      members.map(({ user, role, active, removedAt }) => [user.username.replace(/^.*-/, ''), role.name, active, removedAt !== null, user.isSuperadmin, user.isAssistant, user.passwordHash, user.mustChangePassword]),
    ).toEqual([
      ['admin', 'Administrador', true, false, false, false, null, true],
      ['lectora', 'Solo lectura', true, false, false, false, null, true],
      ['inactivo', 'Agente', false, false, false, false, null, true],
      ['quitado', 'Agente', true, true, false, false, null, true],
      // The assistant: in Asistentes the console makes its password.
      [expect.any(String), 'Agente', true, false, false, true, null, false],
      ['autor', 'Agente', false, false, false, false, null, true],
    ]);
    expect(members.every(({ user }) => user.tokenVersion === 0 && user.alertsReadId === null && user.active)).toBe(true);
    expect(users).toMatchObject({ created: 3, createdInactive: 3, withoutPassword: [`${from.slug}-admin`, `${from.slug}-lectora`] });
    expect(assistant).toMatchObject({ username: expect.stringMatching(/^asistente-origen-3/) as string });
    expect(await owner.aiProviderConfig.findMany({ where: { spaceId: space.id }, select: { provider: true, apiKeyEnc: true, active: true } })).toEqual([{ provider: 'compatible', apiKeyEnc: null, active: false }]);
    expect(members.flatMap(({ user }) => user.id)).toEqual(members.map(({ user }) => user.id).sort((a, b) => a - b));
  }, SLOW_MS);

  it('takes the passwords only in an encrypted package, which needs its passphrase', async () => {
    const from = await filledSpace();
    const passphrase = 'una frase larga de prueba';
    await expect(exported(from.id, { passwords: true })).rejects.toMatchObject({ status: 400 });
    const { path, name } = await exported(from.id, { passphrase, passwords: true });
    expect(name).toMatch(/\.zip\.cifrado$/);
    const bytes = await readFile(path);
    expect(['manifest', 'Persona', '$2a$', '$2b$'].filter((text) => bytes.includes(text))).toEqual([]);
    await asElsewhere(from.slug);

    await expect(imported(path)).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
    await expect(imported(path, { passphrase: 'otra frase de prueba' })).rejects.toMatchObject({ code: 'PASSPHRASE_WRONG' });
    const { users } = await imported(path, { passphrase });

    const { username, ...account } = { username: `${from.slug}-lectora`, name: 'Persona lectora' };
    const reader = await owner.user.findUniqueOrThrow({ where: { username } });
    expect(reader).toMatchObject({ ...account, mustChangePassword: true, isSuperadmin: false });
    expect(compareSync('clave-de-lectora', reader.passwordHash!)).toBe(true);
    // A superadmin, who is in the space, gets another one.
    expect(users.withoutPassword).toEqual([`${from.slug}-admin`]);
    expect(await owner.user.findUniqueOrThrow({ where: { username: `${from.slug}-admin` } })).toMatchObject({ passwordHash: null, mustChangePassword: true, isSuperadmin: false });
  }, SLOW_MS);

  // With their hash, whoever receives the package could try to guess the password they have in every other space.
  it('puts in the package the password of nobody but who is in the space, and of no superadmin', async () => {
    const from = await filledSpace();
    // Wrote a case here once, and is of no team: what a superadmin of the installation is in most spaces.
    await owner.ticket.updateMany({ where: { spaceId: from.id, number: 4 }, data: { createdById: eva } });
    const passphrase = 'una frase larga de prueba';
    const { path } = await exported(from.id, { passphrase, passwords: true });
    const travels = await reading(path, ({ inspection }) => Promise.resolve(inspection.users.map(({ username, passwordHash }) => [username.replace(/^.*-/, ''), passwordHash !== null])), passphrase);
    expect(Object.fromEntries(travels)).toEqual({ eva: false, admin: false, lectora: true, inactivo: true, quitado: false, asistente: true, autor: false });
  }, SLOW_MS);

  // Whoever writes a package may say in it what they like, and the importer does not count on who read it.
  it('takes no password from a source that says it has none, nor how far anybody read the alerts', async () => {
    const from = await filledSpace();
    const { path } = await exported(from.id);
    await asElsewhere(from.slug);
    const hash = hashSync('clave-de-quien-lo-escribio', 10);
    const { space, users } = await reading(path, ({ source, inspection, preview }) => {
      const more: ImportSource = Object.assign(Object.create(source) as ImportSource, {
        rows: async function* (asked: TableName) {
          for await (const row of source.rows(asked)) yield row;
          if (asked === 'UserPreference') yield { userId: inspection.users[0].id, key: READ_KEY, value: '9999', updatedAt: '2026-03-01T10:00:00.000Z' };
        },
      });
      const withPasswords = { ...inspection, users: inspection.users.map((user) => ({ ...user, passwordHash: hash })) };
      const answers = { slug: 'con-trampa', name: 'Con trampa', users: answersTo(preview), assistantSourceId: null };
      return asRoot(() => api().importer.import({ source: more, inspection: withPasswords, answers, origin: 'console' }));
    });
    expect(users.withoutPassword).toHaveLength(3);
    const members = await owner.membership.findMany({ where: { spaceId: space.id }, include: { user: true } });
    expect(members.map(({ user }) => user.passwordHash)).toEqual(Array(6).fill(null));
    expect(await owner.userPreference.findMany({ where: { spaceId: space.id }, select: { key: true } })).toEqual([{ key: 'tickets.columns' }]);
  }, SLOW_MS);

  // With them, every list of cases of the new space answered 500, and so did registering one: no date is that far.
  it('keeps the hours and the reminders a space starts with where the source has none that could be saved', async () => {
    const from = await filledSpace();
    const { path } = await exported(from.id);
    await asElsewhere(from.slug);
    const hours = { HIGH: 2_147_483_647, MEDIUM: 0, LOW: 24 * 365 };
    const settings = { 'reminders.staleHours': '1e300', 'reminders.promiseSoonDays': '61', otro: '1e300' };
    const broken = (source: ImportSource): ImportSource =>
      Object.assign(Object.create(source) as ImportSource, {
        rows: async function* (asked: TableName) {
          const updatedAt = '2026-03-01T10:00:00.000Z';
          if (asked === 'SlaPolicy') yield* Object.entries(hours).map(([priority, value]) => ({ priority, hours: value }));
          else if (asked === 'Setting') yield* Object.entries(settings).map(([key, value]) => ({ key, value, updatedAt }));
          else yield* source.rows(asked);
        },
      });
    const { space } = await imported(path, { broken });
    const policies = await owner.slaPolicy.findMany({ where: { spaceId: space.id } });
    expect(Object.fromEntries(policies.map((row) => [row.priority, row.hours]))).toEqual({ ...INITIAL_SLA, LOW: 24 * 365 });
    expect(await owner.setting.findMany({ where: { spaceId: space.id }, select: { key: true, value: true } })).toEqual([{ key: 'otro', value: '1e300' }]);
  }, SLOW_MS);

  it('links a user to an account, with what they wrote, and nothing of that account changes', async () => {
    const from = await filledSpace();
    const { path } = await exported(from.id);
    const author = await owner.user.findUniqueOrThrow({ where: { username: `${from.slug}-autor` } });
    // A package made by hand: a responsible of somebody who was never in the space, whose account is not put in it.
    const handMade = (source: ImportSource): ImportSource =>
      Object.assign(Object.create(source) as ImportSource, {
        rows: async function* (asked: TableName) {
          for await (const row of source.rows(asked)) yield asked === 'Assignee' && (row as RowOf<'Assignee'>).name === 'Responsable Dos' ? { ...row, userId: author.id } : row;
        },
      });
    const account = await owner.user.create({ data: { username: `ana-${made}`, name: 'Ana', passwordHash: 'x', tokenVersion: 4 } });
    const accounts = await owner.user.findMany({ where: { username: { startsWith: `${from.slug}-` } }, orderBy: { id: 'asc' } });
    const preview = await reading(path, ({ preview: shown }) => Promise.resolve(shown));
    // The usernames are taken: by the same accounts, here.
    expect(preview.users.filter(({ assistant }) => !assistant).map(({ suggestion, taken }) => [suggestion.action, taken !== null])).toEqual(Array(5).fill([null, true]));

    const { space, users } = await imported(path, {
      users: {
        [`${from.slug}-admin`]: { action: 'link', userId: account.id },
        [`${from.slug}-autor`]: { action: 'link', userId: eva },
        [`${from.slug}-lectora`]: { action: 'createInactive', username: `lectora-${made}` },
      },
      broken: handMade,
    });

    expect(users).toMatchObject({ linked: 2 });
    expect(await owner.user.findUniqueOrThrow({ where: { id: account.id } })).toEqual(account);
    expect(await owner.user.findMany({ where: { id: { in: accounts.map(({ id }) => id) } }, orderBy: { id: 'asc' } })).toEqual(accounts);
    const tickets = await owner.ticket.findMany({ where: { spaceId: space.id }, orderBy: { number: 'asc' } });
    expect(tickets.map(({ number, createdById }) => [number, createdById])).toEqual([
      [3, account.id],
      [4, null],
      [7, eva],
    ]);
    const memberships = await owner.membership.findMany({ where: { spaceId: space.id, userId: { in: [account.id, eva] } }, include: { role: true } });
    // A superadmin who only wrote in it is not put in it: their name shows in every space.
    expect(memberships.map(({ userId, active, role }) => [userId, active, role.systemKey])).toEqual([[account.id, true, 'ADMIN']]);
    expect(await owner.auditLog.count({ where: { spaceId: space.id, action: 'memberships.added' } })).toBe(1);
    // The responsible of the administrator is the one of the account; the other one, with nobody to be, loses the link.
    const assignees = await owner.assignee.findMany({ where: { spaceId: space.id }, select: { name: true, userId: true }, orderBy: { name: 'asc' } });
    expect(assignees).toEqual([
      { name: 'Responsable Dos', userId: null },
      { name: 'Responsable Uno', userId: account.id },
    ]);
  }, SLOW_MS);

  // The API refuses that link (`ASSISTANT_REFUSED`), and the assistant is a member of the new space all the same.
  it('links no responsible to the assistant of the new space, which a package made by hand may ask for', async () => {
    const from = await filledSpace();
    const { path } = await exported(from.id);
    const helper = await owner.user.findUniqueOrThrow({ where: { username: `${from.slug}-asistente` } });
    const handMade = (source: ImportSource): ImportSource =>
      Object.assign(Object.create(source) as ImportSource, {
        rows: async function* (asked: TableName) {
          for await (const row of source.rows(asked)) yield asked === 'Assignee' && (row as RowOf<'Assignee'>).name === 'Responsable Dos' ? { ...row, userId: helper.id } : row;
        },
      });

    const { space, assistant } = await imported(path, { broken: handMade });

    expect(await owner.membership.count({ where: { spaceId: space.id, userId: assistant!.id, active: true, removedAt: null } })).toBe(1);
    const { userId: admin } = await owner.membership.findFirstOrThrow({ where: { spaceId: space.id, role: { systemKey: 'ADMIN' } } });
    const assignees = await owner.assignee.findMany({ where: { spaceId: space.id }, select: { name: true, userId: true }, orderBy: { name: 'asc' } });
    expect(assignees).toEqual([
      { name: 'Responsable Dos', userId: null },
      { name: 'Responsable Uno', userId: admin },
    ]);
  }, SLOW_MS);

  it('records the export and the import, in the space and in the installation', async () => {
    const from = await filledSpace();
    const { path } = await exported(from.id);
    await asElsewhere(from.slug);
    const { space } = await imported(path);

    const took = { slug: from.slug, name: from.name, encrypted: false, passwords: false, cases: 3, attachments: 2, missingFiles: 1 };
    const row = { action: 'space.exported', details: took, actorUsername: 'eva' };
    expect([await audited(from.id, from.id), await audited(null, from.id)]).toEqual([[row], [row]]);
    const common = { slug: space.slug, name: space.name, source: 'package', from: from.name, cases: 3 };
    const rows = [
      { action: 'space.import_started', details: { ...common, users: 6 }, actorUsername: 'eva' },
      { action: 'space.import_completed', details: { ...common, attachments: 2, missingFiles: 1, damagedFiles: 0, usersCreated: 6, usersLinked: 0 }, actorUsername: 'eva' },
    ];
    expect([await audited(space.id, space.id), await audited(null, space.id)]).toEqual([rows, rows]);
    // Nothing of the audit of the source.
    expect(await owner.auditLog.count({ where: { spaceId: space.id } })).toBe(2);
    const usernames = (await owner.membership.findMany({ where: { spaceId: space.id }, include: { user: true } })).map(({ user }) => user.username);
    const accounts = await owner.auditLog.findMany({ where: { action: 'user.created' }, orderBy: { id: 'desc' }, take: 6 });
    expect(accounts.map(({ details }) => (details as { username: string }).username).sort()).toEqual(usernames.sort());
  }, SLOW_MS);

  it('leaves no package nor record of an export that is cancelled in its last moment', async () => {
    const from = await filledSpace();
    const stop = new AbortController();
    const target = join(folder, randomUUID());
    const authorize = (): Promise<void> => Promise.resolve(stop.abort(new Error('se canceló')));
    await expect(exported(from.id, { folder: target, signal: stop.signal, authorize })).rejects.toThrow('se canceló');
    expect(await readdir(target)).toEqual([]);
    expect(await owner.auditLog.count({ where: { action: 'space.exported', targetId: String(from.id) } })).toBe(0);
    expect(await owner.alert.count({ where: { spaceId: from.id } })).toBe(0);
  }, SLOW_MS);

  it('counts the files that do not weigh what their attachment says, and writes what they do', async () => {
    const from = await filledSpace();
    const [cut] = await rowsOf('Attachment', from.id) as RowOf<'Attachment'>[];
    await writeFile(join(uploads, String(from.id), cut.storedName), 'un');
    const { path } = await exported(from.id);
    await asElsewhere(from.slug);
    const result = await imported(path);
    expect(result).toMatchObject({ attachments: 2, missingFiles: 1, damagedFiles: 1 });
    // The one without a file says what it did.
    expect((await rowsOf('Attachment', result.space.id)).map(({ size }) => size)).toEqual([2, 300_000, 5]);
    expect((await audited(result.space.id, result.space.id)).at(-1)).toMatchObject({ action: 'space.import_completed', details: { attachments: 2, missingFiles: 1, damagedFiles: 1 } });
  }, SLOW_MS);

  describe('that does not end', () => {
    let path: string;
    let from: { id: number; slug: string };
    let before: unknown;
    let accounts: number;

    beforeAll(async () => {
      from = await filledSpace();
      ({ path } = await exported(from.id));
      await asElsewhere(from.slug);
      accounts = await owner.user.count();
    }, SLOW_MS);

    const others = async () => ({ first: await everythingOf(1), from: await everythingOf(from.id) });
    beforeEach(async () => (before = await others()));

    /** The source, which fails when it is asked for the rows of `table`, after the first one. */
    const failingAt = (table: TableName, failure: () => Error) => (source: ImportSource): ImportSource =>
      Object.assign(Object.create(source) as ImportSource, {
        rows: async function* (asked: TableName) {
          for await (const row of source.rows(asked)) {
            yield row;
            if (asked === table) throw failure();
          }
        },
      });

    const nothingLeft = async (spaceId: number, reason: string): Promise<void> => {
      expect(await left(spaceId)).toEqual({});
      expect(await owner.space.findUnique({ where: { id: spaceId } })).toBeNull();
      expect(await readdir(uploads)).not.toContain(String(spaceId));
      expect(await owner.user.count()).toBe(accounts);
      expect(await owner.instanceSetting.count({ where: { key: { startsWith: 'spaceImport:' } } })).toBe(0);
      expect((await audited(null, spaceId)).map(({ action, details }) => [action, (details as { reason?: string }).reason])).toEqual([
        ['space.import_started', undefined],
        ['space.import_failed', reason],
        ['space.purged', undefined],
      ]);
      expect(await others()).toEqual(before);
    };

    it.each(['Company', 'SlaPolicy', 'TicketNote', 'Attachment', 'TicketHistory', 'UserPreference'] as const)('leaves nothing when it fails at %s, its system roles included', async (table) => {
      let filled: Record<string, number> = {};
      const broken = failingAt(table, () => new Error('se cortó'));
      const on = api();
      const purge = jest.spyOn(on.purge, 'start');
      purge.mockImplementationOnce((id) => {
        purge.mockRestore();
        // What there was, before the purge.
        (on.purge as unknown as { last: Promise<void> }).last = left(id).then((rows) => void (filled = rows));
        on.purge.start(id);
      });
      await expect(imported(path, { broken, on })).rejects.toThrow('se cortó');
      expect(filled).toMatchObject({ SpaceRole: 3, Membership: 6, SlaPolicy: 4 });
      await nothingLeft(await lastSpace(), 'error');
    }, SLOW_MS);

    it('leaves nothing when the database refuses a row', async () => {
      const broken = (source: ImportSource): ImportSource =>
        Object.assign(Object.create(source) as ImportSource, {
          rows: async function* (asked: TableName) {
            for await (const row of source.rows(asked)) yield asked === 'Company' ? { ...row, sortKey: 'la misma' } : row;
          },
        });
      await expect(imported(path, { broken })).rejects.toMatchObject({ code: 'P2002' });
      await nothingLeft(await lastSpace(), 'error');
    }, SLOW_MS);

    it('leaves nothing when it is cancelled, and says so', async () => {
      const stop = new AbortController();
      const done = imported(path, { signal: stop.signal, onProgress: ({ step, done: count }) => void (step === 'files' && count === 1 && stop.abort()) });
      await expect(done).rejects.toThrow();
      await nothingLeft(await lastSpace(), 'cancelled');
    }, SLOW_MS);

    it('is undone by the next start when the process ended, and not by the one of a command', async () => {
      const stop = new AbortController();
      const done = imported(path, { signal: stop.signal, onProgress: ({ step, done: count }) => void (step === 'files' && count === 1 && stop.abort(new ImportStopped())) });
      await expect(done).rejects.toThrow(ImportStopped);
      const id = await lastSpace();
      expect(await owner.space.findUnique({ where: { id } })).toMatchObject({ status: 'IMPORTING', deletedAt: null });
      // Its slug is taken, and there is no room for another one.
      await expect(imported(path)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('en curso') as string });

      expect(await api().importer.recover({ console: false })).toBe(0);
      expect(await api().importer.recover({ console: true })).toBe(1);
      await nothingLeft(id, 'restart');
      expect((await audited(null, id)).find(({ action }) => action === 'space.import_failed')?.actorUsername).toBe('system');
      expect(await api().importer.recover({ console: true })).toBe(0);
    }, SLOW_MS);

    it('writes nothing for answers that cannot be done', async () => {
      const spaces = await owner.space.count();
      const admin = `${from.slug}-admin`;
      await owner.user.create({ data: { username: 'ocupado', name: 'Ocupado' } });
      accounts += 1;
      const refused: [Import, number, string][] = [
        [{ slug: 'Con Mayúsculas' }, 400, 'minúsculas'],
        [{ slug: from.slug }, 409, 'identificador'],
        [{ users: { [admin]: { username: 'ocupado' } } }, 409, 'ocupado'],
        [{ users: { [admin]: { username: 'a b' } } }, 400, admin],
        [{ users: { [admin]: { action: 'link', userId: 999_999 } } }, 400, 'no existe'],
        [{ users: { [admin]: { action: 'link', userId: eva }, [`${from.slug}-autor`]: { action: 'link', userId: eva } } }, 400, 'misma cuenta'],
        [{ users: { [admin]: { sourceId: 999_999 } } }, 400, 'cada usuario'],
      ];
      for (const [options, status, text] of refused) await expect(imported(path, options)).rejects.toMatchObject({ status, message: expect.stringContaining(text) as string });
      expect(await owner.space.count()).toBe(spaces);
      expect(await owner.user.count()).toBe(accounts);
      expect(await others()).toEqual(before);
    }, SLOW_MS);
  });

  it('goes from the command line too, where there is no request nor anybody logged in', async () => {
    const run = async (...args: string[]) => {
      const said: string[] = [];
      const problems: string[] = [];
      const terminal = { out: (text: string) => said.push(text), err: (text: string) => problems.push(text), env: {}, input: () => Promise.resolve(''), signal: new AbortController().signal };
      const code = await runCommand(args, terminal, () => Promise.resolve({ ...api(), prisma }));
      return { code, said, problems: problems.join('\n') };
    };
    const { id, slug } = await filledSpace();
    const { said: [path], ...first } = await run('space:export', slug, '--out', join(folder, 'por-comando'));
    expect(first).toMatchObject({ code: 0 });

    const refused = await run('space:import', path, '--slug', 'por-comando', '--name', 'Por comando');
    expect(refused).toEqual({ code: 2, said: [], problems: expect.stringContaining('Aquí ya hay usuarios') as string });
    const taken = /nombres: (.*?)\. Di/.exec(refused.problems)![1].split(', ');
    const done = await run('space:import', path, '--slug', 'por-comando', '--name', 'Por comando', ...taken.flatMap((username) => ['--rename', `${username}=cmd.${username}`]));
    expect(done).toMatchObject({ code: 0, said: ['por-comando'] });

    const space = await owner.space.findUniqueOrThrow({ where: { slug: 'por-comando' } });
    expect(await owner.ticket.count({ where: { spaceId: space.id } })).toBe(await owner.ticket.count({ where: { spaceId: id } }));
    const record = await owner.auditLog.findFirstOrThrow({ where: { spaceId: space.id, action: 'space.import_completed' } });
    expect([record.actorUserId, record.actorUsername, record.ip]).toEqual([null, 'system', null]);
  }, SLOW_MS);

  describe('of a backup of v1', () => {
    let fixture: Fixture;
    let result: ImportResult;
    let before: unknown;
    const rowsHere = <T extends TableName>(table: T) => rowsOf(table, result.space.id) as unknown as Promise<RowOf<T>[]>;

    beforeAll(async () => {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      fixture = JSON.parse(await readFile(join(FIXTURE, 'fixture.json'), 'utf8')) as Fixture;
      before = await everythingOf(1);
      result = await imported(FIXTURE, { slug: 'de-la-1' });
    }, SLOW_MS);

    it('has as many rows of each table as the backup, and no other space changes', async () => {
      const tables = Object.keys(fixture.counts).filter((name): name is Exclude<TableName, 'User'> => name in TABLES && name !== 'User');
      const counts = await Promise.all(tables.map(async (table) => [table, (await rowsHere(table)).length]));
      expect(Object.fromEntries(counts)).toEqual(Object.fromEntries(tables.map((table) => [table, fixture.counts[table]])));
      expect((await rowsHere('Membership')).length).toBe(fixture.counts.User);
      expect(await everythingOf(1)).toEqual(before);
    });

    it('keeps the codes, and goes on after the last one', async () => {
      const codes = (await rowsHere('Ticket')).map(({ number }) => `SOP-${String(number).padStart(5, '0')}`);
      expect(codes).toEqual(fixture.tickets.codes);
      expect(result.nextCode).toBe(fixture.tickets.nextCode);
    });

    it('brings its users with their role, without a password, and the one of the MCP server as the assistant', async () => {
      const members = await owner.membership.findMany({ where: { spaceId: result.space.id }, include: { user: true, role: true }, orderBy: { userId: 'asc' } });
      expect(members.map(({ user, role, active }) => ({ name: user.name, role: role.systemKey, active }))).toEqual(fixture.users.map(({ name, role, active }) => ({ name, role, active })));
      expect(members.filter(({ user }) => user.isSuperadmin || user.passwordHash !== null)).toEqual([]);
      expect(members.filter(({ user }) => user.isAssistant).map(({ user }) => user.name)).toEqual(['Claude']);
    });

    it('brings the files, the settings, the hours, the logo and the preferences as they were', async () => {
      expect(result).toMatchObject({ attachments: fixture.attachments.length, missingFiles: 0, damagedFiles: 0 });
      const files = await Promise.all((await rowsHere('Attachment')).map(async ({ filename, storedName }) => [filename, sha256(await readFile(join(uploads, String(result.space.id), storedName)))]));
      expect(files).toEqual(fixture.attachments.map(({ filename, sha256: hash }) => [filename, hash]));
      expect(Object.fromEntries((await rowsHere('SlaPolicy')).map(({ priority, hours }) => [priority, hours]))).toEqual(fixture.sla);
      expect((await owner.space.findUniqueOrThrow({ where: { id: result.space.id } })).logoHash).toBe(fixture.logo.version);
      const users = new Map((await owner.user.findMany()).map(({ id, name }) => [id, name]));
      const preferences = (await rowsHere('UserPreference')).map(({ userId, key, value }) => [users.get(userId), key, value]);
      const names = new Map(fixture.users.map(({ username, name }) => [username, name]));
      expect(preferences.sort()).toEqual(fixture.preferences.map(({ username, key, value }) => [names.get(username), key, value]).sort());
    });

    it('leaves the keys of AI behind', async () => {
      const providers = await owner.aiProviderConfig.findMany({ where: { spaceId: result.space.id }, orderBy: { provider: 'asc' } });
      expect(providers.map(({ provider, apiKeyEnc, active }) => [provider, apiKeyEnc, active])).toEqual(fixture.ai.map(({ provider }) => [provider, null, false]));
    });

    it('exports as a package what it imported, which is the same space again', async () => {
      const { path } = await exported(result.space.id);
      await owner.$executeRaw`UPDATE "User" u SET "username" = 'otra.' || u."username" FROM "Membership" m WHERE m."userId" = u."id" AND m."spaceId" = ${result.space.id}::int`;
      const again = await imported(path);
      const different = (await differences(result.space.id, again.space.id)).filter((text) => !/^(Attachment\.storedName|User\.(username|mustChangePassword)|Membership\.active):/.test(text));
      expect(different).toEqual([]);
    }, SLOW_MS);
  });
});
