import { createHash } from 'node:crypto';
import { open, rm, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ZipFile } from 'yazl';
import { spaceOf } from '../../admin/admin-spaces.service';
import { READ_KEY } from '../../alerts/alert-reader';
import type { AuditActor } from '../../audit/actions';
import { AuditService } from '../../audit/audit.service';
import { formatDateOnly, todayDateOnly } from '../../common/labels';
import { permissionKey } from '../../common/permissions';
import { isStoredName, locateStoredFile } from '../../tickets/upload-dir';
import { refuseFullDisk } from '../package/free-disk';
import { encrypted } from '../package/package-cipher';
import { FILE_LIST, MANIFEST, PACKAGE_FORMAT, PACKAGE_MIGRATION, PACKAGE_VERSION, TABLES, TABLE_NAMES, appVersion, attachmentEntry, dataEntry } from '../package/package-format';
import type { FileFacts, Manifest, RowOf, TableFacts, TableName } from '../package/package-format';
import { withSpace } from '../space-context';
import { TenantPrisma } from '../tenant-prisma';
import type { ScopedTx } from '../tenant-prisma';

/** How many rows are read, and held in memory, at a time. */
export const ROWS_PER_PAGE = 1000;

/** How long the reading of the rows may take: 50,000 cases with everything of them take well under a minute. The files come after it. */
const READ_TIMEOUT_MS = 15 * 60_000;

export interface ExportOptions {
  /** The folder the package is written in. It is made when it is not there. */
  folder: string;
  /** With one, the package is encrypted (package-cipher.ts). Who calls checks it: the exporter takes any. */
  passphrase?: string;
  /** With the hashes of the passwords of who is in the space (`RowReader`). Only in an encrypted package. */
  passwords?: boolean;
  /** Stops the export, whose file goes. */
  signal?: AbortSignal;
  onProgress?: (progress: ExportProgress) => void;
  /** Runs in the transaction that records the export: what it throws undoes it, as when who asked is not a superadmin any more. */
  authorize?: (tx: ScopedTx) => Promise<void>;
  /** Who exports, when it is not who makes the request. */
  actor?: AuditActor;
}

/** What has gone into the package: first the rows, table after table, and then the files. `total` is null for the rows. */
export interface ExportProgress {
  step: 'rows' | 'files';
  done: number;
  total: number | null;
}

export interface ExportedPackage {
  path: string;
  /** Its name: `soporte-<slug>-<YYYY-MM-DD>.zip`, with `.cifrado` after it when it is encrypted. */
  name: string;
  bytes: number;
  encrypted: boolean;
  space: { id: number; slug: string; name: string };
  cases: number;
  /** The files it has, and how many attachments go without theirs, which was not there. */
  attachments: number;
  missingFiles: number;
}

/** What is read of the space in one transaction, for the manifest and for the files. */
interface Rows {
  space: Manifest['space'];
  tables: Record<TableName, TableFacts>;
  storedNames: string[];
}

/**
 * Makes the package of a space (docs/multi-tenant.md 6.2; package-format.ts says what is in it). The rows are
 * read in one transaction that sees the space as it was at its start, whatever happens meanwhile, and go
 * straight into the ZIP, a page at a time; the files of the attachments go after it, so a slow disk does not
 * keep it open. One that somebody removes in between goes missing, as one that was not there.
 *
 * As the console (`withSpace` with `{ console: true }`): the authors of the cases include superadmins who are not
 * any more and were never members, and only the console sees them.
 */
@Injectable()
export class SpaceExporter {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly audit: AuditService,
  ) {}

  /**
   * Exports the space `spaceId`, suspended or not, and records it. One that fails, or that `signal` stops, leaves no
   * file and no record. 404 for a space that
   * is not there, and 409 for one being imported, when the folder already has a file with that name, or when the
   * disk has no room for it.
   */
  async export(spaceId: number, options: ExportOptions): Promise<ExportedPackage> {
    const { passphrase, passwords = false, signal } = options;
    if (passwords && !passphrase) throw new BadRequestException('Las contraseñas solo se incluyen en un paquete cifrado con una frase de paso.');
    const [{ slug, name }, weight] = await this.inSpace(spaceId, async (tx) => [await spaceOf(tx, spaceId), await weightOf(tx, spaceId)] as const);
    const fileName = `soporte-${slug}-${formatDateOnly(todayDateOnly())}.zip${passphrase ? '.cifrado' : ''}`;
    await refuseFullDisk(options.folder, weight, 'el paquete');
    const path = join(options.folder, fileName);
    const file = await newFile(path, fileName);
    try {
      const { manifest, missingFiles } = await this.write(spaceId, file, options);
      const exported: ExportedPackage = {
        path,
        name: fileName,
        bytes: (await stat(path)).size,
        encrypted: passphrase !== undefined,
        space: { id: spaceId, slug, name },
        cases: manifest.tables.Ticket.rows,
        attachments: manifest.attachments.rows,
        missingFiles,
      };
      signal?.throwIfAborted();
      await this.inSpace(spaceId, async (tx) => {
        await options.authorize?.(tx);
        const { cases, attachments } = exported;
        const details = { slug, name, encrypted: exported.encrypted, passwords, cases, attachments, missingFiles };
        await this.audit.record(tx, { action: 'space.exported', actor: options.actor, target: { type: 'space', id: spaceId }, details });
        // Stopped while it waited for its turn: the record goes with the package.
        signal?.throwIfAborted();
      });
      return exported;
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
  }

  /** Writes the package in `target`, and closes it. */
  private async write(spaceId: number, target: FileHandle, options: ExportOptions): Promise<{ manifest: Manifest; missingFiles: number }> {
    const { passphrase, passwords = false } = options;
    const zip = new PackageZip(options.signal);
    const file = target.createWriteStream();
    const bytes = zip.output as AsyncIterable<Buffer>;
    const written = passphrase === undefined ? pipeline(bytes, file) : pipeline(encrypted(bytes, passphrase), file);
    // A disk that is full stops the writing: what is being read stops too, and the failure told is the one of the disk.
    const failed = written.then(() => undefined, (error: unknown) => (zip.abort(error), { error }));
    try {
      const { space, tables, storedNames } = await this.rows(spaceId, zip, options);
      const { files, missing } = await this.files(spaceId, zip, storedNames, options);
      const listed = await zip.add(FILE_LIST, files.map((file) => Buffer.from(`${JSON.stringify(file)}\n`)));
      const manifest: Manifest = {
        format: PACKAGE_FORMAT,
        version: PACKAGE_VERSION,
        app: appVersion(),
        migration: PACKAGE_MIGRATION,
        createdAt: new Date().toISOString(),
        space,
        includes: { passwords },
        tables,
        attachments: { rows: files.length, ...listed },
      };
      await zip.add(MANIFEST, [Buffer.from(JSON.stringify(manifest))]);
      zip.end();
      await written;
      return { manifest, missingFiles: missing };
    } catch (error) {
      zip.abort(error);
      throw (await failed)?.error ?? error;
    }
  }

  /** The rows of every table into `zip`, all of them as they were when it began. */
  private rows(spaceId: number, zip: PackageZip, options: ExportOptions): Promise<Rows> {
    const work = async (tx: ScopedTx): Promise<Rows> => {
      const { slug, name } = await spaceOf(tx, spaceId);
      const reader = new RowReader(tx, spaceId, options.passwords === true, await travelling(tx, spaceId));
      const storedNames: string[] = [];
      const tables = {} as Record<TableName, TableFacts>;
      let done = 0;
      for (const table of TABLE_NAMES) {
        let rows = 0;
        const pages = async function* (): AsyncGenerator<Buffer> {
          for await (const page of reader.pages(table)) {
            rows += page.length;
            if (table === 'Attachment') storedNames.push(...(page as RowOf<'Attachment'>[]).map((row) => row.storedName));
            yield Buffer.from(page.map((row) => `${JSON.stringify(row)}\n`).join(''));
            options.onProgress?.({ step: 'rows', done: (done += page.length), total: null });
          }
        };
        const { bytes, sha256 } = await zip.add(dataEntry(table), pages());
        tables[table] = { rows, bytes, sha256 };
      }
      return { space: { slug, name, lastTicketNumber: await lastNumber(tx, spaceId) }, tables, storedNames };
    };
    return this.inSpace(spaceId, work, { timeout: READ_TIMEOUT_MS, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  /** The file of each attachment into `zip`, as it is. */
  private async files(spaceId: number, zip: PackageZip, storedNames: readonly string[], { onProgress }: ExportOptions): Promise<{ files: FileFacts[]; missing: number }> {
    const files: FileFacts[] = [];
    for (const [index, name] of storedNames.entries()) {
      const file = await storedFile(spaceId, name);
      if (file) {
        // It closes the file, whether it reads all of it or not.
        const { bytes, sha256 } = await zip.add(attachmentEntry(name), file.content, { compress: false });
        files.push({ name, bytes, sha256 });
      }
      onProgress?.({ step: 'files', done: index + 1, total: storedNames.length });
    }
    return { files, missing: storedNames.length - files.length };
  }

  private inSpace<T>(spaceId: number, work: (tx: ScopedTx) => Promise<T>, options?: Parameters<TenantPrisma['tenantTransaction']>[1]): Promise<T> {
    return withSpace(spaceId, () => this.prisma.tenantTransaction(work, options), { console: true });
  }
}

/** `path` open to be written, for the owner of the process alone: whoever may read the folder is not who may read the package. Never one that was there. */
async function newFile(path: string, name: string): Promise<FileHandle> {
  try {
    return await open(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ConflictException(`Ya hay un archivo «${name}» en esa carpeta. Muévelo, o elige otra.`);
    throw error;
  }
}

/** The stored file of an attachment, open, or null when there is none. */
async function storedFile(spaceId: number, name: string): Promise<{ content: AsyncIterable<Buffer> } | null> {
  if (!isStoredName(name)) return null;
  try {
    const file = await open(await locateStoredFile(spaceId, name), 'r');
    return { content: file.createReadStream() as AsyncIterable<Buffer> };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** The ZIP of a package as it is written: one entry after another, each with its size and its hash. */
class PackageZip {
  private readonly zip = new ZipFile();
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;

  constructor(signal?: AbortSignal) {
    this.signal = signal ? AbortSignal.any([signal, this.stop.signal]) : this.stop.signal;
    this.zip.on('error', (error) => this.abort(error));
  }

  get output(): NodeJS.ReadableStream {
    return this.zip.outputStream;
  }

  /** Adds the entry `name` with `content`, and answers once all of it is in. */
  async add(name: string, content: Iterable<Buffer> | AsyncIterable<Buffer>, { compress = true } = {}): Promise<{ bytes: number; sha256: string }> {
    const hash = createHash('sha256');
    let bytes = 0;
    const metered = async function* (parts: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
      for await (const part of parts) {
        hash.update(part);
        bytes += part.length;
        yield part;
      }
    };
    const entry = new PassThrough();
    this.zip.addReadStream(entry, name, { compress });
    await pipeline(content, metered, entry, { signal: this.signal });
    return { bytes, sha256: hash.digest('hex') };
  }

  end(): void {
    this.zip.end();
  }

  /** Nothing else goes in: what is being added fails, and so does who reads the output. */
  abort(reason: unknown): void {
    this.stop.abort(reason);
    (this.zip.outputStream as PassThrough).destroy(reason instanceof Error ? reason : new Error(String(reason)));
  }
}

/** What the files of the attachments weigh, which is most of what a package does: they go in as they are. In SQL: the client reads a sum of `Int` as one, and 2 GB do not fit. */
async function weightOf(tx: ScopedTx, spaceId: number): Promise<number> {
  const [{ bytes }] = await tx.$queryRaw<{ bytes: number }[]>`SELECT COALESCE(sum("size"), 0)::float8 AS bytes FROM "Attachment" WHERE "spaceId" = ${spaceId}::int`;
  return bytes;
}

/** The ids of the users that travel, in order: who is or was in the space, and who wrote something in it without being in it. */
async function travelling(tx: ScopedTx, spaceId: number): Promise<number[]> {
  const where = { spaceId };
  const found = [
    ...(await tx.membership.findMany({ where, select: { userId: true } })).map(({ userId }) => userId),
    ...(await tx.ticket.groupBy({ by: ['createdById'], where })).map(({ createdById }) => createdById),
    ...(await tx.ticketNote.groupBy({ by: ['authorId'], where })).map(({ authorId }) => authorId),
    ...(await tx.ticketHistory.groupBy({ by: ['userId'], where })).map(({ userId }) => userId),
  ];
  return [...new Set(found.filter((id) => id !== null))].sort((a, b) => a - b);
}

/**
 * The highest number a case of the space ever got: its counter or, with only one space, whose numbers are the
 * ids of the cases, the last id given. Never less than the highest one there is.
 */
async function lastNumber(tx: ScopedTx, spaceId: number): Promise<number> {
  const { lastTicketNumber } = await tx.space.findUniqueOrThrow({ where: { id: spaceId }, select: { lastTicketNumber: true } });
  if (lastTicketNumber !== null) return lastTicketNumber;
  const [{ last }] = await tx.$queryRaw<{ last: number }[]>`
    SELECT GREATEST(
      (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM "Ticket_id_seq"),
      (SELECT COALESCE(max("number"), 0) FROM "Ticket" WHERE "spaceId" = ${spaceId}::int)
    )::int AS last`;
  return last;
}

type Row = Record<string, unknown>;

/** What the reader needs of a model of the client, the same of all of them. */
interface Model {
  findMany(args: { where: object; select: Record<string, true>; orderBy: Record<string, 'asc'>[]; take?: number }): Promise<Row[]>;
}

/** Reads the rows of each table of the space as they travel, a page at a time. */
class RowReader {
  constructor(
    private readonly tx: ScopedTx,
    private readonly spaceId: number,
    private readonly passwords: boolean,
    private readonly userIds: readonly number[],
  ) {}

  async *pages(table: TableName): AsyncGenerator<RowOf<TableName>[]> {
    const pages = table === 'User' ? this.users() : table === 'UserPreference' ? this.preferences() : this.byKey(table);
    for await (const page of pages) yield page.map((row) => travelRow(table, row));
  }

  /**
   * The users go by their ids: User is not a table of the space. The only passwords are the ones of who is in it:
   * who only wrote in it, or was taken out, has an account that is not of this space, and the one of a superadmin
   * is of the whole installation.
   */
  private async *users(): AsyncGenerator<Row[]> {
    for (const ids of chunks(this.userIds)) {
      const select = { ...columnsOf('User'), passwordHash: this.passwords };
      const page = await this.tx.user.findMany({ where: { id: { in: ids } }, select, orderBy: { id: 'asc' } });
      const own = this.passwords ? await this.withPassword(ids) : new Set<number>();
      yield page.map((row) => ({ ...row, passwordHash: own.has(row.id) ? row.passwordHash : null }));
    }
  }

  /** The ones of `ids` whose password may travel. */
  private async withPassword(ids: number[]): Promise<Set<number>> {
    const where = { spaceId: this.spaceId, userId: { in: ids }, removedAt: null, user: { isSuperadmin: false } };
    return new Set((await this.tx.membership.findMany({ where, select: { userId: true } })).map(({ userId }) => userId));
  }

  /**
   * With the text of their JSON, which the client would give already read, and write in another way. Without the
   * one with the last alert each one read, whose id is of this installation.
   */
  private async *preferences(): AsyncGenerator<Row[]> {
    for (const ids of chunks(this.userIds)) {
      yield await this.tx.$queryRaw<Row[]>`
        SELECT "userId", "key", "value"::text AS "value", "updatedAt" FROM "UserPreference"
        WHERE "spaceId" = ${this.spaceId}::int AND "userId" = ANY(${ids}::int[]) AND "key" <> ${READ_KEY} ORDER BY "userId", "key"`;
    }
  }

  /** Any other table, in the order of its key and from the row after the last one read. The ones whose key is no id have a handful of rows. */
  private async *byKey(table: TableName): AsyncGenerator<Row[]> {
    const model = this.tx[uncapitalized(table)] as unknown as Model;
    const { key, columns } = TABLES[table] as { key: readonly string[]; columns: Record<string, { kind: string }> };
    const query = { select: columnsOf(table), orderBy: key.map((column) => ({ [column]: 'asc' as const })) };
    const paged = columns[key[0]].kind === 'id';
    let last: Row | null = null;
    for (;;) {
      const where: object = { spaceId: this.spaceId, ...(last && after(key, last)) };
      const page: Row[] = await model.findMany({ where, ...query, ...(paged && { take: ROWS_PER_PAGE }) });
      if (page.length) yield page;
      if (!paged || page.length < ROWS_PER_PAGE) return;
      last = page[page.length - 1];
    }
  }
}

/** The rows after `last` in the order of `key`, which has one id or two. The first one on its own lets the index skip what was read. */
function after([first, second]: readonly string[], last: Row): object {
  if (!second) return { [first]: { gt: last[first] } };
  return { [first]: { gte: last[first] }, OR: [{ [first]: { gt: last[first] } }, { [second]: { gt: last[second] } }] };
}

const uncapitalized = <T extends string>(name: T) => `${name[0].toLowerCase()}${name.slice(1)}` as Uncapitalize<T>;

/** Every column of `table` that travels, for a `select`. */
const columnsOf = <T extends TableName>(table: T) => Object.fromEntries(Object.keys(TABLES[table].columns).map((column) => [column, true])) as Record<keyof RowOf<T>, true>;

function* chunks(ids: readonly number[]): Generator<number[]> {
  for (let from = 0; from < ids.length; from += ROWS_PER_PAGE) yield ids.slice(from, from + ROWS_PER_PAGE);
}

/** A row of the client as package-format.ts has it. */
function travelRow(table: TableName, row: Row): RowOf<TableName> {
  const written = Object.entries<{ kind: string }>(TABLES[table].columns).map(([column, { kind }]) => {
    const value = row[column];
    if (value instanceof Date) return [column, kind === 'date' ? formatDateOnly(value) : value.toISOString()];
    if (kind === 'permissions') return [column, (value as Parameters<typeof permissionKey>[0][]).map(permissionKey)];
    return [column, value];
  });
  return Object.fromEntries(written) as RowOf<TableName>;
}
