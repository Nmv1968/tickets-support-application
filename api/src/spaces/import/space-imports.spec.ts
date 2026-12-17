import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BadRequestException, Logger } from '@nestjs/common';
import { importsDir } from '../../tickets/attachment-files';
import { lockSuperadmins } from '../../users/admins';
import { PackageError } from '../package/package-format';
import type { ImportAnswers, ImportPlanner, ImportPreview } from './import-plan';
import type { ImportSource } from './import-source';
import type { OpenOptions, SourceOpener } from './source-opener';
import { ImportStopped } from './space-importer';
import type { ImportOptions, ImportResult, ImportWork, SpaceImporter } from './space-importer';
import { ANSWER_MS, LOOK_MS, SpaceImports } from './space-imports';
import type { ImportFile } from './space-imports';

jest.mock('../../users/admins', () => ({ ...jest.requireActual<object>('../../users/admins'), lockSuperadmins: jest.fn(() => Promise.resolve()) }));
jest.mock('./import-inspection', () => ({ inspect: jest.fn(() => Promise.resolve({})) }));

const SESSION = { sub: 1, ver: 0 };
const ANSWERS: ImportAnswers = { slug: 'nuevo', name: 'Nuevo', users: [], assistantSourceId: null };
const PREVIEW = { kind: 'package' } as ImportPreview;
const RESULT = { cases: 3 } as ImportResult;

describe('SpaceImports', () => {
  const saved = process.env.UPLOAD_DIR;
  let error: jest.SpyInstance;
  let imports: SpaceImports;
  let opened: { path: string; options: OpenOptions }[];
  let closed: number;
  let began: ImportOptions[];
  let open: (path: string, options: OpenOptions) => Promise<void>;
  let begin: () => Promise<void>;
  let preview: () => Promise<void>;
  let fill: (signal: AbortSignal) => Promise<void>;
  let recover: jest.Mock;
  let released: number;

  beforeAll(async () => (process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'soporte-adjuntos-'))));
  afterAll(async () => {
    await rm(process.env.UPLOAD_DIR!, { recursive: true, force: true });
    if (saved === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = saved;
  });
  beforeEach(() => {
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.mocked(lockSuperadmins).mockClear();
    opened = [];
    began = [];
    closed = released = 0;
    open = begin = fill = preview = () => Promise.resolve();
    recover = jest.fn(() => Promise.resolve(0));
    const opener = {
      open: async (path: string, options: OpenOptions) => {
        opened.push({ path, options });
        await open(path, options);
        return { facts: {}, close: () => Promise.resolve(void closed++) } as unknown as ImportSource;
      },
    };
    const importer = {
      recover,
      begin: async (options: ImportOptions) => {
        began.push(options);
        await begin();
        return {} as ImportWork;
      },
      fill: async () => {
        await fill(began.at(-1)!.signal!);
        return RESULT;
      },
    };
    const planner = { preview: () => preview().then(() => PREVIEW) };
    imports = new SpaceImports(opener as unknown as SourceOpener, planner as unknown as ImportPlanner, importer as unknown as SpaceImporter);
  });
  afterEach(async () => {
    await imports.beforeApplicationShutdown();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const file = (more: Partial<ImportFile> = {}): ImportFile => ({ kind: 'upload', name: 'paquete.zip', path: '/subidas/1', release: () => Promise.resolve(void released++), ...more });
  const ready = async () => {
    const job = imports.open(file());
    await imports.settled();
    expect(job.state).toBe('ready');
    return job;
  };
  /** Waits for the signal, and fails with what it was aborted with, as the importer does. */
  const untilStopped = (signal: AbortSignal) => new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }));

  /** Waits until `met`, for what goes on in the background and no promise tells of. */
  const until = async (met: () => boolean): Promise<void> => {
    while (!met()) await new Promise((resolve) => setTimeout(resolve, 5));
  };

  it('goes from the check of the file to a space, and lets go of the file at the end', async () => {
    const job = imports.open(file());
    expect(job).toMatchObject({ state: 'checking', source: { kind: 'upload', name: 'paquete.zip' }, preview: null, result: null, error: null, endedAt: null });
    expect(imports.current()).toBe(job);
    await imports.settled();
    expect(job).toMatchObject({ state: 'ready', progress: null, preview: PREVIEW });
    expect(opened).toEqual([{ path: '/subidas/1', options: expect.objectContaining({ onServer: false, workFolder: join(importsDir(), 'work', job.id) }) as OpenOptions }]);

    expect(await imports.start(job.id, ANSWERS, SESSION)).toBe(job);
    expect(job.state).toBe('importing');
    began[0].onProgress?.({ step: 'cases', done: 1, total: 3 });
    expect(imports.get(job.id).progress).toEqual({ step: 'cases', done: 1, total: 3 });
    expect([closed, released]).toEqual([0, 0]);
    await imports.settled();
    expect(job).toMatchObject({ state: 'done', progress: null, result: RESULT, error: null });
    expect(job.endedAt).not.toBeNull();
    expect([closed, released]).toEqual([1, 1]);
    // Of the file nothing is said but its name.
    expect(JSON.stringify(job)).not.toContain('/subidas/1');
  });

  it('asks again whether the superadmin still is one, in the transaction that makes the space', async () => {
    const job = await ready();
    await imports.start(job.id, ANSWERS, SESSION);
    const tx = {} as Parameters<NonNullable<ImportOptions['authorize']>>[0];
    await began[0].authorize?.(tx);
    expect(lockSuperadmins).toHaveBeenCalledWith(tx, SESSION);
    expect(began[0]).toMatchObject({ answers: ANSWERS, origin: 'console' });
  });

  it('waits for the passphrase of an encrypted file', async () => {
    open = (_, { passphrase }) => {
      if (!passphrase) throw new PackageError('Está cifrado.', 'PASSPHRASE_REQUIRED');
      if (passphrase !== 'la buena') throw new PackageError('No es esa.', 'PASSPHRASE_WRONG');
      return Promise.resolve();
    };
    const job = imports.open(file());
    await imports.settled();
    expect(job).toMatchObject({ state: 'locked', error: { message: 'Está cifrado.', code: 'PASSPHRASE_REQUIRED' } });
    await expect(imports.start(job.id, ANSWERS, SESSION)).rejects.toMatchObject({ status: 409 });
    imports.unlock(job.id, 'la mala');
    await imports.settled();
    expect(job).toMatchObject({ state: 'locked', error: { code: 'PASSPHRASE_WRONG' } });
    expect(released).toBe(0);
    imports.unlock(job.id, 'la buena');
    expect(job).toMatchObject({ state: 'checking', error: null });
    await imports.settled();
    expect(job.state).toBe('ready');
    expect(() => imports.unlock(job.id, 'otra')).toThrow('no espera una frase de paso');
    expect(JSON.stringify(job)).not.toContain('la buena');
  });

  it('says what is wrong with a file, and then another can be imported', async () => {
    open = () => Promise.reject(new PackageError('El paquete está dañado.'));
    const job = imports.open(file());
    await imports.settled();
    expect(job).toMatchObject({ state: 'failed', error: { message: 'El paquete está dañado.', code: null } });
    expect(released).toBe(1);
    expect(error).not.toHaveBeenCalled();

    open = () => Promise.reject(new Error('ENOENT /data/uploads/.imports/algo'));
    const next = imports.open(file());
    await imports.settled();
    expect(next.error?.message).toBe('No se pudo leer el archivo. El registro del servidor dice por qué.');
    expect(error).toHaveBeenCalledTimes(1);
    expect(() => imports.get(job.id)).toThrow('ya no está');
  });

  it('is one at a time', async () => {
    const job = imports.open(file());
    expect(() => imports.open(file())).toThrow(expect.objectContaining({ status: 409 }) as Error);
    await imports.settled();
    expect(() => imports.open(file())).toThrow(expect.objectContaining({ status: 409 }) as Error);
    await imports.start(job.id, ANSWERS, SESSION);
    await expect(imports.start(job.id, ANSWERS, SESSION)).rejects.toThrow('ya empezó');
    await imports.settled();
    expect(imports.open(file()).id).not.toBe(job.id);
  });

  it('waits for other answers when the first ones cannot be done', async () => {
    const job = await ready();
    begin = () => Promise.reject(new BadRequestException('Elige otro nombre.'));
    await expect(imports.start(job.id, ANSWERS, SESSION)).rejects.toThrow('Elige otro nombre.');
    expect(job.state).toBe('ready');
    expect(closed).toBe(0);
    begin = () => Promise.resolve();
    await imports.start(job.id, ANSWERS, SESSION);
    await imports.settled();
    expect(job.state).toBe('done');
  });

  it('says why one that had begun did not end', async () => {
    const job = await ready();
    fill = () => Promise.reject(new Error('connection reset'));
    await imports.start(job.id, ANSWERS, SESSION);
    await imports.settled();
    expect(job).toMatchObject({ state: 'failed', result: null, error: { message: 'No se pudo terminar la importación, y se deshizo. El registro del servidor dice por qué.', code: null } });
    expect([closed, released]).toEqual([1, 1]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('forgets one that is cancelled before it begins, and shows the end of one cancelled halfway', async () => {
    const first = await ready();
    await imports.remove(first.id);
    expect(imports.current()).toBeNull();
    expect([closed, released]).toEqual([1, 1]);

    const job = await ready();
    fill = untilStopped;
    await imports.start(job.id, ANSWERS, SESSION);
    await imports.remove(job.id);
    await imports.settled();
    expect(imports.current()).toMatchObject({ id: job.id, state: 'failed', error: { message: 'Se canceló la importación.', code: null } });
    expect(error).not.toHaveBeenCalled();
    await imports.remove(job.id);
    expect(imports.current()).toBeNull();
  });

  it('does not wait for the answers for ever', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const job = await ready();
    jest.advanceTimersByTime(ANSWER_MS + 1);
    expect(imports.current()).toBeNull();
    expect(() => imports.get(job.id)).toThrow('ya no está');
    await imports.settled();
  });

  it('undoes at the start what a stop left halfway, before any other import, and empties its folder', async () => {
    const left = join(importsDir(), 'work', 'de-antes');
    await mkdir(left, { recursive: true });
    await writeFile(join(left, 'filas'), 'x');
    await mkdir(join(importsDir(), 'uploads'), { recursive: true });
    let undone!: () => void;
    recover.mockReturnValue(new Promise((resolve) => (undone = () => resolve(1))));
    imports.onApplicationBootstrap();
    const job = imports.open(file());
    await until(() => recover.mock.calls.length > 0);
    expect(recover).toHaveBeenCalledWith({ console: true });
    expect([job.state, opened.length]).toEqual(['checking', 0]);
    undone();
    await imports.settled();
    expect(job.state).toBe('ready');
    // The uploads are of another service.
    expect(await readdir(importsDir())).toEqual(['uploads']);
  });

  it('undoes one of the command line that died before the preview, and before it makes its own space', async () => {
    const order: string[] = [];
    recover.mockImplementation((options: object) => Promise.resolve(order.push(JSON.stringify(options))));
    preview = () => Promise.resolve(void order.push('preview'));
    begin = () => Promise.resolve(void order.push('begin'));
    const job = await ready();
    await imports.start(job.id, ANSWERS, SESSION);
    await imports.settled();
    expect(order).toEqual(['{"console":false}', 'preview', '{"console":false}', 'begin']);

    // That it cannot be undone stops nobody here: `begin` says what there is.
    recover.mockRejectedValue(new Error('connection reset'));
    const next = await ready();
    await imports.start(next.id, ANSWERS, SESSION);
    await imports.settled();
    expect(next.state).toBe('done');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('No se pudo deshacer'), expect.anything());
  });

  // An import of the command line may die with the API already running: its space would be IMPORTING until the next start.
  it('goes on looking for the ones of the command line that die, but with one in progress', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout'] });
    imports.onApplicationBootstrap();
    await imports.settled();
    expect(recover.mock.calls).toEqual([[{ console: true }]]);
    jest.advanceTimersByTime(LOOK_MS);
    await imports.settled();
    expect(recover.mock.calls.slice(1)).toEqual([[{ console: false }]]);

    const job = await ready();
    recover.mockClear();
    jest.advanceTimersByTime(LOOK_MS);
    await imports.settled();
    expect(recover).not.toHaveBeenCalled();
    await imports.remove(job.id);
    await imports.beforeApplicationShutdown();
    jest.advanceTimersByTime(LOOK_MS);
    await imports.settled();
    expect(recover).not.toHaveBeenCalled();
  });

  it('tells the one in progress that the API stops, which leaves it for the next start', async () => {
    const job = await ready();
    let reason: unknown;
    let filling = false;
    fill = (signal) => {
      filling = true;
      return untilStopped(signal).catch((why: unknown) => Promise.reject((reason = why) as Error));
    };
    await imports.start(job.id, ANSWERS, SESSION);
    await until(() => filling);
    await imports.beforeApplicationShutdown();
    expect(reason).toBeInstanceOf(ImportStopped);
  });

  it('reads a file of the folder of the server as one that is there', async () => {
    imports.open(file({ kind: 'folder', name: 'respaldo', path: '/importar/respaldo', release: undefined }));
    await imports.settled();
    expect(opened[0].options.onServer).toBe(true);
  });
});
