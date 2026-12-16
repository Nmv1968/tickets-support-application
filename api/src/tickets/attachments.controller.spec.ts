import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import request from 'supertest';
import type { App } from 'supertest/types';
import { fakeTenantPrisma, inSpace, said, spaceGuard, spaceTable, startedApp, storedSpace } from '../common/testing';
import { MB } from '../common/uploads';
import { spaceContext } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { incomingDir, storedName } from './attachment-files';
import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';
import { TicketsService } from './tickets.service';
import { spaceUploadDir } from './upload-dir';

const NOW = new Date(2026, 10, 11, 10, 0, 0);

/** The space of the requests of these tests, unless one says otherwise: their files go to <root>/1. */
const SPACE = 1;

/**
 * The attachments folder of each test: a new empty one, given to the API as UPLOAD_DIR, inside a new
 * folder of its own (`outside`), where a test can look for what a name with ".." would reach.
 */
let root: string;
let outside: string;
const savedUploadDir = process.env.UPLOAD_DIR;
beforeEach(async () => {
  outside = await mkdtemp(join(tmpdir(), 'soporte-adjuntos-'));
  root = join(outside, 'adjuntos');
  await mkdir(root);
  process.env.UPLOAD_DIR = root;
});
afterEach(async () => {
  if (savedUploadDir === undefined) delete process.env.UPLOAD_DIR;
  else process.env.UPLOAD_DIR = savedUploadDir;
  await rm(outside, { recursive: true, force: true });
});

/** Every file under `folder`, as a path from it with "/" (`1/<name>` for a file of space 1), but those of uploads in progress. */
async function filesUnder(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter((path) => !path.startsWith('.incoming/'))
    .sort();
}

/**
 * The files in the folder of the attachments, wherever they are in it (`1/<name>`: in the folder of
 * space 1; a bare name: at the root, where v1 kept them), and those in the folder of the uploads in progress.
 */
async function onDisk(): Promise<{ stored: string[]; incoming: string[] }> {
  const incoming = await readdir(incomingDir()).catch(() => []);
  return { stored: await filesUnder(root), incoming };
}

/**
 * A fake database that holds case 7 and records what is written to it, and the context each write
 * ran in (`written`): whether inside a `tenantTransaction`, in which space.
 */
function database() {
  const written: (SpaceStore | undefined)[] = [];
  const write =
    <T>(answer: T) =>
    (): Promise<T> => {
      written.push(spaceContext.getStore());
      return Promise.resolve(answer);
    };
  return fakeTenantPrisma({
    written,
    attachment: { createMany: jest.fn<Promise<{ count: number }>, [unknown]>(write({ count: 1 })) },
    ticket: { update: jest.fn<Promise<object>, [unknown]>(write({})) },
    space: spaceTable(storedSpace(1), storedSpace(3)),
  });
}

describe('attachment upload', () => {
  /**
   * The controller and its service over the fake database, with case 7 in it, and `upload`, the
   * route called as a request of the space SPACE calls it, once JwtGuard filled its context.
   */
  const setup = () => {
    const db = database();
    const tickets = { get: jest.fn().mockResolvedValue({ id: 7 }) };
    const service = new AttachmentsService(db.client, tickets as unknown as TicketsService);
    const controller = new AttachmentsController(service);
    const upload = (id: number, files: Express.Multer.File[] | undefined) => inSpace(SPACE, () => controller.upload(id, files));
    return { db, tickets, service, upload };
  };
  /** A file as multer leaves it: written under its stored name in the folder of uploads in progress. */
  const arrived = async (originalname: string, content = 'x'): Promise<Express.Multer.File> => {
    await mkdir(incomingDir(), { recursive: true });
    const filename = storedName(originalname);
    const path = join(incomingDir(), filename);
    await writeFile(path, content);
    return { originalname, filename, path, mimetype: 'image/png', size: content.length } as Express.Multer.File;
  };

  beforeAll(() => jest.useFakeTimers({ now: NOW, doNotFake: ['setImmediate', 'nextTick'] }));
  afterAll(() => jest.useRealTimers());

  it('moves each file into the folder of the attachments and stores their rows with the activity of the case, in one transaction', async () => {
    const { db, upload } = setup();
    const files = [await arrived('error.PNG', 'uno'), await arrived('chat.png', 'dos')];

    await upload(7, files);

    const disk = await onDisk();
    expect(disk.incoming).toEqual([]);
    expect(disk.stored).toEqual(files.map((file) => `1/${file.filename}`).sort());
    expect(await readFile(join(root, '1', files[0].filename), 'utf8')).toBe('uno');
    expect(files[0].filename).toMatch(/^[0-9a-f-]{36}\.png$/);
    expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
    // Both writes inside it, in the space of the request.
    expect(db.written.map((store) => [store?.tx !== undefined, store?.spaceId])).toEqual([
      [true, SPACE],
      [true, SPACE],
    ]);
    expect(db.attachment.createMany).toHaveBeenCalledWith({
      data: [
        { ticketId: 7, spaceId: 1, filename: 'error.PNG', storedName: files[0].filename, mime: 'image/png', size: 3 },
        { ticketId: 7, spaceId: 1, filename: 'chat.png', storedName: files[1].filename, mime: 'image/png', size: 3 },
      ],
    });
    // Without this the case would still show as forgotten after someone attached evidence to it.
    expect(db.ticket.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { lastActivityAt: NOW } });
  });

  it('keeps the files and the rows of a request of another space in that space', async () => {
    const { db, service } = setup();
    const file = await arrived('error.png');

    await inSpace(3, () => new AttachmentsController(service).upload(7, [file]));

    expect((await onDisk()).stored).toEqual([`3/${file.filename}`]);
    expect(db.attachment.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ ticketId: 7, spaceId: 3 })] });
    expect(db.written.map((store) => store?.spaceId)).toEqual([3, 3]);
  });

  it('keeps the name the file had, sent in UTF-8 and read by multer as latin1', async () => {
    const { db, upload } = setup();

    await upload(7, [await arrived(Buffer.from('cotización ñandú.pdf', 'utf8').toString('latin1'))]);

    expect(db.attachment.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ filename: 'cotización ñandú.pdf' })] });
  });

  it('refuses an upload without files and leaves the case as it was', async () => {
    const { db, upload } = setup();

    await expect(upload(7, [])).rejects.toBeInstanceOf(BadRequestException);
    await expect(upload(7, undefined)).rejects.toBeInstanceOf(BadRequestException);

    expect(db.tenantTransaction).not.toHaveBeenCalled();
  });

  it('removes the files of a case that does not exist, and stores nothing', async () => {
    const { db, tickets, upload } = setup();
    tickets.get.mockRejectedValue(new NotFoundException('El caso no existe'));

    await expect(upload(7, [await arrived('error.png'), await arrived('chat.png')])).rejects.toThrow('El caso no existe');

    expect(await onDisk()).toEqual({ stored: [], incoming: [] });
    expect(db.tenantTransaction).not.toHaveBeenCalled();
  });

  // Before, each file was written and then its row, one by one: a failure left files nobody
  // could see or delete, and part of the upload on the case.
  it('removes the files when their rows cannot be written, those already moved into place included', async () => {
    const { db, upload } = setup();
    db.tenantTransaction.mockRejectedValue(new Error('connection lost'));

    await expect(upload(7, [await arrived('error.png'), await arrived('chat.png')])).rejects.toThrow('connection lost');

    expect(await onDisk()).toEqual({ stored: [], incoming: [] });
  });

  it('removes them too when a file cannot be moved, and stores no row', async () => {
    const { db, upload } = setup();
    const files = [await arrived('error.png'), await arrived('chat.png')];
    await rm(files[1].path);

    await expect(upload(7, files)).rejects.toThrow(/ENOENT/);

    expect(await onDisk()).toEqual({ stored: [], incoming: [] });
    expect(db.tenantTransaction).not.toHaveBeenCalled();
  });

  // A space comes only from the context of the request: without one, nothing is moved nor written.
  it('refuses an upload outside the context of a request, and leaves no file', async () => {
    const { db, service } = setup();

    await expect(new AttachmentsController(service).upload(7, [await arrived('error.png')])).rejects.toThrow('currentSpaceId() necesita el contexto de un espacio');

    expect(await onDisk()).toEqual({ stored: [], incoming: [] });
    expect(db.tenantTransaction).not.toHaveBeenCalled();
  });

  it('empties the folder of uploads in progress when the API starts, and leaves the attachments', async () => {
    const { service } = setup();
    await arrived('a medias.png');
    await writeFile(join(root, 'adjunto.png'), 'x');

    await service.onModuleInit();

    expect(await onDisk()).toEqual({ stored: ['adjunto.png'], incoming: [] });
    await expect(service.onModuleInit()).resolves.toBeUndefined();
  });
});

/** An attachment someone else removed while the case was on screen: the web shows the message of the 404. */
describe('an attachment that does not exist', () => {
  const setup = () => {
    const db = { attachment: { findUnique: jest.fn().mockResolvedValue(null), delete: jest.fn() } };
    return { db, controller: new AttachmentsController(new AttachmentsService(fakeTenantPrisma(db).client, {} as TicketsService)) };
  };

  it('answers its download with a 404 in Spanish', async () => {
    await expect(setup().controller.download(5, {} as never)).rejects.toThrow(new NotFoundException('El adjunto no existe'));
  });

  it('answers its removal with a 404 in Spanish, and deletes nothing', async () => {
    const { db, controller } = setup();

    await expect(controller.remove(5)).rejects.toThrow(new NotFoundException('El adjunto no existe'));
    expect(db.attachment.delete).not.toHaveBeenCalled();
  });
});

/** Everything a stream gives, as text. */
async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The files of the attachments as phase 1B keeps them (docs/multi-tenant.md 3.8): in the folder of
 * their space, UPLOAD_DIR/<spaceId>/<storedName>, and at the root while v1 left them there.
 */
describe('the file of an attachment, in the folder of its space', () => {
  const NAME = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0.pdf';
  /** A database with attachment 5, of the space `spaceId`, stored as `stored`. */
  const setup = (stored = NAME, spaceId = 1) => {
    const row = { id: 5, ticketId: 7, spaceId, filename: 'factura.pdf', storedName: stored, mime: 'application/pdf', size: 3, createdAt: NOW };
    const db = { attachment: { findUnique: jest.fn().mockResolvedValue(row), delete: jest.fn().mockResolvedValue(row) } };
    const controller = new AttachmentsController(new AttachmentsService(fakeTenantPrisma(db).client, {} as TicketsService));
    return { db, controller, res: { set: jest.fn() } };
  };
  const put = async (path: string, content: string): Promise<void> => {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, content);
  };

  it('downloads it from the folder of its space', async () => {
    const { controller, res } = setup(NAME, 3);
    await put(join(root, '3', NAME), 'pdf');

    expect(await readAll((await controller.download(5, res as never)).getStream())).toBe('pdf');
    expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ 'Content-Type': 'application/pdf' }));
  });

  // The mover left it at the root: it found no default space, or a different file under its name.
  it('downloads it from the root, where v1 kept it, while it is not in the folder of its space', async () => {
    const { controller, res } = setup();
    await put(join(root, NAME), 'v1');

    expect(await readAll((await controller.download(5, res as never)).getStream())).toBe('v1');

    // The one of the folder of its space wins.
    await put(join(root, '1', NAME), 'v2');
    expect(await readAll((await controller.download(5, res as never)).getStream())).toBe('v2');
  });

  it('removes its file wherever it is, and no other', async () => {
    const { db, controller } = setup();
    const other = '11111111-2222-4333-8444-555555555555.pdf';
    await put(join(root, '1', NAME), 'v2');
    await put(join(root, NAME), 'v1');
    await put(join(root, '1', other), 'otro');

    await controller.remove(5);

    expect(db.attachment.delete).toHaveBeenCalledWith({ where: { id: 5 } });
    expect(await onDisk()).toEqual({ stored: [`1/${other}`], incoming: [] });
  });

  // Only a hand edit of the database can leave such a name. A file outside the folders of the
  // attachments, which it names, is never read nor removed.
  it.each([
    ['a way out of the folder', () => `../${NAME}`],
    ['a way out of the folder, with backslashes', () => `..\\${NAME}`],
    ['a path inside the folder, not a name', () => `1/${NAME}`],
    ['an absolute path', () => join(outside, NAME)],
    ['two dots', () => '..'],
    ['a name of its own', () => 'factura.pdf'],
  ])('refuses a stored name that is %s: 404 for its download, and its removal removes only the row', async (_case, stored) => {
    const { db, controller, res } = setup(stored());
    for (const path of [join(outside, NAME), join(root, '1', NAME), join(root, 'factura.pdf')]) await put(path, 'no');
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(controller.download(5, res as never)).rejects.toThrow(new NotFoundException('El adjunto no existe'));
    expect(res.set).not.toHaveBeenCalled();
    // The operator learns why: the name in the database is not one of a file.
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(`El adjunto 5 no se puede descargar: ${JSON.stringify(stored())} no es el nombre`));
    logged.mockRestore();

    await controller.remove(5);

    expect(db.attachment.delete).toHaveBeenCalledWith({ where: { id: 5 } });
    expect(await readFile(join(outside, NAME), 'utf8')).toBe('no');
    expect(await onDisk()).toEqual({ stored: [`1/${NAME}`, 'factura.pdf'], incoming: [] });
  });
});

/** The mover, as the API starts: the files v1 left at the root go into the folder of their space, the default one for v1. */
describe('the attachments of v1, as the API starts', () => {
  const V1 = ['0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0.png', '11111111-2222-4333-8444-555555555555', '22222222-3333-4444-8555-666666666666.'];
  /**
   * The service over a database whose default space is `defaultSpace` (null: none), and whose
   * attachments are `rows`, by stored name. The reads of the rows keep the context they ran in.
   */
  const setup = (defaultSpace: number | null = 4, rows: { storedName: string; spaceId: number }[] = []) => {
    const contexts: (SpaceStore | undefined)[] = [];
    const db = {
      instanceSetting: { findUnique: jest.fn().mockResolvedValue(defaultSpace === null ? null : { key: 'defaultSpaceId', value: defaultSpace }) },
      space: { findFirst: jest.fn().mockResolvedValue(defaultSpace === null ? null : { id: defaultSpace }) },
      attachment: {
        findMany: jest.fn(({ where }: { where: { storedName: { in: string[] } } }) => {
          contexts.push(spaceContext.getStore());
          return Promise.resolve(rows.filter((row) => where.storedName.in.includes(row.storedName)));
        }),
      },
    };
    return { db, contexts, service: new AttachmentsService(fakeTenantPrisma(db).client, {} as TicketsService) };
  };
  const leftByV1 = async (): Promise<void> => {
    for (const [index, name] of V1.entries()) await writeFile(join(root, name), `adjunto ${index}`);
  };
  /** What the mover tells the log, by level. */
  let logged: Record<'log' | 'warn' | 'error', jest.SpyInstance>;
  beforeEach(() => {
    logged = {
      log: jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      warn: jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
      error: jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
    };
  });
  afterEach(() => jest.restoreAllMocks());

  it('moves them into the folder of the space of their attachments, with their bytes, and leaves what is no attachment', async () => {
    const { db, contexts, service } = setup(4, V1.map((storedName) => ({ storedName, spaceId: 4 })));
    await leftByV1();
    await writeFile(join(root, 'LEEME.txt'), 'notas');
    await mkdir(join(root, 'lost+found'));

    await service.onModuleInit();

    expect(await onDisk()).toEqual({ stored: [...V1.map((name) => `4/${name}`), 'LEEME.txt'].sort(), incoming: [] });
    for (const [index, name] of V1.entries()) expect(await readFile(join(spaceUploadDir(4), name), 'utf8')).toBe(`adjunto ${index}`);
    // The rows of the files of the root, read in every space at once and nothing more: the default space is needed by no file.
    expect(db.attachment.findMany).toHaveBeenCalledWith({ where: { storedName: { in: [...V1].sort() } }, select: { storedName: true, spaceId: true } });
    expect(contexts.map((store) => ({ allSpaces: store?.allSpaces, spaceId: store?.spaceId }))).toEqual([{ allSpaces: true, spaceId: null }]);
    expect(db.instanceSetting.findUnique).not.toHaveBeenCalled();
    expect(logged.log).toHaveBeenCalledWith(`Adjuntos de la versión anterior: 3 pasaron de la raíz de la carpeta de adjuntos a ${spaceUploadDir(4)}.`);
    expect(logged.warn).not.toHaveBeenCalled();
    expect(logged.error).not.toHaveBeenCalled();
  });

  // A file whose row went away, or never was: with the rest of v1, in the default space.
  it('moves a file no attachment names into the folder of the default space', async () => {
    const { db, service } = setup(4);
    await leftByV1();

    await service.onModuleInit();

    expect(await onDisk()).toEqual({ stored: V1.map((name) => `4/${name}`).sort(), incoming: [] });
    expect(db.instanceSetting.findUnique).toHaveBeenCalledTimes(1);
    expect(logged.warn).not.toHaveBeenCalled();
  });

  // The space of a file is the one of its row, whatever the default space is.
  it('moves each file into the folder of its own space, one line of the log per space', async () => {
    const { service } = setup(4, [
      { storedName: V1[0], spaceId: 2 },
      { storedName: V1[1], spaceId: 5 },
    ]);
    await leftByV1();

    await service.onModuleInit();

    expect(await onDisk()).toEqual({ stored: [`2/${V1[0]}`, `4/${V1[2]}`, `5/${V1[1]}`].sort(), incoming: [] });
    expect(logged.log.mock.calls).toEqual([2, 4, 5].map((spaceId) => [`Adjuntos de la versión anterior: 1 pasaron de la raíz de la carpeta de adjuntos a ${spaceUploadDir(spaceId)}.`]));
  });

  // Every start runs it: once the files are in place, it does nothing, and reads no database.
  it('does nothing on the next start, nor on a start without files at the root', async () => {
    const { db, service } = setup(4);
    await leftByV1();
    await service.onModuleInit();
    const after = await onDisk();
    db.instanceSetting.findUnique.mockClear();
    db.attachment.findMany.mockClear();

    await service.onModuleInit();

    expect(await onDisk()).toEqual(after);
    expect(db.instanceSetting.findUnique).not.toHaveBeenCalled();
    expect(db.attachment.findMany).not.toHaveBeenCalled();
    expect(logged.log).toHaveBeenCalledTimes(1);
  });

  // A start cut short by a crash, or a restore with both copies: nothing is lost, nothing kept twice.
  it('takes a file already in the folder of the space, the same, as moved; and keeps both of a name that holds different files', async () => {
    const { service } = setup(4);
    await leftByV1();
    await mkdir(spaceUploadDir(4));
    await link(join(root, V1[0]), join(spaceUploadDir(4), V1[0]));
    await writeFile(join(spaceUploadDir(4), V1[1]), 'adjunto 1');
    await writeFile(join(spaceUploadDir(4), V1[2]), 'otro archivo');

    await service.onModuleInit();

    expect(await onDisk()).toEqual({ stored: [V1[2], ...V1.map((name) => `4/${name}`)].sort(), incoming: [] });
    expect(await readFile(join(root, V1[2]), 'utf8')).toBe('adjunto 2');
    expect(await readFile(join(spaceUploadDir(4), V1[2]), 'utf8')).toBe('otro archivo');
    expect(logged.log).toHaveBeenCalledWith(
      `Adjuntos de la versión anterior: 0 pasaron de la raíz de la carpeta de adjuntos a ${spaceUploadDir(4)}, y se borraron de la raíz 2 copia(s) que ya estaban en esa carpeta.`,
    );
    expect(logged.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `1 archivo(s) se quedaron en la raíz de la carpeta de adjuntos porque ${spaceUploadDir(4)} ya tiene otro distinto con el mismo nombre: ${V1[2]}.`,
      ),
    );
  });

  // A file that has a row still goes to the space of its row.
  it('leaves at the root, without a default space, only the files no attachment names', async () => {
    const { db, service } = setup(null, [{ storedName: V1[0], spaceId: 2 }]);
    await leftByV1();

    await service.onModuleInit();

    expect(await onDisk()).toEqual({ stored: [`2/${V1[0]}`, V1[1], V1[2]].sort(), incoming: [] });
    expect(db.instanceSetting.findUnique).toHaveBeenCalledTimes(1);
    expect(logged.warn).toHaveBeenCalledWith(
      expect.stringContaining(`Hay 2 archivo(s) de la versión anterior en la raíz de la carpeta de adjuntos (${root}) que ningún adjunto nombra`),
    );
  });
});

/**
 * The route as the API serves it, multer included: the files go to disk as they arrive, and a
 * request that is refused, by a limit or by a pipe, leaves nothing behind. Every request is one of
 * the space SPACE (`spaceGuard`, in place of JwtGuard), unless a test starts its own application.
 */
describe('attachment upload through multer', () => {
  let app: INestApplication<App>;
  let db: ReturnType<typeof database>;
  const tickets = { get: jest.fn().mockResolvedValue({ id: 7, attachments: [] }) };

  /** The route over `db`, for the requests of the space `spaceId`. */
  async function appIn(spaceId: number): Promise<INestApplication<App>> {
    const moduleRef = await Test.createTestingModule({
      controllers: [AttachmentsController],
      providers: [
        AttachmentsService,
        { provide: TenantPrisma, useValue: db.client },
        { provide: TicketsService, useValue: tickets },
        { provide: APP_GUARD, useValue: spaceGuard(spaceId) },
      ],
    }).compile();
    return startedApp(moduleRef);
  }

  beforeEach(async () => {
    db = database();
    app = await appIn(SPACE);
  });
  afterEach(() => app.close());

  const upload = (id: number | string = 7) => request(app.getHttpServer()).post(`/api/tickets/${id}/attachments`);
  /** Nest removes the files of a request a pipe refused once the answer is out: shortly after it arrives here. */
  const settled = async (): Promise<{ stored: string[]; incoming: string[] }> => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const disk = await onDisk();
      if (!disk.incoming.length) return disk;
      await new Promise((done) => setTimeout(done, 20));
    }
    return onDisk();
  };

  it('writes the files to disk as they arrive and moves them into place', async () => {
    const answer = await upload()
      .attach('files', Buffer.from('uno'), { filename: 'error.png', contentType: 'image/png' })
      .attach('files', Buffer.alloc(MB, 'b'), { filename: 'registro.txt', contentType: 'text/plain' });

    expect(answer.status).toBe(201);
    const [rows] = db.attachment.createMany.mock.calls[0] as [{ data: { storedName: string; mime: string; size: number }[] }];
    expect(rows.data.map(({ mime, size }) => ({ mime, size }))).toEqual([
      { mime: 'image/png', size: 3 },
      { mime: 'text/plain', size: MB },
    ]);
    const disk = await onDisk();
    expect(disk.incoming).toEqual([]);
    expect(disk.stored).toEqual(rows.data.map((row) => `1/${row.storedName}`).sort());
    expect((await readFile(join(root, '1', rows.data[1].storedName))).length).toBe(MB);
  });

  // After multer the request is in its context again (docs/multi-tenant.md 3.1, spike S5): the files,
  // the rows and the transaction are the ones of its space.
  it('keeps the upload of a request of another space in that space, after multer', async () => {
    await app.close();
    app = await appIn(3);

    expect((await upload().attach('files', Buffer.alloc(512 * 1024, 'c'), 'grande.bin')).status).toBe(201);

    const [rows] = db.attachment.createMany.mock.calls[0] as [{ data: { storedName: string; spaceId: number }[] }];
    expect(rows.data.map((row) => row.spaceId)).toEqual([3]);
    expect((await onDisk()).stored).toEqual([`3/${rows.data[0].storedName}`]);
    expect(db.written.map((store) => [store?.tx !== undefined, store?.spaceId])).toEqual([
      [true, 3],
      [true, 3],
    ]);
  });

  it('refuses a file over 15 MB in Spanish and leaves nothing on disk, not even the files before it', async () => {
    const answer = await upload()
      .attach('files', Buffer.from('uno'), 'error.png')
      .attach('files', Buffer.alloc(15 * MB + 1), 'video.mp4');

    expect(answer.status).toBe(413);
    expect(said(answer)).toBe('Cada archivo puede pesar hasta 15 MB.');
    expect(await settled()).toEqual({ stored: [], incoming: [] });
    expect(db.tenantTransaction).not.toHaveBeenCalled();
  });

  it('takes a file of exactly 15 MB', async () => {
    await upload().attach('files', Buffer.alloc(15 * MB), 'video.mp4').expect(201);

    expect((await onDisk()).stored).toHaveLength(1);
  });

  it('refuses more than 10 files in Spanish, and a field of text longer than the form admits', async () => {
    const eleven = upload();
    for (let index = 0; index < 11; index++) void eleven.attach('files', Buffer.from('x'), `foto${index}.png`);
    const tooMany = await eleven;
    expect(tooMany.status).toBe(400);
    expect(said(tooMany)).toBe('Se pueden enviar hasta 10 archivos a la vez.');

    const longField = await upload().field('nota', 'x'.repeat(2000)).attach('files', Buffer.from('x'), 'foto.png');
    expect(longField.status).toBe(400);
    expect(said(longField)).toBe('Los campos de texto que acompañan a los archivos superan lo que se admite.');

    expect(await settled()).toEqual({ stored: [], incoming: [] });
    expect(db.tenantTransaction).not.toHaveBeenCalled();
  });

  it('leaves nothing on disk when the id of the case is refused before the upload is handled', async () => {
    const answer = await upload('abc').attach('files', Buffer.from('uno'), 'error.png');

    expect(answer.status).toBe(400);
    expect(await settled()).toEqual({ stored: [], incoming: [] });
    expect(db.tenantTransaction).not.toHaveBeenCalled();
  });

  it('refuses a form cut short in Spanish, and leaves nothing on disk', async () => {
    const answer = await upload()
      .set('Content-Type', 'multipart/form-data; boundary=limite')
      .send('--limite\r\nContent-Disposition: form-data; name="files"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nmedio archivo');

    expect(answer.status).toBe(400);
    expect(said(answer)).toBe('Los archivos llegaron incompletos o mal formados. Vuelve a enviarlos.');
    expect(await settled()).toEqual({ stored: [], incoming: [] });
  });
});
