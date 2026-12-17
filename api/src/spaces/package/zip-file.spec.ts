import { deflateRawSync } from 'node:zlib';
import { FileSource } from './byte-source';
import { PACKAGE_LIMITS } from './package-format';
import type { PackageLimits } from './package-format';
import { changed, testFolder, zipOf } from './testing';
import { CheckedZip } from './zip-file';

const SMALL: PackageLimits = { ...PACKAGE_LIMITS, entries: 5, totalBytes: 5 * 1024 * 1024, ratioFloor: 100_000 };
/** The signature of an entry in the list of a ZIP. */
const CENTRAL = Buffer.from('PK\x01\x02', 'latin1');

describe('the reading of a ZIP', () => {
  let folder: Awaited<ReturnType<typeof testFolder>>;
  beforeAll(async () => (folder = await testFolder()));
  afterAll(() => folder.remove());

  const open = async (file: Buffer, wanted?: (name: string) => boolean, limits = SMALL): Promise<CheckedZip> => {
    const source = await FileSource.open(await folder.file(file));
    try {
      return await CheckedZip.open(source, limits, wanted);
    } catch (error) {
      await source.close();
      throw error;
    }
  };
  const read = async (file: Buffer, name: string, maxBytes = 1_000_000): Promise<string> => {
    const zip = await open(file);
    try {
      return (await zip.content(name, maxBytes)).toString('utf8');
    } finally {
      await zip.close();
    }
  };

  it.each([false, true])('gives the content of each entry (ZIP64: %s)', async (zip64) => {
    const file = await zipOf([
      { name: 'data/a.jsonl', content: 'áéí\n'.repeat(3000), zip64 },
      { name: 'attachments/b', content: 'b', zip64 },
    ]);
    expect(await read(file, 'data/a.jsonl')).toBe('áéí\n'.repeat(3000));
    expect(await read(file, 'attachments/b')).toBe('b');
  });

  it('reads the separators of a ZIP made on Windows', async () => {
    const file = changed(await zipOf([{ name: 'data/a.txt', content: 'a' }]), 'data/a.txt', 'data\\a.txt');
    expect(await read(file, 'data/a.txt')).toBe('a');
  });

  it.each([
    ['../../etc/pa', 'that goes up'],
    ['/etc/passwd1', 'of the root'],
    ['C:/windows/a', 'of a drive'],
    ['a/../../../b', 'that goes up halfway'],
    ['..\\..\\etc\\a', 'that goes up as Windows does'],
  ])('refuses the whole file for a name %s (%s), wanted or not', async (name) => {
    const placeholder = 'x'.repeat(name.length);
    const file = changed(await zipOf([{ name: 'data/a', content: 'a' }, { name: placeholder, content: 'malo' }]), placeholder, name);
    await expect(open(file, (one) => one === 'data/a')).rejects.toMatchObject({ name: 'PackageError' });
  });

  it('refuses a link, wanted or not', async () => {
    const file = await zipOf([{ name: 'a', content: '/proc/self/environ', mode: 0o120777 }, { name: 'b', content: 'b' }]);
    await expect(open(file, (name) => name === 'b')).rejects.toThrow('un enlace');
  });

  it('refuses the same name twice', async () => {
    await expect(open(await zipOf([{ name: 'a', content: '1' }, { name: 'a', content: '2' }]))).rejects.toThrow('el mismo nombre');
  });

  it('refuses too many entries, and more than it may read', async () => {
    const many = Array.from({ length: 6 }, (_, index) => ({ name: `n${index}`, content: '' }));
    await expect(open(await zipOf(many))).rejects.toThrow('más de 5 archivos');
    const big = { content: Buffer.alloc(3 * 1024 * 1024, 'abcdefghij'.repeat(7)) };
    await expect(open(await zipOf([{ name: 'a', ...big }, { name: 'b', ...big }]), undefined, { ...SMALL, ratio: 100_000 })).rejects.toThrow('más de lo permitido al descomprimirlo');
  });

  it('refuses a bomb, of one entry or of many that share their bytes', async () => {
    await expect(open(await zipOf([{ name: 'a', content: Buffer.alloc(2_000_000) }]))).rejects.toThrow('sospechosa');
    // None of them over the floor, and all of them together far over it.
    const each = Array.from({ length: 5 }, (_, index) => ({ name: `n${index}`, content: Buffer.alloc(90_000) }));
    await expect(open(await zipOf(each), undefined, { ...SMALL, ratio: 50 })).rejects.toThrow('sospechosa');
  });

  it('is not taken in by the size an entry declares', async () => {
    const file = await zipOf([{ name: 'a', content: 'contenido de verdad '.repeat(50) }]);
    for (const size of [10, 999, 1001]) {
      const lying = Buffer.from(file);
      // The size in the list, which is what is read.
      lying.writeUInt32LE(size, lying.indexOf(CENTRAL) + 24);
      await expect(read(lying, 'a')).rejects.toMatchObject({ name: 'PackageError' });
    }
    expect(await read(file, 'a')).toHaveLength(1000);
  });

  // Of the same size, and nothing else says it: a backup of v1 has no hash of its files.
  it('refuses an entry whose bytes are not the ones that went in', async () => {
    const file = await zipOf([{ name: 'a', content: 'contenido de verdad' }]);
    const other = Buffer.from(file);
    const sum = other.indexOf(CENTRAL) + 16;
    other.writeUInt32LE((other.readUInt32LE(sum) ^ 1) >>> 0, sum);
    await expect(read(other, 'a')).rejects.toThrow('dañado o incompleto');
    expect(await read(file, 'a')).toBe('contenido de verdad');
    expect(await read(await zipOf([{ name: 'vacio', content: '' }]), 'vacio')).toBe('');
  });

  it('refuses an entry over the limit of who reads it, before it reads any', async () => {
    const file = await zipOf([{ name: 'manifest.json', content: 'x'.repeat(2000) }]);
    await expect(read(file, 'manifest.json', 1999)).rejects.toThrow('pesa más de lo permitido');
  });

  it('refuses what is damaged, cut short, or no ZIP', async () => {
    const content = deflateRawSync(Buffer.from('a')).toString('hex').repeat(40);
    const file = await zipOf([{ name: 'a', content }]);
    const broken = Buffer.from(file);
    broken.fill(0xff, 40, 60);
    await expect(read(broken, 'a')).rejects.toThrow('dañado o incompleto');
    await expect(open(file.subarray(0, -10))).rejects.toThrow('dañado o incompleto');
    await expect(open(Buffer.from('no es un zip, aunque tenga nombre de serlo'))).rejects.toThrow('dañado o incompleto');
  });

  it('says what is missing', async () => {
    await expect(read(await zipOf([{ name: 'a', content: 'a' }]), 'manifest.json')).rejects.toThrow('le falta manifest.json');
  });
});
