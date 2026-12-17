import { createHash, randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, PayloadTooLargeException, UnprocessableEntityException } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import { importsDir } from '../../tickets/attachment-files';
import { refuseFullDisk } from '../package/free-disk';
import { failureText } from '../package/failure';
import { NOT_ONE, mayBeImported } from './source-opener';
import type { ImportFile } from './space-imports';

const MB = 1024 * 1024;

/** The size of every part of a file but the last one. web/nginx.conf admits it and little more. */
export const PART_BYTES = 8 * MB;

/** The largest file that arrives by parts. A larger one goes in the folder of the server (`ImportFolder`). */
export const MAX_UPLOAD_BYTES = 20 * 1024 * MB;

/** How many may be arriving, or waiting to be imported: each one has the room of its whole file. */
export const MAX_UPLOADS = 3;

/** How long one is kept after its last part. */
export const UPLOAD_MS = 24 * 60 * 60_000;

/** With as many as there may be, a new one takes the place of one that got no part for as long as this: nobody is at it. */
export const IDLE_MS = 15 * 60_000;

/** A file that arrives by parts. It lives in the memory of the API: a restart forgets it, and takes its file away. */
export interface ImportUpload {
  id: string;
  name: string;
  size: number;
  /** `PART_BYTES`: the part `n`, from 1, begins at `(n - 1) * partSize`. */
  partSize: number;
  /** The numbers of the parts that are here, in order. It is whole when they all are. */
  received: number[];
  /** When it goes if no other part arrives. */
  expiresAt: string;
}

/** One part, as it arrives. */
export interface UploadPart {
  body: Readable;
  /** The size the request says it has. Null when it says none, which is refused. */
  bytes: number | null;
  /** In hexadecimal. What arrived has to have it, when it is given. */
  sha256?: string;
}

interface Entry {
  id: string;
  name: string;
  size: number;
  parts: number;
  received: Set<number>;
  /** When its last part arrived. */
  lastAt: number;
  expiry: NodeJS.Timeout | null;
  /** An import reads it: it is that import's until it ends. */
  used: boolean;
  /** The writes in progress, one after the other. It never fails. */
  writing: Promise<unknown>;
}

const SHA256 = /^[0-9a-f]{64}$/i;

/**
 * The files to import that come from the browser (docs/multi-tenant.md 6.2), in parts of `PART_BYTES`: each one
 * is a request of its own, so that no proxy has to take a file of gigabytes, and an upload that is cut goes on
 * with the parts that are missing. They are in the folder `uploads` of the imports, which is of no space.
 */
@Injectable()
export class ImportUploads implements OnModuleInit {
  private readonly logger = new Logger(ImportUploads.name);
  private readonly entries = new Map<string, Entry>();

  /** Nobody can go on with the uploads of the process before this one. Before there is any of this one. */
  async onModuleInit(): Promise<void> {
    await rm(uploadsDir(), { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => this.logger.warn(`No se pudo vaciar la carpeta de los archivos por importar: ${String(error)}`));
  }

  get(id: string): ImportUpload {
    return shown(this.entry(id));
  }

  /** Makes room for a file of `size` bytes. 413 for one that is too large, 409 when there are too many or the disk has no room. */
  async begin(name: string, size: number): Promise<ImportUpload> {
    if (size > MAX_UPLOAD_BYTES) {
      throw new PayloadTooLargeException(`El archivo pesa más de ${MAX_UPLOAD_BYTES / 1024 / MB} GB, lo máximo que se sube desde el navegador. Cópialo a la carpeta de importación del servidor.`);
    }
    while (this.entries.size >= MAX_UPLOADS) {
      const [idle] = [...this.entries.values()].filter(({ used, lastAt }) => !used && lastAt + IDLE_MS <= Date.now()).sort((a, b) => a.lastAt - b.lastAt);
      if (!idle) throw new ConflictException(`Ya hay ${MAX_UPLOADS} archivos subiéndose o por importar. Espera a que termine uno, o cancélalo.`);
      await this.take(idle);
    }
    const id = randomUUID();
    const entry: Entry = { id, name, size, parts: Math.ceil(size / PART_BYTES), received: new Set(), lastAt: Date.now(), expiry: null, used: false, writing: Promise.resolve() };
    // What the others still have to bring is not in the disk yet, and is theirs.
    const owed = [...this.entries.values()].reduce((sum, other) => sum + (other.parts - other.received.size) * PART_BYTES, 0);
    // Before anything is waited for: the next one counts it.
    this.entries.set(id, entry);
    try {
      await refuseFullDisk(uploadsDir(), size + owed, 'ese archivo');
      const file = await open(pathOf(id), 'wx', 0o600);
      await file.close();
    } catch (error) {
      this.entries.delete(id);
      throw error;
    }
    this.keep(entry);
    return shown(entry);
  }

  /**
   * Writes the part `part` of an upload. Nothing of it is written until it is here whole: 400 for one that was
   * cut, that has another size or that does not have its sha256, which is sent again. So may be one that had
   * arrived, as when its answer was lost. 422 when the first part says that the file cannot be imported, whatever
   * the rest is: the upload goes then.
   */
  async write(id: string, part: number, { body, bytes, sha256 }: UploadPart): Promise<void> {
    const entry = this.writable(id);
    if (!Number.isSafeInteger(part) || part < 1 || part > entry.parts) throw new BadRequestException('El archivo no tiene esa parte.');
    const start = (part - 1) * PART_BYTES;
    const size = Math.min(PART_BYTES, entry.size - start);
    // Looked at before it is read: a body that goes on and on never gets here.
    if (bytes !== size) throw new BadRequestException(`Esa parte del archivo debe tener ${size} bytes.`);
    if (sha256 !== undefined && !SHA256.test(sha256)) throw new BadRequestException('El sha256 de la parte debe tener 64 dígitos hexadecimales.');
    const content = await wholeBody(body);
    if (content?.length !== size) throw new BadRequestException('La parte del archivo llegó incompleta. Envíala otra vez.');
    if (sha256 !== undefined && createHash('sha256').update(content).digest('hex') !== sha256.toLowerCase()) {
      throw new BadRequestException('La parte del archivo llegó dañada. Envíala otra vez.');
    }
    // It may have been cancelled meanwhile.
    this.writable(id);
    if (part === 1 && !mayBeImported(content)) {
      await this.take(entry);
      throw new UnprocessableEntityException(NOT_ONE);
    }
    const writing = entry.writing.then(() => writeAt(pathOf(id), content, start));
    entry.writing = writing.catch(() => undefined);
    try {
      await writing;
    } catch (error) {
      this.logger.error(`No se pudo guardar una parte de «${entry.name}».`, error instanceof Error ? error.stack : String(error));
      throw new ConflictException(failureText(error, 'No se pudo guardar esa parte del archivo. El registro del servidor dice por qué.'));
    }
    entry.received.add(part);
    if (this.entries.has(id) && !entry.used) this.keep(entry);
  }

  /** Gives the upload `id`, which has to be whole, to `open` (`SpaceImports.open`). When it takes it, the file goes once the import lets go of it. */
  use<T>(id: string, open: (file: ImportFile) => T): T {
    const entry = this.writable(id);
    if (entry.received.size < entry.parts) throw new ConflictException('El archivo todavía no se subió entero.');
    const opened = open({ kind: 'upload', name: entry.name, path: pathOf(id), release: () => this.take(entry) });
    entry.used = true;
    if (entry.expiry) clearTimeout(entry.expiry);
    return opened;
  }

  /** Cancels an upload, or takes away one that is whole. 409 for the one an import is reading: that is what has to be cancelled. */
  async remove(id: string): Promise<void> {
    await this.take(this.writable(id));
  }

  private entry(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new NotFoundException('Ese archivo ya no está. Súbelo otra vez.');
    return entry;
  }

  private writable(id: string): Entry {
    const entry = this.entry(id);
    if (entry.used) throw new ConflictException('Ese archivo ya se está importando.');
    return entry;
  }

  /** One nobody goes on with does not take its room for ever. */
  private keep(entry: Entry): void {
    if (entry.expiry) clearTimeout(entry.expiry);
    entry.lastAt = Date.now();
    entry.expiry = setTimeout(() => void this.take(entry).catch((error: unknown) => this.logger.warn(`No se pudo borrar un archivo por importar: ${String(error)}`)), UPLOAD_MS);
    // It does not keep the process from ending.
    entry.expiry.unref();
  }

  private async take(entry: Entry): Promise<void> {
    this.entries.delete(entry.id);
    if (entry.expiry) clearTimeout(entry.expiry);
    await entry.writing;
    await rm(pathOf(entry.id), { force: true, maxRetries: 3 });
  }
}

/** Where the files that arrive by parts are (`importsDir`). */
export const uploadsDir = (): string => join(importsDir(), 'uploads');

/** Only of an id of `entries`: one that came in a request is never part of a path. */
const pathOf = (id: string): string => join(uploadsDir(), id);

const shown = ({ id, name, size, received, lastAt }: Entry): ImportUpload => ({
  id,
  name,
  size,
  partSize: PART_BYTES,
  received: [...received].sort((a, b) => a - b),
  expiresAt: new Date(lastAt + UPLOAD_MS).toISOString(),
});

/** What arrives in `body`, whose size was looked at already. Null when it was cut. */
async function wholeBody(body: Readable): Promise<Buffer | null> {
  const pieces: Buffer[] = [];
  try {
    for await (const piece of body as AsyncIterable<Buffer>) pieces.push(piece);
  } catch {
    return null;
  }
  return Buffer.concat(pieces);
}

async function writeAt(path: string, content: Buffer, start: number): Promise<void> {
  const file = await open(path, 'r+');
  try {
    for (let done = 0; done < content.length; ) done += (await file.write(content, done, content.length - done, start + done)).bytesWritten;
  } finally {
    await file.close();
  }
}
