import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Injectable } from '@nestjs/common';
import { FileSource } from '../package/byte-source';
import type { ByteSource } from '../package/byte-source';
import { refuseFullDisk } from '../package/free-disk';
import { DecryptedSource, isEncrypted } from '../package/package-cipher';
import { MANIFEST, PACKAGE_LIMITS, PackageError } from '../package/package-format';
import type { PackageLimits } from '../package/package-format';
import { CheckedZip } from '../package/zip-file';
import type { ImportSource, SourceFile } from './import-source';
import { PackageSource, inPackage } from './package-source';
import { PgRestore } from './pg-restore';
import { NO_FILES, V1Source, V1_FILES } from './v1-source';
import type { V1Files } from './v1-source';

export interface OpenOptions {
  /** A folder of this import alone, which this makes and whoever calls takes away. */
  workFolder: string;
  passphrase?: string;
  /**
   * For a path of the folder of the server: a dump has the files that are in `adjuntos/` next to it, and the
   * path may be the folder of the backups itself. A file that was uploaded stands alone.
   */
  onServer?: boolean;
  signal?: AbortSignal;
  limits?: PackageLimits;
}

export const NOT_ONE = 'El archivo no es un paquete de Soporte ni un respaldo de la versión 1.0.0.';

/** What starts each kind of file. Its name says nothing: it is whatever somebody called it. */
const ZIP_START = Buffer.from('PK\x03\x04', 'latin1');
const DUMP_START = Buffer.from('PGDMP', 'latin1');

const isZip = (start: Buffer): boolean => start.subarray(0, ZIP_START.length).equals(ZIP_START);
const isDump = (start: Buffer): boolean => start.subarray(0, DUMP_START.length).equals(DUMP_START);

/** Whether a file that begins with `start`, 16 bytes or more of it, may be one to import. Only reading it whole says whether it is. */
export const mayBeImported = (start: Buffer): boolean => isEncrypted(start) || isZip(start) || isDump(start);

/** Opens what an import may be made from, told by its first bytes (docs/multi-tenant.md 6.2). */
@Injectable()
export class SourceOpener {
  constructor(private readonly pgRestore: PgRestore) {}

  /**
   * Opens `path`: a package, encrypted or not; a .zip with a backup of v1 inside, the dump next to its
   * `adjuntos/`; a dump alone; or, on the server, the folder of those backups, with its newest dump. Fails with
   * `PackageError`, whose text is for who chose it, for anything else, and with a 409 when what it has to write
   * does not fit in the disk of `workFolder`.
   */
  async open(path: string, options: OpenOptions): Promise<ImportSource> {
    const { onServer = false } = options;
    const found = await lstat(path).catch(() => null);
    if (!found || !(found.isFile() || (onServer && found.isDirectory()))) throw new PackageError('El archivo ya no está, o no es un archivo.');
    await mkdir(options.workFolder, { recursive: true, mode: 0o700 });
    if (found.isDirectory()) {
      const dump = newestDump((await readdir(path, { withFileTypes: true })).flatMap((entry) => (entry.isFile() ? [entry.name] : [])));
      if (!dump) throw new PackageError('La carpeta no tiene ningún respaldo de la base de datos (un archivo .dump).');
      return this.dump(join(path, dump), await folderFiles(path), options);
    }
    const file = await FileSource.open(path);
    try {
      const start = await file.at(0, 16);
      if (isEncrypted(start)) {
        if (!options.passphrase) throw new PackageError('El paquete está cifrado: escribe su frase de paso.', 'PASSPHRASE_REQUIRED');
        return await this.zip(await DecryptedSource.open(file, options.passphrase), true, options);
      }
      if (isZip(start)) return await this.zip(file, false, options);
      if (!isDump(start)) throw new PackageError(NOT_ONE);
    } catch (error) {
      await file.close();
      throw error;
    }
    await file.close();
    return this.dump(path, onServer ? await folderFiles(dirname(path)) : NO_FILES, options);
  }

  private async zip(source: ByteSource, encrypted: boolean, options: OpenOptions): Promise<ImportSource> {
    const { limits = PACKAGE_LIMITS } = options;
    const zip = await CheckedZip.open(source, limits, (name) => inPackage(name) || inBackup(name));
    if (zip.entry(MANIFEST)) return PackageSource.open(zip, encrypted, limits);
    const dump = newestDump(zip.names().filter((name) => name.endsWith('.dump')));
    if (!dump) throw new PackageError('El archivo .zip no tiene un paquete de Soporte ni un respaldo de la versión 1.0.0 (un archivo .dump).');
    // Written out: pg_restore goes back and forth in it.
    const path = join(options.workFolder, 'respaldo.dump');
    await refuseFullDisk(options.workFolder, zip.entry(dump)!.size, 'el respaldo que trae el archivo');
    await pipeline(Readable.from(zip.read(dump, limits.tableBytes)), (await open(path, 'wx', 0o600)).createWriteStream(), { signal: options.signal });
    return this.dump(path, zipFiles(zip, dump.slice(0, -basename(dump).length), limits), options, basename(dump));
  }

  private async dump(path: string, files: V1Files, { workFolder, signal, limits }: OpenOptions, name = basename(path)): Promise<ImportSource> {
    const folder = join(workFolder, 'filas');
    await mkdir(folder, { mode: 0o700 });
    return V1Source.open(path, files, { folder, pgRestore: this.pgRestore, madeAt: dayOf(name), signal, limits });
  }
}

const inBackup = (name: string): boolean => name.endsWith('.dump') || new RegExp(`(?:^|/)${V1_FILES}/[^/]+$`).test(name);

/** The day a backup says it is of, in its name (`soporte-2026-12-01.dump`). */
function dayOf(name: string): Date | null {
  const day = /(\d{4}-\d{2}-\d{2})\.dump$/.exec(name)?.[1];
  const date = day ? new Date(`${day}T00:00:00.000Z`) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

/** The dump of the last day of `names`: the folder of the backups has one a day, and all the files. */
function newestDump(names: readonly string[]): string | undefined {
  const day = (name: string) => dayOf(name)?.getTime() ?? 0;
  return names.filter((name) => name.endsWith('.dump')).sort((a, b) => day(b) - day(a) || (basename(b) < basename(a) ? -1 : 1))[0];
}

/** The files of `adjuntos/` in `folder`, when it has that folder. Only plain files: a link is as if it was not there. */
async function folderFiles(folder: string): Promise<V1Files> {
  const files = join(folder, V1_FILES);
  if (!(await lstat(files).catch(() => null))?.isDirectory()) return NO_FILES;
  const file = async (storedName: string): Promise<SourceFile | null> => {
    const path = join(files, storedName);
    const found = await lstat(path).catch(() => null);
    if (!found?.isFile()) return null;
    if (found.size > PACKAGE_LIMITS.attachmentBytes) throw new PackageError('El respaldo tiene un adjunto que pesa más de lo permitido. No se importa.');
    const { size } = await stat(path);
    return { bytes: size, checked: false, read: () => createReadStream(path) as AsyncIterable<Buffer> };
  };
  return { file, close: () => Promise.resolve() };
}

/** The files of `adjuntos/` next to the dump, in the folder `prefix` of a ZIP. */
function zipFiles(zip: CheckedZip, prefix: string, limits: PackageLimits): V1Files {
  const file = (storedName: string): Promise<SourceFile | null> => {
    const name = `${prefix}${V1_FILES}/${storedName}`;
    const entry = zip.entry(name);
    return Promise.resolve(entry ? { bytes: entry.size, checked: true, read: () => zip.read(name, limits.attachmentBytes) } : null);
  };
  return { file, close: () => zip.close() };
}
