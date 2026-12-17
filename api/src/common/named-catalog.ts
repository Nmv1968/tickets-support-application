import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { CatalogEntry, NamedCatalogEntity } from '../audit/actions';
import type { AuditService } from '../audit/audit.service';
import { currentSpaceId } from '../spaces/current-space';
import { lockEdit } from '../spaces/edit-lock';
import type { ScopedClient, ScopedTx, TenantPrisma } from '../spaces/tenant-prisma';
import type { AuthUser } from './auth';
import { changedFields } from './changed-fields';
import { searchKey } from './labels';
import type { PermissionKey } from './permissions';
import { violatesUnique } from './prisma-exception.filter';

// The catalogs of names: the companies, the responsibles and the support types. A case points at
// their entries, which cannot repeat a name, are deactivated instead of deleted while a case has
// them, and are answered with the number of cases that do. `NamedCatalogService` is all of that,
// once; each catalog sets it up with its `NamedCatalogRules`: its table, its texts, and what it
// stores besides the name. Each space has its own catalogs: every call names the space of the
// request, and an entry of another space is not there, as one that does not exist.

/** A name as the catalogs keep it: without spaces around it, and with single spaces inside. */
export function tidyName(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** A name that the cases or the reports already use for something else: no entry can be called so. */
export interface ReservedName {
  /** True for that name, however it is written. */
  means: (name: string) => boolean;
  /** Why the name is refused, in the 400. */
  refusal: (name: string) => string;
}

/**
 * The label the reports give the cases without an entry of the catalog ("Sin tipo", "Sin módulo"),
 * as a reserved name: an entry called so would give them two rows with the same label and
 * different counts. `one` is how the refusal names an entry: "un tipo de soporte".
 */
export function labelOfNone(label: string, one: string): ReservedName {
  return {
    means: (name) => searchKey(name) === searchKey(label),
    refusal: (name) => `"${name}" no puede ser el nombre de ${one}: en los reportes ya significa que el caso no tiene ninguno`,
  };
}

/**
 * The name a request sent, as the catalog will store it: `tidy` applied, `tidyName` unless the
 * catalog says otherwise. Null when none was sent: `@IsOptional()` lets a null through, and no
 * name can be empty. A reserved name is refused with a 400.
 */
export function usableName(sent: string | null | undefined, reserved?: ReservedName, tidy: (text: string) => string = tidyName): string | null {
  const name = sent ? tidy(sent) : '';
  if (!name) return null;
  if (reserved?.means(name)) throw new BadRequestException(reserved.refusal(name));
  return name;
}

/** The name of a new entry, which it cannot go without: as `usableName`, and a 400 when none was sent. */
export function requiredName(sent: string | null | undefined, reserved?: ReservedName, tidy?: (text: string) => string): string {
  const name = usableName(sent, reserved, tidy);
  if (!name) throw new BadRequestException('El nombre es obligatorio');
  return name;
}

/** The cases of an entry, which every answer counts and a delete looks at. */
export const WITH_CASES = { _count: { select: { tickets: true } } } as const;

/** What the catalogs read of each entry besides its columns: its cases, and what the rules of one add (`NamedCatalogRules.include`). */
type EntryInclude = typeof WITH_CASES;

/** An entry as the catalogs read it, with the number of its cases. */
export interface CountedEntry {
  id: number;
  name: string;
  active: boolean;
  _count: { tickets: number };
}

/** An entry as the API answers it. A catalog with fields of its own adds them, as the colour of a type. */
export interface NamedEntryDto {
  id: number;
  name: string;
  /** False keeps it on the cases that have it and takes it out of the lists for new ones. */
  active: boolean;
  /** Cases that have it, open or closed. With any, it cannot be deleted. Left out for who may not know it (`COUNT_CASES`). */
  tickets?: number;
}

/**
 * With any of these, the list says how many cases each entry has: who sees the cases or their figures, and
 * who edits the catalogs, where an entry with cases cannot be deleted. The list itself is of every member:
 * a role without them is not told how many cases a company reports (docs/multi-tenant.md 4).
 */
const COUNT_CASES: readonly PermissionKey[] = ['casos.ver', 'dashboard.ver', 'catalogos.editar'];

/** The answer for `row`. The fields of its own of a catalog (`extra`) go after the name, where the API has always had them. */
export function entryDto(row: CountedEntry): NamedEntryDto;
export function entryDto<Extra extends object>(row: CountedEntry, extra: Extra): NamedEntryDto & Extra;
export function entryDto(row: CountedEntry, extra: object = {}): NamedEntryDto {
  return { id: row.id, name: row.name, ...extra, active: row.active, tickets: row._count.tickets };
}

/** What a request can send for any entry. A new one needs the name. */
export interface NamedInput {
  name?: string | null;
  active?: boolean | null;
}

/**
 * The column of a catalog that holds the key of each name, `searchKey(name)`: `sortKey` for the
 * companies, `nameKey` for the others. Its unique index is what keeps a name from repeating.
 */
export type NameKeyColumn = 'sortKey' | 'nameKey';

/** An entry of a space: its id, and the space, which an entry of another space does not match. */
export interface EntryOfSpace {
  id: number;
  spaceId: number;
}

/** The entry of a space whose name has a key: what the unique index of the key of the name compares. */
export type NameOfSpace = { spaceId: number } & Partial<Record<NameKeyColumn, string>>;

/**
 * The calls the catalogs make on their tables. The entry with a name is read with `findFirst`: the
 * unique index of the key of the name is per space, so the key alone is no unique key for
 * `findUnique`, and Prisma would refuse it at run time, with a 500 in place of the 409.
 */
export interface NamedTable<Row extends CountedEntry> {
  findMany(args: { where: { spaceId: number }; include: EntryInclude }): Promise<Row[]>;
  findUnique(args: { where: EntryOfSpace; include: EntryInclude }): Promise<Row | null>;
  findFirst(args: { where: NameOfSpace; select: { active: true } }): Promise<{ active: boolean } | null>;
  create(args: { data: { name: string; spaceId: number }; include: EntryInclude }): Promise<Row>;
  update(args: { where: EntryOfSpace; data: { name?: string; active?: boolean }; include: EntryInclude }): Promise<Row>;
  delete(args: { where: EntryOfSpace }): Promise<unknown>;
}

/**
 * A table of the Prisma client as `NamedCatalogService` calls it: `company`, `assignee` or
 * `supportType`, of TenantPrisma or of the `tx` of a `tenantTransaction`. Prisma's methods are
 * generic over their arguments, and TypeScript does not compare them with plain signatures, so this
 * is the one place where the two meet unchecked. What a catalog writes is checked where it is built,
 * against the input types of its table: see `newEntry` and `edit` of each catalog.
 */
export function namedTable<Row extends CountedEntry>(table: ScopedClient['company' | 'assignee' | 'supportType']): NamedTable<Row> {
  return table as unknown as NamedTable<Row>;
}

/**
 * How long the transaction of a rename with `renameWrites` may run before it is rolled back (P2028,
 * a 503). The rewrite of the cases of a company is one statement over all of them, which the role of
 * the API lets run 30 s (`statement_timeout`, `APP_ROLE_TIMEOUTS` of db-roles.ts), as long as it had
 * while it went in a batch, without a limit of its own. On PostgreSQL 17 on a development machine, a
 * company with 100 000 cases took some 3.4 s: the 5 s of a `tenantTransaction` that gives none would
 * leave little margin on a slower server.
 */
export const RENAME_TRANSACTION_TIMEOUT = 30_000;

/** The columns `data` writes: Prisma leaves out the undefined ones. */
const sentOf = (data: object): object => Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));

/** What makes each catalog of names what it is. */
export interface NamedCatalogRules<Row extends CountedEntry, Dto, Input extends NamedInput> {
  /** Its model, as Prisma names it in an error. */
  model: Prisma.ModelName;
  /** Its table, in TenantPrisma or in the `tx` of a transaction. */
  table: (db: ScopedClient) => NamedTable<Row>;
  /** Its column with the key of the name. `newEntry` and `edit` write it next to every name. */
  key: NameKeyColumn;
  /**
   * The columns a new entry is stored with: the name, its key, and what goes with them, all but its
   * space, which the caller adds. Refuses with a 400 what a new entry needs and `input` lacks. The
   * import stores what a sheet adds with it too.
   */
  newEntry: (name: string, input: Input) => { name: string };
  /**
   * What an edit writes besides the name and the state: the columns that go with a new name, its
   * key among them (null: not renamed), and the fields of its own sent.
   */
  edit: (name: string | null, input: Input) => object;
  toDto: (row: Row) => Dto;
  /**
   * The relations each entry is read with besides its cases, for `toDto` and `audit.own`: the user a
   * responsible is linked to. Checked against the include of its table where it is written.
   */
  include?: Record<string, object>;
  /**
   * Checks what `input` links the entry to, which only the database can tell: the user of a responsible.
   * Runs in the transaction of the write, before it: for an edit, after the lock of the entry and the
   * reading of `before`, the entry as it is; for a new one, with null. Refuses with a 400 or a 409, and
   * answers what the entry will then hold that the columns written do not say, for its row of the audit.
   */
  checkWrite?: (tx: ScopedTx, input: Input, before: Row | null) => Promise<Partial<Row> | undefined>;
  /** A name that no entry can have, new or renamed. */
  reserved?: ReservedName;
  /**
   * Writes that a rename owes to the cases of the entry `entry`, done with `tx`: the transaction of
   * the rename, right after the entry took its new name. Answers how many cases it wrote.
   */
  renameWrites?: (tx: ScopedTx, entry: EntryOfSpace, name: string) => Promise<number>;
  /**
   * Writes that an edit owes to what hangs on what it changed, besides the cases of a rename: the notices of
   * the user a responsible is no longer linked to. Done with `tx`, the transaction of the edit, right after
   * the entry was written: `before` is the entry as it was, `after` as the edit leaves it. Answers what is
   * left to do once that transaction is committed, never before, as telling whom it changed something for;
   * none of it runs when the edit fails. A new entry has nothing hanging on it, and a deleted one had no case.
   */
  afterEdit?: (tx: ScopedTx, before: Row, after: Row) => Promise<(() => void) | undefined>;
  /** How the audit names its entries, and what it says of one besides the name and the state. */
  audit: { entity: NamedCatalogEntity; own?: (row: Row) => Omit<CatalogEntry, 'name' | 'active'> };
  messages: {
    /** The 404 of a delete of an entry that is not there. */
    missing: string;
    /** The 409 of a name that another entry has, for a new entry or a rename. */
    taken: string;
    /**
     * The same, when the other entry is deactivated: it is in none of the lists that offer one, so
     * whoever looks for the name finds nothing, tries to add it and has to be told where it is.
     */
    takenInactive: string;
    /** The 409 of a delete of an entry that `cases` cases have, with what to do instead. */
    inUse: (name: string, cases: number) => string;
  };
}

/**
 * A catalog of names: what its routes do, for any of them. Two entries cannot differ only in case,
 * accents or spaces (`searchKey`): the import and the assistants find them by name. The database
 * keeps them apart, with a unique index on the key of the name, and this turns its refusal into
 * the 409 of the catalog. Each write goes in one transaction with its row of the audit, and the edits of
 * one entry go one after the other (`lockEdit`). A catalog's service is this one, given its rules.
 */
export class NamedCatalogService<Row extends CountedEntry, Dto extends NamedEntryDto, Input extends NamedInput> {
  /** What each entry is read with. */
  private readonly include: EntryInclude;

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly audit: AuditService,
    private readonly rules: NamedCatalogRules<Row, Dto, Input>,
  ) {
    this.include = { ...WITH_CASES, ...rules.include };
  }

  /**
   * Every entry of the space, active first, then by name. The screens that register or edit a case offer the
   * active ones. With its number of cases only when `me` may know it (`COUNT_CASES`).
   */
  async list(me: Pick<AuthUser, 'permissions'>): Promise<Dto[]> {
    const rows = await this.rules.table(this.prisma).findMany({ where: { spaceId: currentSpaceId() }, include: this.include });
    const entries = rows.sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name, 'es')).map(this.rules.toDto);
    return COUNT_CASES.some((key) => me.permissions.includes(key)) ? entries : entries.map((entry) => ({ ...entry, tickets: undefined }));
  }

  async create(input: Input): Promise<Dto> {
    const spaceId = currentSpaceId();
    const name = requiredName(input.name, this.rules.reserved);
    const data = { ...this.rules.newEntry(name, input), spaceId };
    const { entity } = this.rules.audit;
    // "Crear empresa «X»" and the like are one click on the screens that register a case, so two
    // people with a case of the same new client send the same name at once. The index lets the
    // first one in, and the other is told the name is taken.
    const row = await this.unlessTaken(spaceId, name, () =>
      this.prisma.tenantTransaction(async (tx) => {
        await this.rules.checkWrite?.(tx, input, null);
        const created = await this.rules.table(tx).create({ data, include: this.include });
        await this.audit.record(tx, { action: `catalog.${entity}.created`, target: { type: entity, id: created.id }, details: this.audited(created) });
        return created;
      }),
    );
    return this.rules.toDto(row);
  }

  async update(id: number, input: Input): Promise<Dto> {
    const entry: EntryOfSpace = { id, spaceId: currentSpaceId() };
    const name = usableName(input.name, this.rules.reserved);
    // `@IsOptional()` lets a null through, and none of these columns can be empty: null means "not sent".
    const data = { name: name ?? undefined, ...this.rules.edit(name, input), active: input.active ?? undefined };
    const { entity } = this.rules.audit;
    const renameWrites = name === null ? undefined : this.rules.renameWrites;
    // One transaction: the entry never has its new name while its cases still carry the old one. A
    // name the index refuses rolls it back before the cases are touched, and the 409 is worked out
    // after it, outside: the refusal ended the transaction.
    const { updated, committed } = await this.unlessTaken(entry.spaceId, name, () =>
      this.prisma.tenantTransaction(
        async (tx) => {
          const table = this.rules.table(tx);
          await lockEdit(tx, entity, entry.spaceId, id);
          const before = await table.findUnique({ where: entry, include: this.include });
          const linked = before ? await this.rules.checkWrite?.(tx, input, before) : undefined;
          // An entry that is not there is the P2025 of this update, the 404.
          const updated = await table.update({ where: entry, data, include: this.include });
          const reindexedCases = name === null ? undefined : await renameWrites?.(tx, entry, name);
          const committed = before ? await this.rules.afterEdit?.(tx, before, updated) : undefined;
          // What this edit writes, and not `updated`, which has what another one stored meanwhile too.
          const changed = before && changedFields(this.audited(before), this.audited({ ...before, ...sentOf(data), ...linked }));
          if (changed) {
            const details = { ...changed, reindexedCases: changed.after.name === undefined ? undefined : reindexedCases };
            await this.audit.record(tx, { action: `catalog.${entity}.updated`, target: { type: entity, id }, details });
          }
          return { updated, committed };
        },
        renameWrites && { timeout: RENAME_TRANSACTION_TIMEOUT },
      ),
    );
    committed?.();
    return this.rules.toDto(updated);
  }

  /** Only an entry no case has: deleting it would leave those cases without it, and the history without the name. */
  async remove(id: number): Promise<void> {
    const entry: EntryOfSpace = { id, spaceId: currentSpaceId() };
    const { entity } = this.rules.audit;
    await this.prisma.tenantTransaction(async (tx) => {
      const table = this.rules.table(tx);
      await lockEdit(tx, entity, entry.spaceId, id);
      const row = await table.findUnique({ where: entry, include: this.include });
      if (!row) throw new NotFoundException(this.rules.messages.missing);
      const cases = row._count.tickets;
      if (cases > 0) throw new ConflictException(this.rules.messages.inUse(row.name, cases));
      await table.delete({ where: entry });
      await this.audit.record(tx, { action: `catalog.${entity}.deleted`, target: { type: entity, id }, details: this.audited(row) });
    });
  }

  /** What the audit says an entry is. */
  private audited(row: Row): CatalogEntry {
    return { name: row.name, active: row.active, ...this.rules.audit.own?.(row) };
  }

  /**
   * Does `write`, which stores `name` in an entry of `spaceId` (null: the name is not changed).
   * When another entry of the space has a name with the same key, however it is written, the unique
   * index refuses the write, and the answer is the 409 of the catalog: the one that says where the
   * other entry is, if it is deactivated. A rename to its own name written another way keeps the
   * key of the entry itself, which the index lets through.
   */
  private async unlessTaken<T>(spaceId: number, name: string | null, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (name === null || !violatesUnique(error, this.rules.model, this.rules.key)) throw error;
      const where: NameOfSpace = { spaceId, [this.rules.key]: searchKey(name) };
      const taken = await this.rules.table(this.prisma).findFirst({ where, select: { active: true } });
      throw new ConflictException(taken?.active === false ? this.rules.messages.takenInactive : this.rules.messages.taken);
    }
  }
}
