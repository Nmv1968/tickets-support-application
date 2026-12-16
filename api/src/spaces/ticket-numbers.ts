import { ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { setConfigStatement } from './prisma-extension';
import { requireStore } from './space-context';
import type { InTransaction, ScopedClient } from './tenant-prisma';

/**
 * Key of the advisory lock of the numbering of a space (`pg_advisory_xact_lock_shared(7312, spaceId)`):
 * 7310 is the one of the administrators (users/admins.ts) and 7311 the one of db-roles.ts. Every allocation
 * takes it shared, so allocations never wait for each other. The change of a space from numbering by
 * id to its counter (`switchToCounters`) takes it exclusive: it waits until no transaction is between
 * reserving an id and inserting its case, and none starts until it ends, so the counter it computes
 * from the sequence is past every number given by id.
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

/**
 * How long `switchToCounters` waits for the cases being stored, in ms. The new cases of the space wait
 * behind it, and their transactions last 5 s: an import, which may take two minutes, is not waited for.
 */
export const SWITCH_WAIT_MS = 3_000;

/** The 503 of `switchToCounters` when an import, or anything else that holds the numbers of a space, does not end in time. */
export const NUMBERING_BUSY_MESSAGE = 'No se creó el espacio, porque se están guardando casos en este momento (una importación, por ejemplo). Espera a que termine y vuelve a intentarlo.';

/** SQLSTATE `lock_not_available`: a statement waited for a lock longer than `lock_timeout`. */
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Gives a counter to each space that still numbers by id, and answers their ids (docs/multi-tenant.md
 * 3.9). In the transaction that makes the second space: from then on the ids of the cases are shared, and
 * the ones of a space would have gaps. The counter starts at the last number given, the greater of the
 * highest one of its cases and the last id of the sequence, which a case deleted since may have had. There
 * is no way back. Waits for the cases being stored, and answers a 503 when they take longer than
 * `waitMs`: the transaction is undone, and so is the space.
 */
export async function switchToCounters(tx: TicketNumberClient, waitMs = SWITCH_WAIT_MS): Promise<number[]> {
  const store = requireStore('switchToCounters');
  const spaces = await tx.$queryRaw<{ id: number }[]>`SELECT "id" FROM "Space" WHERE "lastTicketNumber" IS NULL ORDER BY "id"`;
  if (spaces.length === 0) return [];
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${waitMs}ms`}, true)`;
  const switched: number[] = [];
  for (const { id } of spaces) {
    try {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TICKET_NUMBERING_LOCK}::int, ${id}::int)`;
    } catch (error) {
      const timedOut = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010' && error.meta?.code === LOCK_NOT_AVAILABLE;
      throw timedOut ? new ServiceUnavailableException(NUMBERING_BUSY_MESSAGE) : error;
    }
    // The policies show the cases of the space in progress, which is the new one.
    await setConfigStatement(tx, { ...store, spaceId: id });
    // A statement after the lock, which sees the cases it waited for. Null again: another creation may have done it meanwhile.
    const changed = await tx.$executeRaw`
      UPDATE "Space" SET "lastTicketNumber" = GREATEST(
        (SELECT max("number") FROM "Ticket" WHERE "spaceId" = ${id}::int),
        pg_sequence_last_value(pg_get_serial_sequence('"Ticket"', 'id')::regclass),
        0)::int
      WHERE "id" = ${id}::int AND "lastTicketNumber" IS NULL`;
    if (changed > 0) switched.push(id);
  }
  await setConfigStatement(tx, store);
  return switched;
}
