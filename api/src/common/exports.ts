import { BadRequestException, StreamableFile } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { currentSpaceId } from '../spaces/current-space';
import type { ScopedClient, ScopedTx } from '../spaces/tenant-prisma';
import { formatDateOnly, todayDateOnly } from './labels';

// What the files the API makes share: the exports of the list (transfer/), the import template and
// the two files of the report of the dashboard.

/** The type of each kind of file the API makes, by its extension. */
export const FILE_TYPES = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
} as const;

export type FileKind = keyof typeof FILE_TYPES;

/** The name a file of the API is downloaded under: its extension says its type. */
export type FileName = `${string}.${FileKind}`;

/** `stem` with the day the file is made, in the server's time zone: "casos-soporte-2026-11-14.xlsx". */
export function datedFileName(stem: string, kind: FileKind, now: Date = new Date()): FileName {
  return `${stem}-${formatDateOnly(todayDateOnly(now))}.${kind}`;
}

/**
 * `file` as a download called `filename`, of the type its extension says. A route answers with it
 * once the file exists: one that fails or is refused before that answers with a plain JSON error,
 * not with an attachment.
 */
export function download(res: Response, file: Buffer, filename: FileName): StreamableFile {
  const kind = filename.slice(filename.lastIndexOf('.') + 1) as FileKind;
  res.set({ 'Content-Type': FILE_TYPES[kind], 'Content-Disposition': `attachment; filename="${filename}"` });
  return new StreamableFile(file);
}

/**
 * Counts the cases of `where`, and refuses the file with a 400 that says `refusal(total)` when they
 * are more than `limit`. Counted first: a file that is refused costs one query and loads no rows.
 * It is never cut short instead: a file with part of the cases and nothing that says so reads as
 * the whole of them. `prisma` is TenantPrisma, or the `tx` of a transaction: the count is of the
 * space of the context either way.
 */
export async function refuseOverLimit(prisma: ScopedClient, where: Prisma.TicketWhereInput, limit: number, refusal: (total: number) => string): Promise<void> {
  const total = await prisma.ticket.count({ where });
  if (total > limit) throw new BadRequestException(refusal(total));
}

/** Which texts of a case a file has, and what weighs in it. */
export interface TextOptions {
  /** Whether the observations go in the file, besides the description. */
  notes: boolean;
  /**
   * False, the weight of a text is its characters. True, so are the places where its lines may break,
   * 10 each, and the ends of its lines, 20 more: a PDF is laid out piece by piece, and a million
   * characters in one-letter words take it as long as five million in words of 33. Such a place is every
   * character that is not a letter or a digit of Latin-1: `pdfSafe` writes a "?" for the others.
   */
  layout: boolean;
}

/**
 * The `before` of `eachCasePage` for a file made of its cases: a 400 that says `refusal` once their
 * texts weigh more than `limit`. The number of cases does not bound the memory of a file, nor the time:
 * the observations of a case have no end. Weighed by the database, so that a page of cases that goes
 * over the limit is never loaded.
 */
export function textLimit(limit: number, refusal: string, { notes, layout }: TextOptions): (tx: ScopedTx, ids: number[]) => Promise<void> {
  let total = 0;
  return async (tx, ids) => {
    const spaceId = currentSpaceId();
    const [page] = await tx.$queryRaw<{ weight: number }[]>`
      SELECT COALESCE(sum(length(body) + CASE WHEN ${layout}::boolean THEN
        10 * length(regexp_replace(body, '[0-9A-Za-zÀ-ÿ]+', '', 'g')) + 20 * (length(body) - length(replace(body, E'\\n', '')))
      ELSE 0 END), 0)::float8 AS weight
      FROM (
        SELECT "description" AS body FROM "Ticket" WHERE "spaceId" = ${spaceId}::int AND "id" = ANY(${ids}::int[])
        UNION ALL
        SELECT "text" FROM "TicketNote" WHERE ${notes}::boolean AND "spaceId" = ${spaceId}::int AND "ticketId" = ANY(${ids}::int[])
      ) AS texts`;
    total += page.weight;
    if (total > limit) throw new BadRequestException(refusal);
  };
}
