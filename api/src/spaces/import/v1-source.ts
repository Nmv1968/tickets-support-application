import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { SystemRole } from '@prisma/client';
import { searchKey } from '../../common/labels';
import { isStoredName } from '../../tickets/upload-dir';
import { refuseFullDisk } from '../package/free-disk';
import { lines } from '../package/lines';
import { PACKAGE_LIMITS, PackageError, TABLES, V1_MIGRATION, checkedRow, rowBytes } from '../package/package-format';
import type { PackageLimits, RowOf, TableName } from '../package/package-format';
import { SYSTEM_ROLE_NAMES } from '../space-provisioner';
import { copyEvents } from './copy-parser';
import type { ImportSource, SourceFacts, SourceFile } from './import-source';
import type { PgRestore } from './pg-restore';

/** The folder of the files in a backup of v1 (backup/backup.sh of v1.0.0). */
export const V1_FILES = 'adjuntos';

/** Where the files of a backup of v1 are: a folder, a ZIP, or nowhere, when there is only the dump. */
export interface V1Files {
  file(storedName: string): Promise<SourceFile | null>;
  close(): Promise<void>;
}

export const NO_FILES: V1Files = { file: () => Promise.resolve(null), close: () => Promise.resolve() };

/** Where each system role is in the rows this makes: v1 had the role in the user, and no table of them. */
const ROLE_IDS: Readonly<Record<SystemRole, number>> = { ADMIN: 1, AGENT: 2 };

/** The tables of v1 that are read. Its roles, its memberships and its counter are made from what it had. */
const V1_TABLES = new Set<string>(Object.keys(TABLES).filter((table) => table !== 'SpaceRole' && table !== 'Membership'));

/** Of a dump made by hand of only some of the tables, or without the rows of one: `pg_dump` writes the block of an empty table too. */
const incomplete = (missing: Iterable<string>): PackageError =>
  new PackageError(`Al respaldo le faltan tablas: ${[...missing].join(', ')}. Haz otro de la base de datos completa, con todos sus datos, e importa ese.`);

const DAMAGED = 'El respaldo está dañado o no es de la versión 1.0.0: le falta lo que esa versión tiene. No se importa.';

type V1Row = Record<string, string | null>;

/**
 * The backup of an installation of v1.0.0, read as a package (docs/multi-tenant.md 6.2): its dump is written
 * out as text (`PgRestore`), never restored anywhere, and its rows go to files of the work folder as the ones
 * of `TABLES`. The passwords and the keys of AI it has stay out.
 */
export class V1Source implements ImportSource {
  private constructor(
    readonly facts: SourceFacts,
    private readonly folder: string,
    private readonly files: V1Files,
    private readonly limits: PackageLimits,
  ) {}

  /**
   * Reads the dump in `dump`, whose rows it leaves in `folder`: an empty one, of this import alone, that whoever
   * calls takes away. Refuses with `PackageError` a dump of another version, or of only some of its tables, with what
   * to do instead, and with a 409 one whose rows do not fit in the disk.
   */
  static async open(
    dump: string,
    files: V1Files,
    { folder, pgRestore, madeAt = null, signal, limits = PACKAGE_LIMITS }: { folder: string; pgRestore: PgRestore; madeAt?: Date | null; signal?: AbortSignal; limits?: PackageLimits },
  ): Promise<V1Source> {
    await checkVersion(pgRestore, dump, limits, signal);
    const spool = new Spool(folder);
    let last = 0;
    try {
      for (const name of Object.keys(TABLES) as TableName[]) await spool.start(name);
      let table: TableName | null = null;
      let columns: string[] = [];
      let count = 0;
      const missing = new Set(V1_TABLES);
      for await (const event of copyEvents(lines(pgRestore.read(dump, { signal }), limits.dumpLineBytes))) {
        if (event.type === 'sequence') {
          if (event.sequence === 'Ticket_id_seq') last = event.last;
        } else if (event.type === 'table') {
          table = V1_TABLES.has(event.table) ? (event.table as TableName) : null;
          missing.delete(event.table);
          columns = event.columns;
          count = 0;
        } else if (table) {
          count += 1;
          if (count > limits.rows) throw new PackageError(`El respaldo tiene más de ${limits.rows} filas de ${table}. No se importa.`);
          const row = Object.fromEntries(columns.map((column, index) => [column, event.values[index]]));
          const converted = v2Row(table, row, count);
          await spool.write(table, converted);
          if (table === 'Ticket') last = Math.max(last, (converted as RowOf<'Ticket'>).number);
          if (table === 'User') await spool.write('Membership', membershipOf(row, converted as RowOf<'User'>));
        }
      }
      if (missing.size) throw incomplete(missing);
      for (const systemKey of Object.values(SystemRole)) {
        const name = SYSTEM_ROLE_NAMES[systemKey];
        await spool.write('SpaceRole', { id: ROLE_IDS[systemKey], name, nameKey: searchKey(name), systemKey, permissions: [] });
      }
    } finally {
      await spool.close();
    }
    return new V1Source({ kind: 'v1', madeAt, app: '1.0.0', space: null, lastTicketNumber: last, passwords: false }, folder, files, limits);
  }

  async *rows<T extends TableName>(table: T): AsyncGenerator<RowOf<T>> {
    let count = 0;
    for await (const line of lines(createReadStream(spoolFile(this.folder, table)) as AsyncIterable<Buffer>, rowBytes(table))) {
      yield checkedRow(table, JSON.parse(line.toString('utf8')), ++count);
    }
  }

  file(storedName: string): Promise<SourceFile | null> {
    if (!isStoredName(storedName)) throw new PackageError('El respaldo nombra un adjunto que no puede ser. No se importa.');
    return this.files.file(storedName);
  }

  close(): Promise<void> {
    return this.files.close();
  }
}

/** How long the reading of its migrations may take: some rows, for which the rest of the file is passed over. */
const VERSION_TIMEOUT_MS = 2 * 60_000;

/** Refuses a dump that is not of v1.0.0, by the migrations it had, before the rest of it is read. */
async function checkVersion(pgRestore: PgRestore, dump: string, limits: PackageLimits, signal?: AbortSignal): Promise<void> {
  const applied = new Set<string>();
  let columns: string[] = [];
  for await (const event of copyEvents(lines(pgRestore.read(dump, { tables: ['_prisma_migrations'], timeoutMs: VERSION_TIMEOUT_MS, signal }), limits.dumpLineBytes))) {
    if (event.type === 'table') columns = event.columns;
    if (event.type !== 'row') continue;
    const row = Object.fromEntries(columns.map((column, index) => [column, event.values[index]]));
    if (row.migration_name && row.finished_at && !row.rolled_back_at) applied.add(row.migration_name);
    if (applied.size > 10_000) break;
  }
  if (applied.size === 0) throw new PackageError('El archivo es un respaldo de PostgreSQL, pero no de Soporte. No se importa.');
  if ([...applied].some((name) => name > V1_MIGRATION)) {
    throw new PackageError('El respaldo es de una versión 2 de Soporte. Exporta el espacio desde la consola de esa instalación e importa ese paquete.');
  }
  if (!applied.has(V1_MIGRATION)) throw new PackageError('El respaldo es de una versión anterior a la 1.0.0. Actualiza esa instalación a la 1.0.0 primero y haz un respaldo nuevo.');
}

/** What v2 has and v1 did not, from the row of v1. */
const ADDED: { [T in TableName]?: (row: V1Row) => object } = {
  // Until the second space, the number of a case was its id.
  Ticket: (row) => ({ number: Number(row.id) }),
  User: () => ({ passwordHash: null, isAssistant: false, mustChangePassword: true }),
};

/** The `count`th row of `table` in the dump, as the same table of v2. */
function v2Row<T extends TableName>(table: T, row: V1Row, count: number): RowOf<T> {
  const read = Object.entries<{ kind: string }>(TABLES[table].columns).flatMap(([column, { kind }]): [string, unknown][] => {
    const value = row[column];
    return value === undefined ? [] : [[column, value === null ? null : v2Value(kind, value)]];
  });
  try {
    return checkedRow(table, { ...Object.fromEntries(read), ...ADDED[table]?.(row) }, count);
  } catch (error) {
    // What it says is of a package. Only a dump changed by hand gets here.
    throw error instanceof PackageError ? new PackageError(DAMAGED, null, { cause: error }) : error;
  }
}

/** One value, from the text PostgreSQL writes it as. */
function v2Value(kind: string, value: string): unknown {
  switch (kind) {
    case 'id':
    case 'count':
      return /^\d{1,10}$/.test(value) ? Number(value) : value;
    case 'bool':
      return value === 't' ? true : value === 'f' ? false : value;
    case 'time':
      return isoTime(value);
    default:
      return value;
  }
}

/** `2026-11-18 09:30:00.12`, in UTC as Prisma keeps it, as `2026-11-18T09:30:00.120Z`. Anything else as it is, which no time is. */
function isoTime(value: string): string {
  const [, day, time, fraction = ''] = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?$/.exec(value) ?? [];
  return day ? `${day}T${time}.${fraction.padEnd(3, '0')}Z` : value;
}

/** The membership the update to v2 would give a user of v1 (20261215120000_roles_memberships). */
function membershipOf(row: V1Row, user: RowOf<'User'>): RowOf<'Membership'> {
  const roleId = Object.hasOwn(ROLE_IDS, row.role ?? '') ? ROLE_IDS[row.role as SystemRole] : undefined;
  if (roleId === undefined) throw new PackageError(DAMAGED);
  return { userId: user.id, roleId, active: user.active, removedAt: null, createdAt: user.createdAt };
}

const spoolFile = (folder: string, table: TableName): string => join(folder, `${table}.jsonl`);

/** How much of a table is in memory before it goes to its file. */
const SPOOL_BYTES = 256 * 1024;

/** How much is written between one look at the disk and the next: nobody knows what the rows of a dump weigh until they are out of it. */
export const DISK_LOOK_BYTES = 32 * 1024 * 1024;

/** The rows of each table as they are read, each table in its file. */
class Spool {
  private readonly tables = new Map<TableName, { file: FileHandle; pending: string[]; bytes: number }>();
  /** What may be written before the disk is looked at again. */
  private room = 0;

  constructor(private readonly folder: string) {}

  async start(table: TableName): Promise<void> {
    this.tables.set(table, { file: await open(spoolFile(this.folder, table), 'wx', 0o600), pending: [], bytes: 0 });
  }

  async write<T extends TableName>(table: T, row: RowOf<T>): Promise<void> {
    const to = this.tables.get(table)!;
    const line = `${JSON.stringify(row)}\n`;
    to.pending.push(line);
    to.bytes += line.length;
    if (to.bytes > SPOOL_BYTES) await this.flush(table);
  }

  async close(): Promise<void> {
    for (const [table, { file }] of this.tables) {
      try {
        await this.flush(table);
      } finally {
        await file.close();
      }
    }
  }

  private async flush(table: TableName): Promise<void> {
    const to = this.tables.get(table)!;
    const text = to.pending.join('');
    to.pending = [];
    to.bytes = 0;
    if (!text) return;
    const bytes = Buffer.byteLength(text);
    if (bytes > this.room) {
      this.room = Math.max(bytes, DISK_LOOK_BYTES);
      await refuseFullDisk(this.folder, this.room, 'las filas del respaldo');
    }
    this.room -= bytes;
    await to.file.appendFile(text);
  }
}
