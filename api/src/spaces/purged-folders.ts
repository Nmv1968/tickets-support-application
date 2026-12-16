import type { ScopedClient } from './tenant-prisma';

// The folder of attachments of a space (UPLOAD_DIR/<id>) goes last when the space is deleted, after its
// row of Space. What tells such a folder from the one of a space the database never had, which keeps the
// API from starting (boot-checks.ts), is a note in InstanceSetting: written by the transaction that deletes
// the space, and deleted by the next start, once it made sure that the folder is gone
// (admin/space-purge.service.ts).

const PREFIX = 'purgedSpaceFolder:';

/** The key of `InstanceSetting` with the note of the folder of the space `spaceId`, which is gone. Its value is the slug the space had. */
export const purgedFolderKey = (spaceId: number): string => `${PREFIX}${spaceId}`;

/** The ids of the spaces that are gone and whose folder may still be there, in order. */
export async function purgedFolders(db: Pick<ScopedClient, 'instanceSetting'>): Promise<number[]> {
  const rows = await db.instanceSetting.findMany({ where: { key: { startsWith: PREFIX } }, select: { key: true } });
  return rows
    .map(({ key }) => Number(key.slice(PREFIX.length)))
    .filter((id) => Number.isSafeInteger(id) && id >= 1)
    .sort((a, b) => a - b);
}
