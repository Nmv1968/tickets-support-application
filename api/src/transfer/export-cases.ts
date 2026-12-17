import type { Prisma } from '@prisma/client';
import { textLimit } from '../common/exports';
import { formatMomentEs } from '../common/labels';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { eachCasePage } from '../tickets/every-case';
import type { CaseRow } from '../tickets/every-case';
import { ticketOrder } from '../tickets/ticket-filters';
import type { TicketFilters } from '../tickets/ticket-filters';

// The cases an export loads, and what the two exports, to Excel and to PDF, write the same way.

const exportSelect = {
  number: true,
  date: true,
  time: true,
  createdAt: true,
  description: true,
  status: true,
  priority: true,
  estimatedMinutes: true,
  spentMinutes: true,
  promisedDate: true,
  dueAt: true,
  resolvedAt: true,
  archivedAt: true,
} satisfies Prisma.TicketSelect;

/** The file of an export, and how many cases are in it. */
export interface ExportFile {
  file: Buffer;
  count: number;
}

/** A case of an export, with its observations from the oldest to the newest. */
export type ExportRow = CaseRow<typeof exportSelect> & { notes: { text: string; createdAt: Date }[] };

/**
 * Every case of the selection, page after page until the last (`eachCasePage`). Never a part of them: the
 * caller has just counted the selection against its limit, and a cut here would hand over an incomplete
 * file without notice. Beyond `text.limit` between descriptions and observations (`textLimit`), a 400
 * that says `text.refusal`. Of the space of the context.
 */
export async function exportRows(
  prisma: TenantPrisma,
  where: Prisma.TicketWhereInput,
  filters: TicketFilters,
  text: { limit: number; refusal: string; layout: boolean },
): Promise<ExportRow[]> {
  const rows: ExportRow[] = [];
  // In the order of the list on screen.
  const query = { where, orderBy: ticketOrder(filters), select: exportSelect, before: textLimit(text.limit, text.refusal, { notes: true, layout: text.layout }) };
  await eachCasePage(prisma, query, async (page, tx) => {
    const cases = new Map(page.map((row) => [row.id, { ...row, notes: [] as ExportRow['notes'] }]));
    const notes = await tx.ticketNote.findMany({
      where: { ticketId: { in: [...cases.keys()] } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { ticketId: true, text: true, createdAt: true },
    });
    for (const { ticketId, ...note } of notes) cases.get(ticketId)?.notes.push(note);
    rows.push(...cases.values());
  });
  return rows;
}

/** The "Observación" cell: one observation goes alone, several go one per line with the day each was written. */
export function notesText(notes: ExportRow['notes']): string {
  if (notes.length <= 1) return notes[0]?.text ?? '';
  // `createdAt` is a moment, not a calendar date: its day is the one on the server's clock, not the UTC one.
  return notes.map((note) => `${formatMomentEs(note.createdAt)}: ${note.text}`).join('\n');
}
