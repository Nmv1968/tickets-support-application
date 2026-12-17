import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fakeTenantPrisma, inSpace } from '../common/testing';
import { spaceContext } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { storedName } from './attachment-files';
import {
  StoredNameError,
  flatFilePath,
  flatStoredNames,
  isStoredName,
  locateStoredFile,
  relocateFlatFiles,
  removeStoredFiles,
  spaceFolders,
  spaceUploadDir,
  storedFilePath,
  storedNameSpaces,
} from './upload-dir';

const UUID = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';

/** The folder of the attachments of each test (UPLOAD_DIR), inside a folder of its own (`outside`). */
let outside: string;
let root: string;
const savedUploadDir = process.env.UPLOAD_DIR;
beforeEach(async () => {
  outside = await mkdtemp(join(tmpdir(), 'soporte-carpetas-'));
  root = join(outside, 'adjuntos');
  await mkdir(root);
  process.env.UPLOAD_DIR = root;
});
afterEach(async () => {
  if (savedUploadDir === undefined) delete process.env.UPLOAD_DIR;
  else process.env.UPLOAD_DIR = savedUploadDir;
  await rm(outside, { recursive: true, force: true });
});

/** The names in `folder`, files and folders, sorted. */
const namesIn = async (folder: string): Promise<string[]> => (await readdir(folder)).sort();

describe('the names of the stored files', () => {
  // storedName() keeps the extension of the original when it is plain: lowercase letters and digits,
  // possibly only the dot, or none.
  it('accepts every name storedName() gives, and the dup- names of the migration of 2026-11-14', () => {
    const names = ['foto.PNG', 'sin extensión', 'termina en punto.', 'acta.tar.gz', 'raro.ÑÁ€', `largo.${'a'.repeat(300)}`, '.oculto', 'informe.PDF '].map(storedName);
    expect(names).toContain(`${names[4].slice(0, 36)}.`);
    // A folder takes names of 255 bytes: an extension that long is left out.
    expect(names[5]).toHaveLength(36);
    expect(storedName(`medio.${'a'.repeat(49)}`)).toHaveLength(36 + 50);

    for (const name of names) expect(isStoredName(name)).toBe(true);
    // Of before that limit.
    expect(isStoredName(`${UUID}.${'a'.repeat(200)}`)).toBe(true);
    expect(isStoredName(`dup-12-${UUID}.png`)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['a dot', '.'],
    ['two dots', '..'],
    ['a way out', `../${UUID}.png`],
    ['a way out, with backslashes', `..\\${UUID}.png`],
    ['a way down', `1/${UUID}.png`],
    ['an absolute path', `/etc/${UUID}`],
    ['a path of Windows', `C:\\${UUID}`],
    ['two dots in the extension', `${UUID}..png`],
    ['a folder after the name', `${UUID}/..`],
    ['uppercase', `${UUID.toUpperCase()}.png`],
    ['an extension that is not plain', `${UUID}.p g`],
    ['a name of its own', 'factura.pdf'],
    ['a null byte', `${UUID}\0.png`],
  ])('refuses %s', (_case, name) => {
    expect(isStoredName(name)).toBe(false);
    expect(() => storedFilePath(1, name)).toThrow(StoredNameError);
    expect(() => flatFilePath(name)).toThrow(StoredNameError);
  });

  it('gives the path of a file right inside the folder of its space, or at the root for the files of v1', () => {
    expect(spaceUploadDir(7)).toBe(join(resolve(root), '7'));
    expect(storedFilePath(7, `${UUID}.png`)).toBe(join(resolve(root), '7', `${UUID}.png`));
    expect(flatFilePath(`${UUID}.png`)).toBe(join(resolve(root), `${UUID}.png`));
  });

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])('refuses %p as the id of a space', (spaceId) => {
    expect(() => spaceUploadDir(spaceId)).toThrow('no es el id de un espacio');
  });
});

describe('locateStoredFile and removeStoredFiles', () => {
  const NAME = `${UUID}.png`;

  it('finds a file in the folder of its space, then at the root, and names the folder of its space when it is in neither', async () => {
    expect(await locateStoredFile(2, NAME)).toBe(storedFilePath(2, NAME));
    await writeFile(join(root, NAME), 'v1');
    expect(await locateStoredFile(2, NAME)).toBe(flatFilePath(NAME));
    await mkdir(spaceUploadDir(2));
    await writeFile(storedFilePath(2, NAME), 'v2');
    expect(await locateStoredFile(2, NAME)).toBe(storedFilePath(2, NAME));
  });

  it('removes the file from both places, skips a name that is not one, and never throws once the rows are gone', async () => {
    await mkdir(spaceUploadDir(2));
    await writeFile(storedFilePath(2, NAME), 'v2');
    await writeFile(flatFilePath(NAME), 'v1');
    await writeFile(join(outside, NAME), 'fuera');

    await removeStoredFiles([
      { spaceId: 2, storedName: NAME },
      { spaceId: 2, storedName: `../${NAME}` },
      { spaceId: 0, storedName: `dup-3-${UUID}` },
    ]);

    expect(await namesIn(root)).toEqual(['2']);
    expect(await namesIn(spaceUploadDir(2))).toEqual([]);
    expect(await readFile(join(outside, NAME), 'utf8')).toBe('fuera');
  });
});

describe('the spaces that have files', () => {
  it('are the folders named as the id of one with something inside, in order', async () => {
    for (const folder of ['10', '2', '0', '03', '-1', 'copia', '.incoming']) {
      await mkdir(join(root, folder));
      await writeFile(join(root, folder, `${UUID}.png`), 'x');
    }
    await mkdir(join(root, '7'));
    await writeFile(join(root, '8'), 'un archivo, no una carpeta');

    expect(await spaceFolders()).toEqual([2, 10]);
  });

  it('are none before the folder of the attachments is there', async () => {
    process.env.UPLOAD_DIR = join(outside, 'todavía no');

    expect(await spaceFolders()).toEqual([]);
  });
});

describe('the mover of the files of v1', () => {
  const NAMES = [`${UUID}.png`, '11111111-2222-4333-8444-555555555555', '22222222-3333-4444-8555-666666666666.', `dup-9-${UUID}.png`];

  it('lists only the stored files at the root: no folder, no other file, nothing of the uploads in progress', async () => {
    for (const name of NAMES) await writeFile(join(root, name), name);
    await writeFile(join(root, 'LEEME.txt'), 'notas');
    await mkdir(join(root, '.incoming'));
    await writeFile(join(root, '.incoming', `${UUID}.jpg`), 'a medias');
    await mkdir(join(root, '1'));
    await mkdir(join(root, `${UUID}.dir`));

    expect(await flatStoredNames()).toEqual([...NAMES].sort());
  });

  it('lists nothing when the folder of the attachments does not exist yet', async () => {
    process.env.UPLOAD_DIR = join(outside, 'todavía no');

    expect(await flatStoredNames()).toEqual([]);
  });

  describe('the space of each file', () => {
    /** A table of attachments over `rows` that keeps the context each read ran in. */
    const attachments = (rows: { storedName: string; spaceId: number }[]) => {
      const contexts: (SpaceStore | undefined)[] = [];
      const db = fakeTenantPrisma({
        attachment: {
          findMany: jest.fn(({ where }: { where: { storedName: { in: string[] } } }) => {
            contexts.push(spaceContext.getStore());
            return Promise.resolve(rows.filter((row) => where.storedName.in.includes(row.storedName)));
          }),
        },
      });
      return { db, contexts };
    };

    // The mover runs as the API starts, outside any request: it reads the rows of every space, and only reads.
    it('is the one of its attachment, read in every space at once', async () => {
      const { db, contexts } = attachments([
        { storedName: NAMES[0], spaceId: 2 },
        { storedName: NAMES[2], spaceId: 5 },
      ]);

      const spaces = await storedNameSpaces(db.client, NAMES);

      expect([...spaces]).toEqual([
        [NAMES[0], 2],
        [NAMES[2], 5],
      ]);
      expect(db.attachment.findMany).toHaveBeenCalledWith({ where: { storedName: { in: NAMES } }, select: { storedName: true, spaceId: true } });
      expect(contexts).toEqual([expect.objectContaining({ allSpaces: true, spaceId: null })]);
    });

    // Whatever context the caller has: the read never takes the space of a request.
    it('is read in every space from inside a space too', async () => {
      const { db, contexts } = attachments([]);

      await inSpace(3, () => storedNameSpaces(db.client, NAMES));

      expect(contexts).toEqual([expect.objectContaining({ allSpaces: true, spaceId: null })]);
    });

    // v1 may have left thousands: no statement names more than a thousand of them.
    it('is read a thousand names at a time', async () => {
      const names = Array.from({ length: 2_500 }, (_, index) => `${String(index).padStart(8, '0')}-2222-4333-8444-555555555555`);
      const { db } = attachments([{ storedName: names[2_400], spaceId: 7 }]);

      const spaces = await storedNameSpaces(db.client, names);

      expect(db.attachment.findMany.mock.calls.map(([query]) => query.where.storedName.in.length)).toEqual([1_000, 1_000, 500]);
      expect([...spaces]).toEqual([[names[2_400], 7]]);
    });

    it('reads nothing for no file', async () => {
      const { db } = attachments([]);

      expect((await storedNameSpaces(db.client, [])).size).toBe(0);
      expect(db.attachment.findMany).not.toHaveBeenCalled();
    });
  });

  it('moves each file into the folder of the space, with its bytes, and the next run finds nothing to do', async () => {
    for (const name of NAMES) await writeFile(join(root, name), `bytes de ${name}`);

    const first = await relocateFlatFiles(3, await flatStoredNames());

    expect(first).toEqual({ moved: [...NAMES].sort(), duplicates: [], conflicts: [], failed: [] });
    expect(await namesIn(root)).toEqual(['3']);
    for (const name of NAMES) expect(await readFile(storedFilePath(3, name), 'utf8')).toBe(`bytes de ${name}`);
    expect(await flatStoredNames()).toEqual([]);
    expect(await relocateFlatFiles(3, [])).toEqual({ moved: [], duplicates: [], conflicts: [], failed: [] });
  });

  // A run cut short, or a restore that brought both copies: the copy at the root goes only when the
  // folder of the space has the same file, by link or by bytes. Anything else stays, and is reported.
  it('removes from the root only a file the folder of the space already has, and keeps the rest', async () => {
    const [linked, copied, different, folder] = NAMES;
    for (const name of NAMES) await writeFile(join(root, name), `bytes de ${name}`);
    await mkdir(spaceUploadDir(3));
    await link(join(root, linked), storedFilePath(3, linked));
    await writeFile(storedFilePath(3, copied), `bytes de ${copied}`);
    await writeFile(storedFilePath(3, different), `bytes de ${copied}!`);
    await mkdir(storedFilePath(3, folder));

    const result = await relocateFlatFiles(3, await flatStoredNames());

    expect(result).toEqual({ moved: [], duplicates: [copied, linked].sort(), conflicts: [different, folder].sort(), failed: [] });
    expect(await namesIn(root)).toEqual(['3', different, folder].sort());
    expect(await readFile(join(root, different), 'utf8')).toBe(`bytes de ${different}`);
    expect(await readFile(storedFilePath(3, linked), 'utf8')).toBe(`bytes de ${linked}`);
    expect(await readFile(storedFilePath(3, copied), 'utf8')).toBe(`bytes de ${copied}`);
  });

  it('reports a file it could not move, goes on with the others, and refuses a name that is not one', async () => {
    const [present, gone] = NAMES;
    await writeFile(join(root, present), 'aquí');

    const result = await relocateFlatFiles(3, [gone, '../fuera.png', present]);

    expect(result.moved).toEqual([present]);
    expect(result.failed).toEqual([
      { name: gone, error: expect.stringContaining('ENOENT') as string },
      { name: '../fuera.png', error: '"../fuera.png" no es el nombre de un archivo de adjunto: no se lee ni se borra nada con él.' },
    ]);
    expect(await readFile(storedFilePath(3, present), 'utf8')).toBe('aquí');
  });

  it('leaves every file at the root when the folder of the space cannot be made, and says why', async () => {
    const [first, second] = NAMES;
    for (const name of [first, second]) await writeFile(join(root, name), name);
    // A file where the folder of space 3 goes.
    await writeFile(join(root, '3'), 'no es una carpeta');

    const result = await relocateFlatFiles(3, [first, second]);

    expect(result.moved).toEqual([]);
    expect(result.failed.map(({ name }) => name)).toEqual([first, second]);
    expect(result.failed[0].error).toMatch(/EEXIST|ENOTDIR/);
    expect(await namesIn(root)).toEqual(['3', first, second].sort());
  });
});
