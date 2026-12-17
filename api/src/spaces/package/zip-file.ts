import { Readable, pipeline } from 'node:stream';
import { crc32, createInflateRaw } from 'node:zlib';
import { RandomAccessReader, fromRandomAccessReaderPromise } from 'yauzl';
import type { Entry, ZipFile } from 'yauzl';
import type { ByteSource } from './byte-source';
import { PackageError } from './package-format';
import type { PackageLimits } from './package-format';

// Reading of a ZIP that somebody else made. yauzl reads the list of the entries (ZIP64 too) and refuses the
// names with `..`, an absolute path or a drive; the rest of the guards are here, as in the import of Excel
// (transfer/xlsx-size.ts): the sizes an entry declares are checked before it is opened, and the bytes that
// come out are counted, because what it declares may be a lie.

/** An entry that can be read: a regular file, stored or deflated, of a size and a ratio within the limits. */
export interface ZipEntry {
  name: string;
  /** Once it is out of the ZIP. */
  size: number;
  /** Of its content. */
  crc32: number;
  compressedSize: number;
  deflated: boolean;
  headerOffset: number;
}

const DAMAGED = 'El archivo .zip está dañado o incompleto. Copia el archivo otra vez e inténtalo de nuevo.';

/** The type of file in the mode a ZIP made on Unix keeps (`S_IFMT`), 0 in one made elsewhere. */
const fileType = (entry: Entry): number => (entry.externalFileAttributes >>> 16) & 0o170000;
const REGULAR = 0o100000;
const FOLDER = 0o040000;

/** yauzl reads through this. */
class SourceReader extends RandomAccessReader {
  constructor(private readonly source: ByteSource) {
    super();
  }

  override _readStreamForRange(start: number, end: number): Readable {
    return Readable.from(this.source.range(start, end), { objectMode: false });
  }

  /** As the one of yauzl, without a stream for each read of a few bytes. */
  override read(buffer: Buffer, offset: number, length: number, position: number, callback: (error: Error | null) => void): void {
    this.source.read(position, position + length).then(
      (bytes) => {
        bytes.copy(buffer, offset);
        callback(null);
      },
      (error: Error) => callback(error),
    );
  }
}

/** A ZIP already checked: the entries somebody asked for, by name. */
export class CheckedZip {
  private constructor(
    private readonly source: ByteSource,
    private readonly zip: ZipFile,
    private readonly entries: ReadonlyMap<string, ZipEntry>,
  ) {}

  /**
   * Opens the ZIP in `source` and reads its list of entries. `wanted` says whether anybody will read the entry
   * `name`: the others are left alone. Refuses with `PackageError` a file that is not a ZIP, too many entries,
   * a name that leaves its folder and a link, whether they are wanted or not; and of the wanted ones, the same
   * name twice, one that is encrypted, and one over the limits of size or of ratio. Closing it closes `source`.
   */
  static async open(source: ByteSource, limits: PackageLimits, wanted: (name: string) => boolean = () => true): Promise<CheckedZip> {
    const entries = new Map<string, ZipEntry>();
    let total = 0;
    try {
      const zip = await fromRandomAccessReaderPromise(new SourceReader(source), source.size, { autoClose: false });
      if (zip.entryCount > limits.entries) throw new PackageError(`El archivo .zip tiene más de ${limits.entries} archivos. No se importa.`);
      for await (const entry of zip.eachEntry()) {
        const type = fileType(entry);
        // A link is never followed, and neither a package nor a backup has one: the whole file is refused.
        if (type !== 0 && type !== REGULAR && type !== FOLDER) throw new PackageError('El archivo .zip tiene un enlace u otra cosa que no es un archivo. No se importa.');
        const name = entry.fileName;
        if (name.endsWith('/') || !wanted(name)) continue;
        if (entries.has(name)) throw new PackageError('El archivo .zip tiene dos archivos con el mismo nombre. No se importa.');
        if (!entry.canDecodeFileData()) throw new PackageError('El archivo .zip tiene contraseña o está comprimido de una forma que el sistema no lee.');
        const { uncompressedSize: size, compressedSize } = entry;
        total += size;
        if (total > limits.totalBytes) throw new PackageError('El archivo .zip pesa más de lo permitido al descomprimirlo. No se importa.');
        // Each entry, and all of them together: many may share the same few bytes of the file.
        if ((size > limits.ratioFloor && size > compressedSize * limits.ratio) || (total > limits.ratioFloor && total > source.size * limits.ratio)) {
          throw new PackageError('El archivo .zip está comprimido de una forma sospechosa: pesa demasiado al descomprimirlo. No se importa.');
        }
        const deflated = entry.compressionMethod !== 0;
        if (!deflated && size !== compressedSize) throw new PackageError(DAMAGED);
        entries.set(name, { name, size, crc32: entry.crc32, compressedSize, deflated, headerOffset: entry.relativeOffsetOfLocalHeader });
      }
      return new CheckedZip(source, zip, entries);
    } catch (error) {
      throw readable(error);
    }
  }

  entry(name: string): ZipEntry | undefined {
    return this.entries.get(name);
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * The content of the entry `name`, of at most `maxBytes`, as it comes out. Throws `PackageError` for one that
   * is not there, for one over the limit, as soon as more or fewer bytes come out than it declared, and at the end
   * of one whose bytes are not the ones that went in.
   */
  async *read(name: string, maxBytes: number): AsyncGenerator<Buffer> {
    const entry = this.entries.get(name);
    if (!entry) throw new PackageError(`Al archivo .zip le falta ${name}.`);
    if (entry.size > maxBytes) throw new PackageError(`El archivo ${name} del .zip pesa más de lo permitido.`);
    let bytes = 0;
    let sum = 0;
    try {
      for await (const part of await this.open(entry)) {
        bytes += part.length;
        if (bytes > entry.size) break;
        sum = crc32(part, sum);
        yield part;
      }
    } catch (error) {
      throw readable(error);
    }
    if (bytes !== entry.size || sum !== entry.crc32) throw new PackageError(DAMAGED);
  }

  /** The whole content of the entry `name` (`read`), for one that is small. */
  async content(name: string, maxBytes: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of this.read(name, maxBytes)) parts.push(part);
    return Buffer.concat(parts);
  }

  close(): Promise<void> {
    return this.source.close();
  }

  private async open(entry: ZipEntry): Promise<AsyncIterable<Buffer>> {
    const at = { relativeOffsetOfLocalHeader: entry.headerOffset, compressedSize: entry.compressedSize } as Entry;
    const { fileDataStart } = await this.zip.readLocalFileHeaderPromise(at, { minimal: true });
    const raw = this.source.range(fileDataStart, fileDataStart + entry.compressedSize);
    if (!entry.deflated) return raw;
    const inflate = createInflateRaw();
    // Whoever reads `inflate` gets the failure of either of them.
    pipeline(Readable.from(raw, { objectMode: false }), inflate, () => undefined);
    return inflate as AsyncIterable<Buffer>;
  }
}

/** The failure of yauzl or of zlib as ours, with theirs as the cause: theirs is in English. Any other passes as it is. */
const readable = (error: unknown): unknown =>
  error instanceof PackageError || typeof (error as NodeJS.ErrnoException).syscall === 'string' ? error : new PackageError(DAMAGED, null, { cause: error });
