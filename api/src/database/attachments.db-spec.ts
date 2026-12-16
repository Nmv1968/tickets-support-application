import { Logger, NotFoundException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { inSpace } from '../common/testing';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import { allocateTicketNumbers } from '../spaces/ticket-numbers';
import { incomingDir, storedName } from '../tickets/attachment-files';
import { AttachmentsService } from '../tickets/attachments.service';
import type { TicketsService } from '../tickets/tickets.service';
import { spaceUploadDir } from '../tickets/upload-dir';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The files of the attachments by space (docs/multi-tenant.md 3.8, phases 1B and 1C) over a real
// PostgreSQL, through TenantPrisma as the API runs: the mover takes the space of each file from its
// row, read in every space, and the default space the migration 20261209120000_spaces writes for a
// file without one; an upload keeps the row and the file in the space of the request; and a stored
// name that is not one never reaches the disk. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

/** Every file under `folder`, as a path from it with "/". */
async function filesUnder(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

describeDatabase(__filename, 'the files of the attachments, by space', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and looks at what was written past any policy. */
  let client: PrismaClient;
  /** The API: its role of the database, which the policies hold. */
  let api: PrismaClient;
  /** The folder of the attachments (UPLOAD_DIR), inside a folder of its own (`outside`). */
  let outside: string;
  let root: string;
  const savedUploadDir = process.env.UPLOAD_DIR;
  /** A case of space 1 and one of space 2. */
  const cases: Record<1 | 2, number> = { 1: 0, 2: 0 };
  /** The service of the attachments over the database; the cases exist for it (the routes check them before). */
  let service: AttachmentsService;

  /** A new case of the space `spaceId`, as TicketsService.create writes one. */
  const newCase = async (spaceId: number): Promise<number> => {
    const company = await client.company.create({ data: { spaceId, name: `Empresa Omega ${spaceId}`, sortKey: `empresa omega ${spaceId}` } });
    return client.$transaction(async (tx) => {
      const [slot] = await allocateTicketNumbers(tx, spaceId, 1);
      const ticket = await tx.ticket.create({
        data: { spaceId, ...slot, date: new Date('2026-12-01T00:00:00Z'), companyId: company.id, description: 'Caso con adjuntos', searchText: 'caso con adjuntos' },
      });
      return ticket.id;
    });
  };

  /** A row of an attachment of the case of `spaceId`, written as v1 left it: its file is wherever the test puts it. */
  const attachmentRow = (spaceId: 1 | 2, stored: string) =>
    client.attachment.create({ data: { spaceId, ticketId: cases[spaceId], filename: 'informe.pdf', storedName: stored, mime: 'application/pdf', size: 3 } });

  /** A file as multer leaves it, in the folder of uploads in progress. */
  const arrived = async (content: string): Promise<Express.Multer.File> => {
    await mkdir(incomingDir(), { recursive: true });
    const filename = storedName('foto.png');
    const path = join(incomingDir(), filename);
    await writeFile(path, content);
    return { originalname: 'foto.png', filename, path, mimetype: 'image/png', size: content.length } as Express.Multer.File;
  };

  beforeAll(async () => {
    db = await createTestDatabase('attachments');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    client = new PrismaClient({ datasourceUrl: db.url });
    api = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    await client.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    await client.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
    cases[1] = await newCase(1);
    cases[2] = await newCase(2);
    const tickets = { get: (id: number) => Promise.resolve({ id }) };
    service = new AttachmentsService(createTenantPrisma(api, createScopedPrisma(api)), tickets as unknown as TicketsService);
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([client, api].map((each) => each?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  beforeEach(async () => {
    outside = await mkdtemp(join(tmpdir(), 'soporte-adjuntos-db-'));
    root = join(outside, 'adjuntos');
    await mkdir(root);
    process.env.UPLOAD_DIR = root;
    // What the mover and the refused names tell the log: the unit tests check it (attachments.controller.spec.ts).
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (savedUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = savedUploadDir;
    await client.attachment.deleteMany();
    await client.instanceSetting.update({ where: { key: 'defaultSpaceId' }, data: { value: 1 } });
    await rm(outside, { recursive: true, force: true });
  });

  it('moves the files of v1 into the folder of the default space the migration made, and the downloads find them there', async () => {
    const v1 = storedName('acta.pdf');
    const orphan = storedName('sin fila.txt');
    const row = await attachmentRow(1, v1);
    await writeFile(join(root, v1), 'pdf');
    await writeFile(join(root, orphan), 'txt');

    await service.onModuleInit();

    expect(await filesUnder(root)).toEqual([`1/${orphan}`, `1/${v1}`].sort());
    const { path } = await inSpace(1, () => service.find(row.id));
    expect(path).toBe(join(spaceUploadDir(1), v1));
    expect(await readFile(path, 'utf8')).toBe('pdf');

    // The next start finds nothing to do.
    await service.onModuleInit();
    expect(await filesUnder(root)).toEqual([`1/${orphan}`, `1/${v1}`].sort());
  });

  // The mover never assumes the id 1: it reads InstanceSetting.defaultSpaceId for a file without a row.
  it('moves a file no attachment names into the folder of whichever space is the default one', async () => {
    const v1 = storedName('acta.pdf');
    await client.instanceSetting.update({ where: { key: 'defaultSpaceId' }, data: { value: 2 } });
    await writeFile(join(root, v1), 'pdf');

    await service.onModuleInit();

    expect(await filesUnder(root)).toEqual([`2/${v1}`]);
  });

  // The rows are read in every space (allSpaces): each file goes where the reads of its space look for it.
  it('moves the file of an attachment into the folder of the space of its row, whatever the default space is', async () => {
    const ofOne = storedName('acta.pdf');
    const ofTwo = storedName('informe.pdf');
    const rows = { 1: await attachmentRow(1, ofOne), 2: await attachmentRow(2, ofTwo) };
    await writeFile(join(root, ofOne), 'uno');
    await writeFile(join(root, ofTwo), 'dos');

    await service.onModuleInit();

    expect(await filesUnder(root)).toEqual([`1/${ofOne}`, `2/${ofTwo}`].sort());
    expect((await inSpace(2, () => service.find(rows[2].id))).path).toBe(join(spaceUploadDir(2), ofTwo));
    expect((await inSpace(1, () => service.find(rows[1].id))).path).toBe(join(spaceUploadDir(1), ofOne));
  });

  it('leaves at the root, when the default space names no space, only a file no attachment names', async () => {
    const v1 = storedName('acta.pdf');
    const orphan = storedName('sin fila.txt');
    const row = await attachmentRow(1, v1);
    await client.instanceSetting.update({ where: { key: 'defaultSpaceId' }, data: { value: 99 } });
    await writeFile(join(root, v1), 'pdf');
    await writeFile(join(root, orphan), 'txt');

    await service.onModuleInit();

    expect(await filesUnder(root)).toEqual([`1/${v1}`, orphan].sort());
    expect((await inSpace(1, () => service.find(row.id))).path).toBe(join(spaceUploadDir(1), v1));
  });

  it('keeps an upload in the folder of the space of the request, its rows in that space, and removes it from there', async () => {
    const file = await arrived('png');

    await inSpace(2, () => service.upload(cases[2], [file]));

    const row = await client.attachment.findUniqueOrThrow({ where: { storedName: file.filename } });
    expect(row).toMatchObject({ spaceId: 2, ticketId: cases[2] });
    expect(await filesUnder(root)).toEqual([`2/${file.filename}`]);
    expect((await inSpace(2, () => service.find(row.id))).path).toBe(join(spaceUploadDir(2), file.filename));
    // Another space does not see it, and cannot remove it: the same 404 as an attachment that is not there.
    await expect(inSpace(1, () => service.find(row.id))).rejects.toThrow(new NotFoundException('El adjunto no existe'));
    await expect(inSpace(1, () => service.remove(row.id))).rejects.toThrow(new NotFoundException('El adjunto no existe'));

    await inSpace(2, () => service.remove(row.id));

    expect(await filesUnder(root)).toEqual([]);
    expect(await client.attachment.count()).toBe(0);
  });

  // The foreign key of two columns (ticketId, spaceId): a row cannot join a case of another space,
  // and the files of the refused upload do not stay behind.
  it('refuses an upload to a case of another space, and leaves no file', async () => {
    const failure = await inSpace(2, async () => service.upload(cases[1], [await arrived('png')])).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(failure).toMatchObject({ code: 'P2003', meta: { constraint: 'Attachment_ticketId_spaceId_fkey' } });
    expect(await filesUnder(root)).toEqual([]);
    expect(await client.attachment.count()).toBe(0);
  });

  // The rows and the activity of the case in one transaction: when the second write fails, the first
  // is undone, and the files go too.
  it('writes no row when the activity of the case cannot be written', async () => {
    const before = await client.ticket.findUniqueOrThrow({ where: { id: cases[2] }, select: { lastActivityAt: true } });
    await client.$executeRaw`CREATE FUNCTION refuse_activity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'actividad rechazada'; END $$`;
    await client.$executeRaw`CREATE TRIGGER refuse_activity BEFORE UPDATE ON "Ticket" FOR EACH ROW EXECUTE FUNCTION refuse_activity()`;
    try {
      const failure = await inSpace(2, async () => service.upload(cases[2], [await arrived('png')])).catch((error: unknown) => error);

      expect(String(failure)).toContain('actividad rechazada');
      expect(await client.attachment.count()).toBe(0);
      expect(await filesUnder(root)).toEqual([]);
    } finally {
      await client.$executeRaw`DROP TRIGGER refuse_activity ON "Ticket"`;
      await client.$executeRaw`DROP FUNCTION refuse_activity()`;
    }
    expect(await client.ticket.findUniqueOrThrow({ where: { id: cases[2] }, select: { lastActivityAt: true } })).toEqual(before);
  });

  // Only a hand edit of the database writes such a name; the file it points at is never read nor removed.
  it('answers 404 for a stored name with "..", or an absolute path, and removes only its row', async () => {
    const target = storedName('fuera.pdf');
    await writeFile(join(outside, target), 'fuera');
    for (const stored of [`../${target}`, join(outside, target)]) {
      const row = await attachmentRow(1, stored);

      await expect(inSpace(1, () => service.find(row.id))).rejects.toThrow(new NotFoundException('El adjunto no existe'));
      await inSpace(1, () => service.remove(row.id));

      expect(await client.attachment.findUnique({ where: { id: row.id } })).toBeNull();
      expect(await readFile(join(outside, target), 'utf8')).toBe('fuera');
    }
  });
});
