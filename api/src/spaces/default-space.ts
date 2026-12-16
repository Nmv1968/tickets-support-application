import type { ScopedClient } from './tenant-prisma';

/**
 * The key of `InstanceSetting` that names the default space of the installation: the one the seed and
 * the mover of the attachments use (docs/multi-tenant.md 2 and 6.1). No request works in it because it
 * is the default one: each has the space it names, or the one that needs no choice. Its value is the id
 * of the space, a JSON number. The migration 20261209120000_spaces writes it, for the space it makes.
 */
export const DEFAULT_SPACE_SETTING = 'defaultSpaceId';

/**
 * What reading the default space needs of a client: TenantPrisma, a transaction, or the root client
 * of the db-specs. Both models are global: no context is needed.
 */
export type DefaultSpaceReader = Pick<ScopedClient, 'instanceSetting' | 'space'>;

/**
 * The id of the default space: the one `InstanceSetting.defaultSpaceId` names, when that space exists
 * and is not deleted. Null when there is none: no row, a value that is not the id of a space, a space
 * that does not exist or was deleted. Never assumes the id 1. Each caller decides what to do without
 * one: the seed warns and goes on (docs/multi-tenant.md 6.1).
 */
export async function readDefaultSpaceId(db: DefaultSpaceReader): Promise<number | null> {
  const row = await db.instanceSetting.findUnique({ where: { key: DEFAULT_SPACE_SETTING }, select: { value: true } });
  const id = row?.value;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null;
  const space = await db.space.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
  return space?.id ?? null;
}
