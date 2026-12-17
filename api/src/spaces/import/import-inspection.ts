import { plainText } from '../../common/plain-text';
import { isStoredName } from '../../tickets/upload-dir';
import { LAST_NUMBER_MAX, PackageError, TABLE_NAMES, references, uniqueKeys } from '../package/package-format';
import type { RowOf, TableName } from '../package/package-format';
import type { ImportSource } from './import-source';

/** What has been read: first the rows of every table, and then the files of the attachments. `total` is null for the rows. */
export interface InspectionProgress {
  step: 'rows' | 'files';
  done: number;
  total: number | null;
}

/** What an import knows of its source before it writes anything. */
export interface Inspection {
  counts: Readonly<Record<TableName, number>>;
  /** The ids of each table that has them, in order: the new ones are given in the same order (SpaceImporter). */
  ids: Readonly<Partial<Record<TableName, Int32Array>>>;
  users: RowOf<'User'>[];
  roles: RowOf<'SpaceRole'>[];
  /** By the id of the user. One without any only wrote something in the space. */
  memberships: ReadonlyMap<number, RowOf<'Membership'>>;
  modules: RowOf<'SystemModule'>[];
  providers: string[];
  /**
   * The attachments whose file is there, what those files weigh, and how many have none. `damaged`: how many of the
   * found ones do not weigh what their row says. A copy that was cut leaves them so, and they are brought as they are.
   */
  files: { found: number; bytes: number; missing: number; damaged: number };
  /** The highest number of a case. */
  lastNumber: number;
}

/** The tables whose rows are few, and are kept whole. */
type Kept = { [T in 'User' | 'SpaceRole' | 'Membership' | 'SystemModule' | 'AiProviderConfig']: RowOf<T>[] };

/**
 * The most rows of the tables a space has few of. Their rows, or the texts no two of them have alike, are kept in
 * memory, shown in the preview or written one by one, so the limit of any table (`PackageLimits.rows`) is too high for them.
 */
const FEW: Readonly<Partial<Record<TableName, { most: number; what: string }>>> = {
  User: { most: 5_000, what: 'usuarios' },
  SpaceRole: { most: 1_000, what: 'roles' },
  Company: { most: 50_000, what: 'empresas' },
  Assignee: { most: 5_000, what: 'responsables' },
  SupportType: { most: 5_000, what: 'tipos de soporte' },
  SystemModule: { most: 5_000, what: 'módulos' },
  Setting: { most: 1_000, what: 'ajustes' },
  UserPreference: { most: 100_000, what: 'preferencias' },
  AiProviderConfig: { most: 100, what: 'proveedores de IA' },
};

const damaged = (what: string): PackageError => new PackageError(`El archivo está dañado: ${what}. No se importa.`);

/**
 * Reads the whole of `source`, which checks every row and every hash as it goes (docs/multi-tenant.md 6.2), and
 * then what no row says on its own: that each id is there once, that each reference names a row there is, that
 * no two rows have what the database wants of only one (two companies with the same name, two cases with the same
 * number), and that the modules hang from one another without a circle. Throws `PackageError` for the first thing
 * that is wrong: an import that begins has nothing left to find out.
 */
export async function inspect(source: ImportSource, { signal, onProgress }: { signal?: AbortSignal; onProgress?: (progress: InspectionProgress) => void } = {}): Promise<Inspection> {
  const counts = {} as Record<TableName, number>;
  const ids: Partial<Record<TableName, Int32Array>> = {};
  const known = new Map<TableName, ReadonlySet<number>>();
  const kept: Kept = { User: [], SpaceRole: [], Membership: [], SystemModule: [], AiProviderConfig: [] };
  /** What each file should weigh, by its name. */
  const sizes = new Map<string, number>();
  let lastNumber = 0;
  const named = new Set<TableName>(TABLE_NAMES.flatMap((table) => references(table).map(([, of]) => of)));
  let done = 0;

  for (const table of TABLE_NAMES) {
    const own: number[] = [];
    const refs = references(table).filter(([, of]) => of !== table);
    const alike = uniqueKeys(table).map((columns) => new Alike(table, columns));
    const few = FEW[table];
    for await (const row of source.rows(table) as AsyncIterable<Record<string, unknown>>) {
      signal?.throwIfAborted();
      if (few && (counts[table] ?? 0) >= few.most) throw new PackageError(`El archivo tiene más de ${few.most} ${few.what}, los que se pueden importar. No se importa.`);
      if ('id' in row) own.push(row.id as number);
      for (const one of alike) one.add(row);
      for (const [column, of] of refs) {
        const id = row[column] as number | null;
        if (id !== null && !known.get(of)?.has(id)) throw damaged(`una fila de ${table} nombra una de ${of} que no está`);
      }
      if (Object.hasOwn(kept, table)) (kept[table as keyof Kept] as object[]).push(row);
      if (table === 'Ticket') {
        if ((row.number as number) < 1) throw damaged('hay un caso sin número');
        lastNumber = Math.max(lastNumber, row.number as number);
      }
      if (table === 'Attachment') {
        if (!isStoredName(row.storedName as string)) throw damaged('nombra un adjunto que no puede ser');
        sizes.set(row.storedName as string, row.size as number);
      }
      done += 1;
      if (done % 1000 === 0) onProgress?.({ step: 'rows', done, total: null });
      counts[table] = (counts[table] ?? 0) + 1;
    }
    counts[table] ??= 0;
    if (own.length) {
      const sorted = Int32Array.from(own).sort();
      if (sorted.some((id, index) => index > 0 && id === sorted[index - 1])) throw damaged(`hay dos filas de ${table} con el mismo id`);
      ids[table] = sorted;
    }
    if (named.has(table)) known.set(table, new Set(own));
  }
  onProgress?.({ step: 'rows', done, total: null });
  // The one of a package was checked with its manifest, and the sequence of v1 has nobody else to look at it.
  if (source.facts.lastTicketNumber > LAST_NUMBER_MAX) throw damaged(`el número de su último caso (${source.facts.lastTicketNumber}) es demasiado alto`);
  checkModules(kept.SystemModule);
  return {
    counts,
    ids,
    users: kept.User,
    roles: kept.SpaceRole,
    memberships: new Map(kept.Membership.map((membership) => [membership.userId, membership])),
    modules: kept.SystemModule,
    providers: kept.AiProviderConfig.map(({ provider }) => provider),
    files: await checkFiles(source, sizes, { signal, onProgress }),
    lastNumber,
  };
}

/** The values of `columns` in the rows of `table`, which no two of them have alike: the database would refuse the second. */
class Alike {
  private readonly seen = new Set<unknown>();

  constructor(
    private readonly table: TableName,
    private readonly columns: readonly string[],
  ) {}

  add(row: Readonly<Record<string, unknown>>): void {
    const values = this.columns.map((column) => row[column]);
    if (values.every((value) => value === null)) return;
    // Of several, the first one is an id or a null: no two lists of values are the same text.
    const value = values.length === 1 ? values[0] : values.join(' ');
    if (this.seen.has(value)) {
      const what = this.columns.map((column, index) => `${column} «${plainText(String(values[index]), 80)}»`).join(' y ');
      throw damaged(`hay dos filas de ${this.table} con lo mismo en ${what}`);
    }
    this.seen.add(value);
  }
}

/**
 * Reads each file to its end, which is where one that is not the one its source declares fails, and compares what it
 * weighs with its row: all there is to know of one next to a dump.
 */
async function checkFiles(source: ImportSource, sizes: ReadonlyMap<string, number>, { signal, onProgress }: Parameters<typeof inspect>[1] & object): Promise<Inspection['files']> {
  const files = { found: 0, bytes: 0, missing: 0, damaged: 0 };
  let done = 0;
  for (const [name, size] of sizes) {
    signal?.throwIfAborted();
    const file = await source.file(name);
    if (file) {
      files.found += 1;
      files.bytes += file.bytes;
      if (file.bytes !== size) files.damaged += 1;
      if (file.checked) for await (const part of file.read()) void part;
    } else files.missing += 1;
    onProgress?.({ step: 'files', done: ++done, total: sizes.size });
  }
  return files;
}

/** Refuses a module inside one that is not there, or inside itself at any depth. */
function checkModules(modules: readonly RowOf<'SystemModule'>[]): void {
  if (modulesByLevel(modules).reduce((count, level) => count + level.length, 0) !== modules.length) throw damaged('hay módulos que no cuelgan de ninguno que esté');
}

/** The modules in the order they can be written: the ones inside of none, the ones inside of those, and so on. One that hangs from nothing there is, or from itself, is in no level. */
export function modulesByLevel(modules: readonly RowOf<'SystemModule'>[]): RowOf<'SystemModule'>[][] {
  const inside = new Map<number | null, RowOf<'SystemModule'>[]>();
  for (const one of modules) {
    const others = inside.get(one.parentId);
    if (others) others.push(one);
    else inside.set(one.parentId, [one]);
  }
  const levels: RowOf<'SystemModule'>[][] = [];
  for (let level = inside.get(null) ?? []; level.length; level = level.flatMap(({ id }) => inside.get(id) ?? [])) levels.push(level);
  return levels;
}
