import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Logger } from '@nestjs/common';
import { importsDir } from '../../tickets/attachment-files';
import { sha256 } from '../package/testing';
import { IDLE_MS, ImportUploads, MAX_UPLOADS, MAX_UPLOAD_BYTES, PART_BYTES, UPLOAD_MS, uploadsDir } from './import-uploads';
import type { ImportFile } from './space-imports';

// The room of the disk, which a test cannot change.
jest.mock('node:fs/promises', () => ({ __esModule: true, ...jest.requireActual<typeof fs>('node:fs/promises') }));

/** Two whole parts and a little of a third, which begin as a ZIP does. */
const CONTENT = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), randomBytes(2 * PART_BYTES + 96)]);
const partOf = (content: Buffer, part: number): Buffer => content.subarray((part - 1) * PART_BYTES, part * PART_BYTES);

describe('ImportUploads', () => {
  const saved = process.env.UPLOAD_DIR;
  let uploads: ImportUploads;

  beforeAll(async () => (process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'soporte-subidas-'))));
  afterAll(async () => {
    await rm(process.env.UPLOAD_DIR!, { recursive: true, force: true });
    if (saved === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = saved;
  });
  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    uploads = new ImportUploads();
    await uploads.onModuleInit();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const write = (id: string, part: number, content: Buffer = partOf(CONTENT, part), more: { bytes?: number | null; sha256?: string } = {}) =>
    uploads.write(id, part, { body: Readable.from([content]), bytes: content.length, ...more });
  const refused = (status: number, message?: string) => expect.objectContaining({ status, ...(message && { message: expect.stringContaining(message) as string }) }) as Error;
  const files = () => readdir(uploadsDir()).catch(() => []);
  const whole = async (name = 'paquete.zip') => {
    const { id } = await uploads.begin(name, 10);
    await write(id, 1, Buffer.from('PK\x03\x04sesis.', 'latin1'));
    return id;
  };

  it('puts the file together from its parts, in any order, and goes on with the ones that are missing', async () => {
    const { id, expiresAt, ...begun } = await uploads.begin('paquete.zip', CONTENT.length);
    expect(begun).toEqual({ name: 'paquete.zip', size: CONTENT.length, partSize: PART_BYTES, received: [] });
    expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(UPLOAD_MS - 60_000);

    await write(id, 3);
    await write(id, 1);
    expect(uploads.get(id).received).toEqual([1, 3]);
    expect(() => uploads.use(id, (file) => file)).toThrow(refused(409, 'todavía no se subió entero'));

    // One whose answer was lost comes again.
    await write(id, 3, undefined, { sha256: sha256(partOf(CONTENT, 3)).toUpperCase() });
    await write(id, 2);
    expect(uploads.get(id).received).toEqual([1, 2, 3]);
    const file = uploads.use(id, (given) => given);
    expect(file).toMatchObject({ kind: 'upload', name: 'paquete.zip' });
    expect((await readFile(file.path)).equals(CONTENT)).toBe(true);
    // In a folder that is of no space: neither the backups nor the purge look at it.
    expect(file.path).toBe(join(importsDir(), 'uploads', id));
  });

  it('takes nothing of a part that is not what it should be', async () => {
    const { id } = await uploads.begin('paquete.zip', CONTENT.length);
    await write(id, 1);
    const cut = Readable.from(
      (function* () {
        yield partOf(CONTENT, 2).subarray(0, 1000);
        throw new Error('aborted');
      })(),
    );

    for (const [sent, message] of [
      [() => write(id, 0, Buffer.alloc(PART_BYTES)), 'no tiene esa parte'],
      [() => write(id, 4, Buffer.alloc(PART_BYTES)), 'no tiene esa parte'],
      [() => write(id, NaN, Buffer.alloc(PART_BYTES)), 'no tiene esa parte'],
      [() => write(id, 2, Buffer.alloc(PART_BYTES - 1)), `debe tener ${PART_BYTES} bytes`],
      [() => write(id, 3, Buffer.alloc(PART_BYTES)), 'debe tener 100 bytes'],
      // A request that does not say its size could go on for ever.
      [() => write(id, 2, undefined, { bytes: null }), `debe tener ${PART_BYTES} bytes`],
      [() => write(id, 2, Buffer.alloc(1000), { bytes: PART_BYTES }), 'llegó incompleta'],
      [() => uploads.write(id, 2, { body: cut, bytes: PART_BYTES }), 'llegó incompleta'],
      [() => write(id, 2, undefined, { sha256: sha256('otra cosa') }), 'llegó dañada'],
      [() => write(id, 2, undefined, { sha256: 'no es uno' }), '64 dígitos hexadecimales'],
      // One that was there stays as it was.
      [() => write(id, 1, randomBytes(PART_BYTES), { sha256: sha256('otra cosa') }), 'llegó dañada'],
    ] as const) {
      await expect(sent()).rejects.toEqual(refused(400, message));
    }
    expect(uploads.get(id).received).toEqual([1]);
    expect((await readFile(join(uploadsDir(), id))).equals(partOf(CONTENT, 1))).toBe(true);
  });

  it('says with the first part that a file cannot be imported, and takes it away', async () => {
    const { id } = await uploads.begin('fotos.rar', CONTENT.length);
    await expect(write(id, 1, Buffer.alloc(PART_BYTES, 'Rar!'))).rejects.toEqual(refused(422, 'no es un paquete de Soporte ni un respaldo'));
    expect(() => uploads.get(id)).toThrow(refused(404));
    expect(await files()).toEqual([]);

    // A backup of v1, and an encrypted package.
    for (const start of ['PGDMP', 'SOPORTE-CIFRADO']) {
      const { id: other } = await uploads.begin('otro', 100);
      await write(other, 1, Buffer.concat([Buffer.from(start)], 100));
      await uploads.remove(other);
    }
  });

  it('is of the import that reads it until that one lets go', async () => {
    const id = await whole();
    // Another import is in progress: the file waits.
    expect(() =>
      uploads.use(id, () => {
        throw new Error('hay otra');
      }),
    ).toThrow('hay otra');

    const { release } = uploads.use(id, (file): ImportFile => file);
    expect(() => uploads.use(id, (file) => file)).toThrow(refused(409, 'ya se está importando'));
    await expect(write(id, 1, Buffer.alloc(10))).rejects.toEqual(refused(409));
    await expect(uploads.remove(id)).rejects.toEqual(refused(409));
    expect(await files()).toEqual([id]);

    await release!();
    expect(await files()).toEqual([]);
    expect(() => uploads.get(id)).toThrow(refused(404, 'Súbelo otra vez'));
  });

  it('goes when it is cancelled, also with a part on its way', async () => {
    const { id } = await uploads.begin('paquete.zip', CONTENT.length);
    const body = new Readable({ read() {} });
    const late = uploads.write(id, 2, { body, bytes: PART_BYTES });
    await uploads.remove(id);
    body.push(partOf(CONTENT, 2));
    body.push(null);
    await expect(late).rejects.toEqual(refused(404));
    expect(await files()).toEqual([]);
    for (const other of [id, '../../1', '']) await expect(uploads.remove(other)).rejects.toEqual(refused(404));
  });

  it('goes a day after its last part, and with the next start', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const { id } = await uploads.begin('paquete.zip', CONTENT.length);
    await jest.advanceTimersByTimeAsync(UPLOAD_MS - 1000);
    await write(id, 2);
    await jest.advanceTimersByTimeAsync(UPLOAD_MS - 1000);
    expect(uploads.get(id).received).toEqual([2]);
    await jest.advanceTimersByTimeAsync(1000);
    expect(() => uploads.get(id)).toThrow(refused(404));
    jest.useRealTimers();
    while ((await files()).length) await new Promise((resolve) => setTimeout(resolve, 5));

    // What an API that ended left, and the work of an import, which is not its own.
    await writeFile(join(uploadsDir(), 'de-antes'), 'algo');
    await mkdir(join(importsDir(), 'work'), { recursive: true });
    await new ImportUploads().onModuleInit();
    expect(await readdir(importsDir())).toEqual(['work']);
  });

  it('has a limit of size, of how many there are and of the disk', async () => {
    await expect(uploads.begin('enorme.zip', MAX_UPLOAD_BYTES + 1)).rejects.toEqual(refused(413, 'más de 20 GB'));

    const statfs = jest.spyOn(fs, 'statfs');
    const free = (bytes: number) => statfs.mockResolvedValue({ bavail: bytes, bsize: 1 } as Awaited<ReturnType<typeof fs.statfs>>);
    const MB = 1024 * 1024;
    free(1200 * MB);
    const { id } = await uploads.begin('grande.zip', 800 * MB);
    // The room that the one before still has to fill is not free.
    await expect(uploads.begin('otro.zip', 300 * MB)).rejects.toEqual(refused(409, 'No hay sitio en el disco del servidor para ese archivo'));
    await uploads.remove(id);
    expect(await files()).toEqual([]);
    statfs.mockRestore();

    const now = jest.spyOn(Date, 'now');
    const start = Date.now();
    const ids: string[] = [];
    for (let minute = 0; minute < MAX_UPLOADS; minute++) {
      now.mockReturnValue(start + minute * 60_000);
      ids.push(await whole(`${minute}.zip`));
    }
    await expect(uploads.begin('uno-mas.zip', 10)).rejects.toEqual(refused(409, `Ya hay ${MAX_UPLOADS} archivos`));
    // The first one is being read; the second one, nobody went on with it.
    uploads.use(ids[0], (file) => file);
    now.mockReturnValue(start + 60_000 + IDLE_MS);
    const { id: last } = await uploads.begin('uno-mas.zip', 10);
    expect((await files()).sort()).toEqual([ids[0], ids[2], last].sort());
  });

  it('says when the server cannot write it, and the part can be sent again', async () => {
    const { id } = await uploads.begin('paquete.zip', CONTENT.length);
    jest.spyOn(fs, 'open').mockRejectedValueOnce(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    await expect(write(id, 2)).rejects.toEqual(refused(409, 'El disco del servidor se llenó'));
    expect(uploads.get(id).received).toEqual([]);
    await write(id, 2);
    expect(uploads.get(id).received).toEqual([2]);
  });
});
