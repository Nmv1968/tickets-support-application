import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { ByteSource, PIECE } from './byte-source';
import type { FileSource } from './byte-source';
import { PackageError } from './package-format';

/*
 * The encrypted package (docs/multi-tenant.md, Q9): the ZIP of package-format.ts, whole, behind a
 * passphrase. The file is a header and the ZIP in pieces of 64 KiB, each one sealed with AES-256-GCM and
 * followed by its tag of 16 bytes.
 *
 *   header   magic 'SOPORTE-CIFRADO' and the version of this layout (16 bytes)
 *            log2(N), r and p of scrypt, log2 of the size of a piece   (4 bytes)
 *            salt of scrypt                                            (16 bytes)
 *            start of every nonce                                      (7 bytes)
 *   piece    nonce: that start, the number of the piece (4 bytes) and 1 in the last piece, 0 in the others
 *            authenticated data: the whole header
 *
 * So a file with a piece changed, moved, repeated or taken out, a header changed, or an end cut off fails to
 * open: the number of each piece is in its nonce, and only the true last one opens as the last one. Each
 * file has a salt of its own, and so a key of its own: no nonce is ever used twice with a key.
 */

const VERSION = 1;
const MAGIC = Buffer.concat([Buffer.from('SOPORTE-CIFRADO', 'latin1'), Buffer.from([VERSION])]);
const COSTS_BYTES = 4;
const SALT_BYTES = 16;
const NONCE_START_BYTES = 7;
const HEADER_BYTES = MAGIC.length + COSTS_BYTES + SALT_BYTES + NONCE_START_BYTES;
const TAG_BYTES = 16;
const PIECE_LOG2 = Math.log2(PIECE);

/** The cost of scrypt: 128 MB of memory, and some 400 ms, for each guess of a passphrase. */
const LOG_N = 17;
const R = 8;
const P = 1;
/** What a header may ask for: a file made by hand does not get to take all the memory. */
const MIN_LOG_N = 14;
const MAX_LOG_N = 18;

const DAMAGED = 'El paquete cifrado está dañado o incompleto. Copia el archivo otra vez e inténtalo de nuevo.';

const saltOf = (header: Buffer): Buffer => header.subarray(MAGIC.length + COSTS_BYTES, MAGIC.length + COSTS_BYTES + SALT_BYTES);

/** The key of a file: from the passphrase as Unicode composes it, so that the same one typed on another system opens it. */
const deriveKey = (passphrase: string, header: Buffer, logN: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const N = 2 ** logN;
    scrypt(passphrase.normalize('NFC'), saltOf(header), 32, { N, r: R, p: P, maxmem: 256 * N * R }, (error, key) => (error ? reject(error) : resolve(key)));
  });

function nonceOf(header: Buffer, index: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(12);
  header.copy(nonce, 0, HEADER_BYTES - NONCE_START_BYTES);
  nonce.writeUInt32BE(index, NONCE_START_BYTES);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

/** `plain` encrypted with `passphrase`, as it is read. */
export async function* encrypted(plain: AsyncIterable<Buffer>, passphrase: string): AsyncGenerator<Buffer> {
  const header = Buffer.concat([MAGIC, Buffer.from([LOG_N, R, P, PIECE_LOG2]), randomBytes(SALT_BYTES + NONCE_START_BYTES)]);
  const key = await deriveKey(passphrase, header, LOG_N);
  const seal = (piece: Buffer, index: number, last: boolean): Buffer => {
    const cipher = createCipheriv('aes-256-gcm', key, nonceOf(header, index, last), { authTagLength: TAG_BYTES }).setAAD(header);
    return Buffer.concat([cipher.update(piece), cipher.final(), cipher.getAuthTag()]);
  };
  yield header;
  let index = 0;
  let pending: Buffer = Buffer.alloc(0);
  for await (const part of plain) {
    pending = Buffer.concat([pending, part]);
    // A full piece waits for one more byte: only then is it known not to be the last one.
    while (pending.length > PIECE) {
      yield seal(pending.subarray(0, PIECE), index++, false);
      pending = pending.subarray(PIECE);
    }
  }
  yield seal(pending, index, true);
}

/** Whether the file that starts with `start` is an encrypted package, of this version of it or of another. */
export const isEncrypted = (start: Buffer): boolean => start.subarray(0, MAGIC.length - 1).equals(MAGIC.subarray(0, -1));

/** The ZIP inside an encrypted package, opened as it is read: nothing of it is written to disk in the clear. */
export class DecryptedSource extends ByteSource {
  readonly size: number;
  private readonly pieces: number;

  private constructor(
    private readonly file: FileSource,
    private readonly header: Buffer,
    private readonly key: Buffer,
  ) {
    super();
    const sealed = file.size - HEADER_BYTES;
    this.pieces = Math.ceil(sealed / (PIECE + TAG_BYTES));
    this.size = sealed - this.pieces * TAG_BYTES;
  }

  /**
   * Opens `file` with `passphrase`. Refuses with `PackageError` a passphrase that is not the one, and a file
   * that was cut short, before anything is read of it. Closing it closes `file`.
   */
  static async open(file: FileSource, passphrase: string): Promise<DecryptedSource> {
    const header = await file.at(0, HEADER_BYTES);
    if (file.size < HEADER_BYTES + TAG_BYTES || !isEncrypted(header)) throw new PackageError(DAMAGED);
    if (header[MAGIC.length - 1] !== VERSION) {
      throw new PackageError('El paquete está cifrado de una forma que esta versión de Soporte no lee. Actualiza esta instalación para importarlo.');
    }
    const [logN, r, p, pieceLog2] = header.subarray(MAGIC.length);
    if (logN < MIN_LOG_N || logN > MAX_LOG_N || r !== R || p !== P || pieceLog2 !== PIECE_LOG2) throw new PackageError(DAMAGED);
    const source = new DecryptedSource(file, header, await deriveKey(passphrase, header, logN));
    if (!(await source.unseal(0))) throw new PackageError('La frase de paso no es la de este paquete, o el archivo está dañado.', 'PASSPHRASE_WRONG');
    if (!(await source.unseal(source.pieces - 1))) throw new PackageError(DAMAGED);
    return source;
  }

  protected async load(index: number): Promise<Buffer> {
    const piece = await this.unseal(index);
    if (!piece) throw new PackageError(DAMAGED);
    return piece;
  }

  /** The piece number `index` in the clear, or null when it is not what was sealed there with this key. */
  private async unseal(index: number): Promise<Buffer | null> {
    const sealed = await this.file.at(HEADER_BYTES + index * (PIECE + TAG_BYTES), PIECE + TAG_BYTES);
    if (sealed.length < TAG_BYTES) return null;
    const cipher = createDecipheriv('aes-256-gcm', this.key, nonceOf(this.header, index, index === this.pieces - 1), { authTagLength: TAG_BYTES });
    cipher.setAAD(this.header).setAuthTag(sealed.subarray(-TAG_BYTES));
    try {
      return Buffer.concat([cipher.update(sealed.subarray(0, -TAG_BYTES)), cipher.final()]);
    } catch {
      return null;
    }
  }

  close(): Promise<void> {
    return this.file.close();
  }
}
