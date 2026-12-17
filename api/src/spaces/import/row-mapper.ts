import { parseDateOnly } from '../../common/labels';
import { permissionValue } from '../../common/permissions';
import type { PermissionKey } from '../../common/permissions';
import { TABLES } from '../package/package-format';
import type { RowOf, TableName } from '../package/package-format';

/**
 * Turns the rows of a source into rows of the new space: each id of the source for the one its row got here,
 * in the row itself and in every one that names it, and each text of a time for that time. The ids are of the
 * whole installation, so the ones of the source are somebody else's here: one that has no new id never goes
 * through, not even as a null.
 */
export class RowMapper {
  private readonly ids = new Map<TableName, Map<number, number>>();

  constructor(private readonly spaceId: number) {}

  /** The row `from` of `table` in the source is `to` here. */
  set(table: TableName, from: number, to: number): void {
    let ids = this.ids.get(table);
    if (!ids) this.ids.set(table, (ids = new Map<number, number>()));
    ids.set(from, to);
  }

  /** The id here of the row `from` of `table` in the source. */
  id(table: TableName, from: number): number {
    const to = this.ids.get(table)?.get(from);
    if (to === undefined) throw new Error(`The row ${from} of ${table} has no new id.`);
    return to;
  }

  /** Forgets the ids of `table`, which no other row will name. */
  forget(table: TableName): void {
    this.ids.delete(table);
  }

  /** `row` as Prisma writes it, with the space. */
  row<T extends TableName>(table: T, row: RowOf<T>): Record<string, unknown> {
    const columns = Object.entries<{ kind: string; of?: string }>(TABLES[table].columns);
    const values = columns.map(([name, column]) => [name, this.value(table, column, (row as Record<string, unknown>)[name])]);
    return { ...(Object.fromEntries(values) as Record<string, unknown>), spaceId: this.spaceId };
  }

  private value(table: TableName, { kind, of }: { kind: string; of?: string }, value: unknown): unknown {
    if (value === null) return null;
    switch (kind) {
      case 'id':
        return this.id((of ?? table) as TableName, value as number);
      case 'time':
        return new Date(value as string);
      case 'date':
        return parseDateOnly(value as string);
      case 'permissions':
        return (value as PermissionKey[]).map(permissionValue);
      default:
        return value;
    }
  }
}
