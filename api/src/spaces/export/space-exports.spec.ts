import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConflictException, Logger } from '@nestjs/common';
import { fakeTenantPrisma, inSpace, spaceTable, storedSpace } from '../../common/testing';
import { exportsDir } from '../../tickets/attachment-files';
import { lockSuperadmins } from '../../users/admins';
import type { TenantPrisma } from '../tenant-prisma';
import type { ExportOptions, ExportedPackage, SpaceExporter } from './space-exporter';
import { READY_MS, SpaceExports } from './space-exports';
import type { ExportRequest } from './space-exports';

jest.mock('../../users/admins', () => ({ lockSuperadmins: jest.fn(() => Promise.resolve()) }));

const SESSION = { sub: 1, ver: 0 };
const PASSPHRASE = 'una frase larga de prueba';
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

describe('SpaceExports', () => {
  const saved = process.env.UPLOAD_DIR;
  let error: jest.SpyInstance;
  let started: { spaceId: number; options: ExportOptions }[];
  /** What each export does, instead of writing a package. */
  let work: (options: ExportOptions) => Promise<void>;
  let exports: SpaceExports;

  beforeAll(async () => (process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'soporte-exportar-'))));
  afterAll(async () => {
    await rm(process.env.UPLOAD_DIR!, { recursive: true, force: true });
    if (saved === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = saved;
  });
  beforeEach(() => {
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.mocked(lockSuperadmins).mockClear();
    started = [];
    work = () => Promise.resolve();
    const exporter = {
      export: async (spaceId: number, options: ExportOptions): Promise<ExportedPackage> => {
        started.push({ spaceId, options });
        await work(options);
        await mkdir(options.folder, { recursive: true });
        const path = join(options.folder, 'soporte-espacio-2.zip');
        await writeFile(path, 'el paquete');
        return { path, name: 'soporte-espacio-2.zip', bytes: 10, encrypted: !!options.passphrase, space: { id: spaceId, slug: 'espacio-2', name: 'Espacio 2' }, cases: 3, attachments: 2, missingFiles: 1 };
      },
    };
    const prisma = fakeTenantPrisma({ space: spaceTable(storedSpace(1), storedSpace(2), storedSpace(3, { status: 'IMPORTING' })) });
    exports = new SpaceExports(prisma as unknown as TenantPrisma, exporter as unknown as SpaceExporter);
  });
  afterEach(async () => {
    await exports.beforeApplicationShutdown();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** As a request of the console, which is in no space. */
  const start = (request: ExportRequest) => inSpace(null, () => exports.start(request, SESSION));

  /** Holds the export until the answer is called, or it is cancelled. */
  const held = (): (() => void) => {
    let go!: () => void;
    const wait = new Promise<void>((resolve) => (go = resolve));
    work = ({ signal }) => Promise.race([wait, new Promise<void>((_, reject) => signal!.addEventListener('abort', () => reject(new Error('cancelado')), { once: true }))]);
    return go;
  };

  it('prepares a package in the background, and gives its file', async () => {
    const go = held();
    const job = await start({ spaceId: 2, passphrase: PASSPHRASE, passwords: true });
    expect(job).toMatchObject({ state: 'preparing', space: { id: 2, slug: 'espacio-2', name: 'Espacio 2' }, encrypted: true, passwords: true, file: null, endedAt: null, expiresAt: null, error: null });
    expect(() => exports.file(job.id)).toThrow('todavía se está preparando');
    started[0].options.onProgress?.({ step: 'rows', done: 4, total: 9 });
    expect(exports.get(job.id).progress).toEqual({ step: 'rows', done: 4, total: 9 });
    go();
    await exports.settled();

    expect(exports.list()).toEqual([expect.objectContaining({ id: job.id, state: 'ready', progress: null, file: { name: 'soporte-espacio-2.zip', bytes: 10, cases: 3, attachments: 2, missingFiles: 1 } })]);
    expect(exports.file(job.id)).toEqual({ path: join(exportsDir(), job.id, 'soporte-espacio-2.zip'), name: 'soporte-espacio-2.zip', bytes: 10 });
    expect(started).toEqual([{ spaceId: 2, options: expect.objectContaining({ passphrase: PASSPHRASE, passwords: true, folder: join(exportsDir(), job.id) }) as ExportOptions }]);
    // Nothing of the job has the passphrase: it is what the console is shown.
    expect(JSON.stringify(exports.list())).not.toContain(PASSPHRASE);
  });

  it('asks again whether the superadmin still is one, in the transaction of the export', async () => {
    const tx = {} as Parameters<NonNullable<ExportOptions['authorize']>>[0];
    work = ({ authorize }) => authorize!(tx);
    await start({ spaceId: 2 });
    await exports.settled();
    expect(lockSuperadmins).toHaveBeenCalledWith(tx, SESSION);
  });

  it('refuses a weak passphrase, passwords in the clear, a space that is not there or is being imported, and a second one at a time', async () => {
    await expect(start({ spaceId: 2, passphrase: 'corta' })).rejects.toMatchObject({ status: 400 });
    await expect(start({ spaceId: 2, passwords: true })).rejects.toMatchObject({ status: 400 });
    await expect(start({ spaceId: 99 })).rejects.toMatchObject({ status: 404 });
    await expect(start({ spaceId: 3 })).rejects.toMatchObject({ status: 409 });
    held();
    await start({ spaceId: 2 });
    await expect(start({ spaceId: 1 })).rejects.toThrow('Ya se está preparando una exportación');
    expect(started).toHaveLength(1);
  });

  it('says why one failed, and keeps for the log what is not for who reads it', async () => {
    work = () => Promise.reject(new ConflictException('No hay espacio en el disco.'));
    const first = await start({ spaceId: 2 });
    await exports.settled();
    expect(exports.get(first.id)).toMatchObject({ state: 'failed', error: 'No hay espacio en el disco.', file: null });
    expect(() => exports.file(first.id)).toThrow('No hay espacio en el disco.');
    expect(error).not.toHaveBeenCalled();

    work = () => Promise.reject(new Error('relation "Ticket" of 10.0.0.5'));
    const second = await start({ spaceId: 2 });
    await exports.settled();
    expect(exports.get(second.id).error).toBe('No se pudo exportar el espacio. El registro del servidor dice por qué.');
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('cancels one, and takes its file away', async () => {
    held();
    const job = await start({ spaceId: 2 });
    await exports.remove(job.id);
    expect(started[0].options.signal?.aborted).toBe(true);
    expect(() => exports.get(job.id)).toThrow('ya no está');
    expect(error).not.toHaveBeenCalled();

    work = () => Promise.resolve();
    const other = await start({ spaceId: 2 });
    await exports.settled();
    const { path } = exports.file(other.id);
    await exports.remove(other.id);
    expect(await exists(path)).toBe(false);
  });

  // It left a package that nobody could take away, and a timer that ended the process an hour later.
  it('cancels one that is already done too', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    let go!: () => void;
    // As when it waits for its last transaction, which nothing stops.
    work = () => new Promise<void>((resolve) => (go = resolve));
    const job = await start({ spaceId: 2 });
    const removed = exports.remove(job.id);
    go();
    await removed;
    expect(await exists(join(exportsDir(), job.id))).toBe(false);
    expect(exports.list()).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
    expect(error).not.toHaveBeenCalled();
  });

  it('does not keep a package for ever, nor after a start', async () => {
    const job = await start({ spaceId: 2 });
    await exports.settled();
    expect(Date.parse(exports.get(job.id).expiresAt!) - Date.now()).toBeGreaterThan(READY_MS - 10_000);
    const { path } = exports.file(job.id);
    await exports.onApplicationBootstrap();
    expect(await exists(path)).toBe(false);

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const next = await start({ spaceId: 2 });
    await exports.settled();
    jest.advanceTimersByTime(READY_MS + 1);
    expect(() => exports.get(next.id)).toThrow('ya no está');
  });
});
