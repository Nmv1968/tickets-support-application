import type { InTransaction, ScopedClient } from './tenant-prisma';

/**
 * Key of the advisory lock of the numbering of a space (`pg_advisory_xact_lock_shared(7312, spaceId)`):
 * 7310 is the one of the administrators (users/admins.ts) and 7311 the one of db-roles.ts. Every allocation
 * takes it shared, so allocations never wait for each other. The change of a space from numbering by
 * id to its counter (phase 2, docs/multi-tenant.md 3.9) takes it exclusive: it waits until no
 * transaction is between reserving an id and inserting its case, and none starts until it ends, so
 * the counter it computes from the sequence is past every number given by id.
 */
export const TICKET_NUMBERING_LOCK = 7312;

/**
 * What allocating numbers needs of a client: raw SQL, in the transaction that inserts the cases (the
 * `tx` of `tenantTransaction`). Not TenantPrisma, which does not compile here: each of its statements
 * runs in a transaction of its own, and the lock would be gone before the insert.
 */
export type TicketNumberClient = Pick<ScopedClient, '$queryRaw' | '$executeRaw'> & InTransaction;

/**
 * Where one new case goes: its `number`, the one its code is made of, and in a space that numbers by
 * id, also the `id` it must be created with (the same value). In a space with a counter there is no
 * `id`: the case takes the next one of the sequence, as any row. Spread into the data of the create
 * (`{ ...slot, companyId, ... }`).
 */
export interface TicketSlot {
  id?: number;
  number: number;
}

/**
 * Reserves the numbers of `count` new cases of the space `spaceId`, in order (docs/multi-tenant.md
 * 3.9). Called inside the transaction that inserts them: the lock it takes lasts until that
 * transaction ends, and in a space with a counter, so does the lock of its row of Space, so two
 * allocations of the same space wait for each other there and get different numbers. The bulk import,
 * which holds its transaction for a long time, reserves its block in a short transaction of its own
 * before it, so the row of Space is not held all that time.
 *
 * - By id (`Space.lastTicketNumber` null, space 1 of an installation with one space): each case gets
 *   an id from the sequence of Ticket, `nextval`, as the import already did, and that id is its number
 *   too. So `number = id` holds with cases created at the same time from the web, the MCP server and
 *   an import, and an MCP server of v1, which reads the id from the digits of the code, still finds
 *   the right case.
 * - With a counter (`lastTicketNumber` not null): `lastTicketNumber` goes up by `count` and the
 *   numbers are the ones after its old value.
 *
 * Numbers are never given twice, not even the one of a case deleted after: a sequence and a counter
 * only go up. Gaps are accepted: a failed transaction leaves one by id (the sequence does not go
 * back), and so does a block reserved apart from the transaction that uses it. Throws if the space
 * does not exist, or if `count` is not a whole number from 0 up.
 */
export async function allocateTicketNumbers(tx: TicketNumberClient, spaceId: number, count: number): Promise<TicketSlot[]> {
  if (!Number.isSafeInteger(count) || count < 0) throw new Error(`No se puede reservar ${count} números de caso.`);
  if (count === 0) return [];

  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${TICKET_NUMBERING_LOCK}::int, ${spaceId}::int)`;

  // One statement: the update of the counter and the look at the space see the same moment.
  const [space] = await tx.$queryRaw<{ last: number | null; exists: boolean }[]>`
    WITH counter AS (
      UPDATE "Space" SET "lastTicketNumber" = "lastTicketNumber" + ${count}::int
      WHERE "id" = ${spaceId}::int AND "lastTicketNumber" IS NOT NULL
      RETURNING "lastTicketNumber"
    )
    SELECT (SELECT "lastTicketNumber" FROM counter) AS last,
           EXISTS (SELECT 1 FROM "Space" WHERE "id" = ${spaceId}::int) AS exists`;
  if (!space?.exists) throw new Error(`El espacio ${spaceId} no existe: no se pueden numerar sus casos.`);

  if (space.last !== null) {
    const first = space.last - count + 1;
    return Array.from({ length: count }, (_, index) => ({ number: first + index }));
  }

  const ids = await tx.$queryRaw<{ id: number }[]>`
    SELECT nextval(pg_get_serial_sequence('"Ticket"', 'id'))::int AS id FROM generate_series(1, ${count}::int) ORDER BY 1`;
  return ids.map(({ id }) => ({ id, number: id }));
}
