import { createHash } from 'node:crypto';
import { isStoredName } from '../../tickets/upload-dir';
import { isFlat, lines } from '../package/lines';
import { FILE_LINE_BYTES, FILE_LIST, MANIFEST, MAX_VALUES, PACKAGE_LIMITS, PackageError, TABLE_NAMES, attachmentEntry, checkedFile, checkedManifest, checkedRow, dataEntry, rowBytes } from '../package/package-format';
import type { FileFacts, Manifest, PackageLimits, RowOf, TableFacts, TableName } from '../package/package-format';
import type { CheckedZip } from '../package/zip-file';
import type { ImportSource, SourceFacts, SourceFile } from './import-source';

/** The entries of a package: nothing else in the ZIP is ever read (docs/multi-tenant.md 6.2). */
export const inPackage = (name: string): boolean => name === MANIFEST || name === FILE_LIST || name.startsWith('data/') || name.startsWith('attachments/');

/**
 * The package of a space, opened to import it. What its manifest and its list of files say is checked against
 * the ZIP before anything else: every table and every file they name is there, once, with the size they say.
 * The hashes are checked as the content is read.
 */
export class PackageSource implements ImportSource {
  readonly facts: SourceFacts;

  private readonly files = new Map<string, FileFacts>();

  private constructor(
    private readonly zip: CheckedZip,
    private readonly manifest: Manifest,
    private readonly limits: PackageLimits,
  ) {
    this.facts = {
      kind: 'package',
      madeAt: new Date(manifest.createdAt),
      app: manifest.app,
      space: { slug: manifest.space.slug, name: manifest.space.name },
      lastTicketNumber: manifest.space.lastTicketNumber,
      passwords: manifest.includes.passwords,
    };
  }

  /** The package in `zip`, which `encrypted` says came out of an encrypted file. Closing it closes `zip`. */
  static async open(zip: CheckedZip, encrypted: boolean, limits: PackageLimits = PACKAGE_LIMITS): Promise<PackageSource> {
    const manifest = checkedManifest((await zip.content(MANIFEST, limits.manifestBytes)).toString('utf8'));
    // The exporter never makes one: a package with passwords that anybody can read was made by hand.
    if (manifest.includes.passwords && !encrypted) throw new PackageError('El paquete incluye contraseñas y no está cifrado. No se importa.');
    for (const table of TABLE_NAMES) {
      if (manifest.tables[table].rows > limits.rows) throw new PackageError(`El paquete tiene más de ${limits.rows} filas de ${table}. No se importa.`);
      requireEntry(zip, dataEntry(table), manifest.tables[table].bytes);
    }
    const source = new PackageSource(zip, manifest, limits);
    await source.listFiles();
    return source;
  }

  async *rows<T extends TableName>(table: T): AsyncGenerator<RowOf<T>> {
    const entry = dataEntry(table);
    let count = 0;
    for await (const value of this.values(entry, this.manifest.tables[table], rowBytes(table))) {
      const row = checkedRow(table, value, ++count);
      // Whoever made it could have said that it has passwords, and then it has to be encrypted.
      if (!this.facts.passwords && table === 'User' && (row as RowOf<'User'>).passwordHash !== null) {
        throw new PackageError('El paquete está dañado: tiene contraseñas, y su manifiesto dice que no. No se importa.');
      }
      yield row;
    }
  }

  file(storedName: string): Promise<SourceFile | null> {
    const file = this.files.get(storedName);
    if (!file) return Promise.resolve(null);
    const read = () => this.checked(attachmentEntry(storedName), this.limits.attachmentBytes, file.sha256);
    return Promise.resolve({ bytes: file.bytes, checked: true, read });
  }

  close(): Promise<void> {
    return this.zip.close();
  }

  /** Reads the list of the files. Refuses one the ZIP does not have, or has with another size, and a name that is not the one of a stored file. */
  private async listFiles(): Promise<void> {
    const { attachments } = this.manifest;
    requireEntry(this.zip, FILE_LIST, attachments.bytes);
    let count = 0;
    for await (const value of this.values(FILE_LIST, attachments, FILE_LINE_BYTES)) {
      const file = checkedFile(value, ++count);
      const { name, bytes } = file;
      // The name becomes no path: every file gets a new one (SpaceImporter). One that is not plain says the package was changed.
      if (!isStoredName(name) || this.files.has(name)) throw new PackageError(`El paquete está dañado: ${FILE_LIST} nombra un adjunto que no puede ser.`);
      if (bytes > this.limits.attachmentBytes) throw new PackageError('El paquete tiene un adjunto que pesa más de lo permitido. No se importa.');
      requireEntry(this.zip, attachmentEntry(name), bytes);
      this.files.set(name, file);
    }
  }

  /** The values of the lines of `entry`, as many as `facts` says, each of `lineBytes` at most. */
  private async *values(entry: string, { rows, sha256 }: TableFacts, lineBytes: number): AsyncGenerator<unknown> {
    let count = 0;
    for await (const line of lines(this.checked(entry, this.limits.tableBytes, sha256), lineBytes)) {
      count += 1;
      if (count > rows) break;
      yield parsed(line, entry, count);
    }
    if (count !== rows) throw new PackageError(`El paquete está dañado: ${entry} no tiene las ${rows} filas que dice su manifiesto.`);
  }

  /** The content of `entry`, which fails at its end when its hash is not `sha256`. */
  private async *checked(entry: string, maxBytes: number, sha256: string): AsyncGenerator<Buffer> {
    const hash = createHash('sha256');
    for await (const part of this.zip.read(entry, maxBytes)) {
      hash.update(part);
      yield part;
    }
    if (hash.digest('hex') !== sha256) throw new PackageError(`El paquete está dañado: el contenido de ${entry} no es el que dice su manifiesto.`);
  }
}

/** Refuses a package whose ZIP does not have `entry`, or has it with another size than the `bytes` it says. */
function requireEntry(zip: CheckedZip, entry: string, bytes: number): void {
  if (zip.entry(entry)?.size !== bytes) throw new PackageError(`El paquete está dañado: ${entry} falta o no pesa lo que dice su manifiesto.`);
}

function parsed(line: Buffer, entry: string, number: number): unknown {
  if (!isFlat(line, MAX_VALUES)) throw new PackageError(`El paquete está dañado: la fila ${number} de ${entry} tiene más valores de los que puede tener.`);
  try {
    return JSON.parse(line.toString('utf8')) as unknown;
  } catch {
    throw new PackageError(`El paquete está dañado: la fila ${number} de ${entry} no se puede leer.`);
  }
}
