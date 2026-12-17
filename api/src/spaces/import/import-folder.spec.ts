import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { testFolder } from '../package/testing';
import { ImportFolder } from './import-folder';

describe('ImportFolder', () => {
  const saved = process.env.IMPORT_DIR;
  const folder = new ImportFolder();
  let temp: Awaited<ReturnType<typeof testFolder>>;
  let importDir: string;

  beforeAll(async () => {
    temp = await testFolder();
    importDir = join(temp.path, 'importar');
    await mkdir(join(importDir, 'respaldo', 'adjuntos'), { recursive: true });
    for (const name of ['soporte.zip', 'b.ZIP.cifrado', 'soporte-2026-12-01.dump', 'notas.txt', '.gitkeep', '.oculto.zip']) await writeFile(join(importDir, name), 'x'.repeat(name.length));
    await writeFile(join(importDir, 'respaldo', 'dentro.dump'), 'x');
    await writeFile(join(temp.path, 'fuera.zip'), 'x');
  });
  beforeEach(() => (process.env.IMPORT_DIR = importDir));
  afterAll(async () => {
    if (saved === undefined) delete process.env.IMPORT_DIR;
    else process.env.IMPORT_DIR = saved;
    await temp.remove();
  });

  it('shows what can be imported right inside of it, with its size and its date', async () => {
    const modifiedAt = expect.stringMatching(/^\d{4}-.*Z$/) as string;
    expect(await folder.list()).toEqual([
      { name: 'b.ZIP.cifrado', kind: 'file', bytes: 13, modifiedAt },
      { name: 'respaldo', kind: 'folder', bytes: null, modifiedAt },
      { name: 'soporte-2026-12-01.dump', kind: 'file', bytes: 23, modifiedAt },
      { name: 'soporte.zip', kind: 'file', bytes: 11, modifiedAt },
    ]);
  });

  it('gives the path of one of them, and of nothing else', async () => {
    expect(await folder.resolve('soporte.zip')).toBe(join(importDir, 'soporte.zip'));
    for (const name of ['../fuera.zip', '..\\fuera.zip', join(temp.path, 'fuera.zip'), 'respaldo/dentro.dump', '..', '.', '', '.oculto.zip', 'notas.txt', 'otro.zip', 'soporte.zip\u0000', 'C:soporte.zip']) {
      await expect(folder.resolve(name)).rejects.toMatchObject({ status: 404 });
    }
  });

  it('does not follow a link', async () => {
    try {
      await symlink(join(temp.path, 'fuera.zip'), join(importDir, 'enlace.zip'));
      await symlink(temp.path, join(importDir, 'carpeta'), 'junction');
    } catch (error) {
      // Windows only lets some users make them: the junction, at least, any of them can.
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      await symlink(temp.path, join(importDir, 'carpeta'), 'junction');
    }
    expect((await folder.list()).map(({ name }) => name)).not.toEqual(expect.arrayContaining([expect.stringMatching(/enlace|carpeta/)]));
    await expect(folder.resolve('enlace.zip')).rejects.toMatchObject({ status: 404 });
    await expect(folder.resolve('carpeta')).rejects.toMatchObject({ status: 404 });
  });

  it('is empty when there is no folder, or nobody said which', async () => {
    process.env.IMPORT_DIR = join(temp.path, 'no-existe');
    expect(await folder.list()).toEqual([]);
    process.env.IMPORT_DIR = ' ';
    expect(await folder.list()).toEqual([]);
    await expect(folder.resolve('soporte.zip')).rejects.toMatchObject({ status: 404 });
  });
});
