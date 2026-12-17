import { randomBytes } from 'node:crypto';
import { FileSource, PIECE } from './byte-source';
import { DecryptedSource, encrypted, isEncrypted } from './package-cipher';
import { testFolder } from './testing';

const PASSPHRASE = 'una frase larga de prueba';
const HEADER = 43;
const SEALED = PIECE + 16;

/** Each one derives a key, which takes a while on purpose. */
jest.setTimeout(60_000);

describe('the encrypted package', () => {
  let folder: Awaited<ReturnType<typeof testFolder>>;
  const plain = randomBytes(PIECE * 2 + 1234);
  let sealed: Buffer;

  const seal = async (content: Buffer, size = 10_000): Promise<Buffer> => {
    const parts = (async function* () {
      for (let at = 0; at < content.length; at += size) yield await Promise.resolve(content.subarray(at, at + size));
    })();
    const out: Buffer[] = [];
    for await (const part of encrypted(parts, PASSPHRASE)) out.push(part);
    return Buffer.concat(out);
  };

  /** What comes out of `file`, opened with `passphrase`. */
  const opened = async (file: Buffer, passphrase = PASSPHRASE): Promise<Buffer> => {
    const bytes = await FileSource.open(await folder.file(file));
    try {
      const source = await DecryptedSource.open(bytes, passphrase);
      return await source.read(0, source.size);
    } finally {
      await bytes.close();
    }
  };

  beforeAll(async () => {
    folder = await testFolder();
    sealed = await seal(plain);
  });
  afterAll(() => folder.remove());

  it('gives back what went in, and has nothing of it in the clear', async () => {
    expect((await opened(sealed)).equals(plain)).toBe(true);
    expect(isEncrypted(sealed)).toBe(true);
    expect(isEncrypted(plain)).toBe(false);
    expect(sealed.length).toBe(HEADER + plain.length + 3 * 16);
    expect(sealed.includes(plain.subarray(0, 32))).toBe(false);
  });

  it.each([0, 1, PIECE, PIECE * 2])('keeps %i bytes', async (length) => {
    const content = randomBytes(length);
    expect((await opened(await seal(content, 70_000))).equals(content)).toBe(true);
  });

  it('is another file each time', async () => {
    const again = await seal(plain);
    expect(again.subarray(HEADER - 23, HEADER).equals(sealed.subarray(HEADER - 23, HEADER))).toBe(false);
    expect(again.subarray(HEADER, HEADER + 32).equals(sealed.subarray(HEADER, HEADER + 32))).toBe(false);
  });

  it('opens with the same passphrase typed in another way of Unicode, and with no other', async () => {
    const parts = (async function* () {
      yield await Promise.resolve(Buffer.from('hola'));
    })();
    const out: Buffer[] = [];
    for await (const part of encrypted(parts, 'canción número uno'.normalize('NFD'))) out.push(part);
    expect((await opened(Buffer.concat(out), 'canción número uno'.normalize('NFC'))).toString()).toBe('hola');
    await expect(opened(sealed, `${PASSPHRASE} `)).rejects.toMatchObject({ code: 'PASSPHRASE_WRONG' });
  });

  const pieces = (): Buffer[] => [sealed.subarray(HEADER, HEADER + SEALED), sealed.subarray(HEADER + SEALED, HEADER + 2 * SEALED), sealed.subarray(HEADER + 2 * SEALED)];
  const header = (): Buffer => Buffer.from(sealed.subarray(0, HEADER));
  const withByte = (file: Buffer, at: number): Buffer => {
    const copy = Buffer.from(file);
    copy[at] ^= 1;
    return copy;
  };

  it.each<[string, () => Buffer]>([
    ['its last piece cut off', () => Buffer.concat([header(), ...pieces().slice(0, 2)])],
    ['its end cut off', () => sealed.subarray(0, -100)],
    ['only its first piece', () => Buffer.concat([header(), pieces()[0]])],
    ['only its header', header],
    ['two pieces the other way round', () => Buffer.concat([header(), pieces()[1], pieces()[0], pieces()[2]])],
    ['a piece twice', () => Buffer.concat([header(), pieces()[0], pieces()[0], pieces()[2]])],
    ['a piece missing', () => Buffer.concat([header(), pieces()[0], pieces()[2]])],
    ['something after its end', () => Buffer.concat([sealed, Buffer.from('más')])],
    ['one bit changed in the middle', () => withByte(sealed, HEADER + SEALED + 500)],
    ['one bit changed in a tag', () => withByte(sealed, sealed.length - 1)],
    ['another salt', () => withByte(sealed, 25)],
    ['another start of the nonces', () => withByte(sealed, HEADER - 1)],
    ['another cost', () => Buffer.concat([sealed.subarray(0, 16), Buffer.from([16]), sealed.subarray(17)])],
    ['a cost that would take all the memory', () => Buffer.concat([sealed.subarray(0, 16), Buffer.from([30]), sealed.subarray(17)])],
    ['pieces of another size', () => withByte(sealed, 19)],
  ])('is refused with %s', async (_, file) => {
    await expect(opened(file())).rejects.toMatchObject({ name: 'PackageError' });
  });

  it('of a later layout says what to do', async () => {
    const later = Buffer.from(sealed);
    later[15] = 2;
    await expect(opened(later)).rejects.toThrow('Actualiza esta instalación');
  });
});
