import type { Prisma, TicketStatus } from '@prisma/client';
import type { TableCell } from 'pdfmake/interfaces';
import { drawPdf } from '../common/draw-pdf';
import { refuseOverLimit } from '../common/exports';
import { STATUS_LABEL, formatDateEs, formatMomentEs, moduleFullName, namesText, ticketCode, todayDateOnly } from '../common/labels';
import { PDF_COLOR, PDF_HEADER_CELL, PDF_STATUS_COLOR, pdfFrame, pdfSafe, pdfText } from '../common/pdf';
import type { PdfDocument, PdfTableLayout } from '../common/pdf';
import { XLSX_EXPORT_LIMIT } from '../common/xlsx';
import { readTransaction } from '../spaces/tenant-prisma';
import type { ScopedClient, TenantPrisma } from '../spaces/tenant-prisma';
import type { TicketFilters } from '../tickets/ticket-filters';
import { exportRows, notesText } from './export-cases';
import type { ExportFile } from './export-cases';
import { describeSelection } from './filter-wording';
import type { FilterNames } from './filter-wording';

/**
 * pdfmake lays the whole document out in memory. Measured with texts of ordinary length: under three
 * seconds at this size, over ten seconds and about 1 GB of memory at 20,000.
 */
export const PDF_EXPORT_LIMIT = 5_000;

/**
 * The most its descriptions and observations may weigh, as `textLimit` weighs them for a layout: some
 * ten seconds of it. 5,000 cases with 500 characters of Spanish each weigh 7 million. It refuses before
 * they are loaded what `drawPdf` would stop.
 */
export const PDF_TEXT_LIMIT = 10_000_000;

const TOO_MUCH_TEXT =
  'Las descripciones y observaciones de la selección actual son demasiado largas para un solo PDF. ' +
  'Acota los filtros (por ejemplo, por fechas, estado o responsable) o exporta a Excel.';

/**
 * The cases of the list as a document to read or print, headed by the filters that chose them.
 * `where` is the query of `filters`, whose order the rows follow. The count and the cases go as
 * in the export to Excel (`xlsxExport`); the names of the filters, in a transaction of their own.
 */
export async function pdfExport(prisma: TenantPrisma, filters: TicketFilters, where: Prisma.TicketWhereInput): Promise<ExportFile> {
  await refuseOverLimit(
    prisma,
    where,
    PDF_EXPORT_LIMIT,
    (total) =>
      `La exportación a PDF admite hasta ${PDF_EXPORT_LIMIT} casos y la selección actual tiene ${total}. ` +
      // Excel is offered only while this selection fits in it.
      `Acota los filtros (por ejemplo, por fechas, estado o responsable)${total > XLSX_EXPORT_LIMIT ? '.' : ' o exporta a Excel.'}`,
  );
  const rows = await exportRows(prisma, where, filters, { limit: PDF_TEXT_LIMIT, refusal: TOO_MUCH_TEXT, layout: true });
  const count = (status: TicketStatus): number => rows.filter((t) => t.status === status).length;
  const selection = describeSelection(filters, await filterNames(prisma, filters));

  // The description takes what the other columns leave of the sheet (A4 on its side is 841.89 pt
  // wide, and pdfmake leaves 4 pt at each side of a cell). A number and not "*": pdfmake never
  // makes a "*" column narrower than its longest word, so a web address in a description pushed
  // the columns after it off the page. In a column of a set width the word goes on in the next line.
  const sideMargin = 28;
  const [before, after] = [
    [44, 46, 46, 84],
    [48, 58, 66, 150],
  ];
  const others = [...before, ...after];
  const descriptionWidth = Math.floor(841.89 - 2 * sideMargin - others.reduce((sum, width) => sum + width, 0) - 8 * (others.length + 1));

  const headerCell = (text: string): TableCell => ({ text, ...PDF_HEADER_CELL });
  const body: TableCell[][] = [
    ['Código', 'Fecha caso', 'Registro', 'Empresa', 'Descripción', 'Estado', 'Responsables', 'Tipos de soporte', 'Observación'].map(headerCell),
    ...rows.map((t): TableCell[] => [
      // The header only says that the file includes the archived cases: each of them says so itself.
      t.archivedAt ? { stack: [ticketCode(t.number), { text: '(archivado)', fontSize: 7, color: PDF_COLOR.muted }] } : ticketCode(t.number),
      t.time ? `${formatDateEs(t.date)} ${t.time}` : formatDateEs(t.date),
      formatMomentEs(t.createdAt),
      pdfSafe(t.company.name),
      pdfText(t.description),
      { text: STATUS_LABEL[t.status], color: PDF_STATUS_COLOR[t.status], bold: true },
      pdfSafe(namesText(t.assignees.map((link) => link.assignee))),
      pdfSafe(namesText(t.supportTypes.map((link) => link.supportType))),
      pdfText(notesText(t.notes)),
    ]),
  ];

  const document: PdfDocument = {
    pageSize: 'A4',
    pageOrientation: 'landscape',
    pageMargins: [sideMargin, 56, sideMargin, 36],
    ...pdfFrame('Casos de Soporte', formatDateEs(todayDateOnly()), sideMargin),
    content: [
      { text: pdfSafe(selection), color: PDF_COLOR.muted, margin: [0, 0, 0, 4] },
      {
        text: `Total: ${rows.length}   ·   Resueltos: ${count('RESOLVED')}   ·   Pendientes: ${count('PENDING')}   ·   Sin resolver: ${count('UNRESOLVED')}`,
        bold: true,
        fontSize: 9,
        margin: [0, 0, 0, 8],
      },
      {
        table: { headerRows: 1, widths: [...before, descriptionWidth, ...after], body },
        layout: 'rows' satisfies PdfTableLayout,
      },
    ],
  };

  return { file: await drawPdf(document, TOO_MUCH_TEXT), count: rows.length };
}

/**
 * Looks up the names behind the ids the filters carry. Several lookups share one transaction, one
 * connection instead of one each, with the 30 s each had on its own for each of them
 * (`readTransaction`); a single one goes by itself, as any query (docs/multi-tenant.md 3.3, spike S4).
 */
function filterNames(prisma: TenantPrisma, filters: TicketFilters): Promise<FilterNames> {
  const { assignee, companyId, moduleId, supportType, createdBy } = filters;
  const lookups = [typeof assignee === 'number' ? assignee : undefined, companyId, moduleId, supportType, createdBy].filter((id) => id !== undefined).length;
  return lookups > 1 ? prisma.tenantTransaction((tx) => namesOf(tx, filters), readTransaction(lookups)) : namesOf(prisma, filters);
}

/**
 * The names behind the ids of `filters`, read with `db`. A user is looked for by their id: the database
 * shows a space only who is or was in it, and the superadmins, who may have registered a case without
 * being a member ("Registrado por"). The filter comes from the request: the id of a user who never was in
 * the space, and is no superadmin, finds nobody.
 */
async function namesOf(db: ScopedClient, filters: TicketFilters): Promise<FilterNames> {
  const name = { select: { name: true } } as const;
  const [assignee, company, module, supportType, author] = await Promise.all([
    typeof filters.assignee === 'number' ? db.assignee.findUnique({ where: { id: filters.assignee }, ...name }) : null,
    filters.companyId !== undefined ? db.company.findUnique({ where: { id: filters.companyId }, ...name }) : null,
    filters.moduleId !== undefined
      ? db.systemModule.findUnique({
          where: { id: filters.moduleId },
          select: { name: true, parent: { select: { name: true } } },
        })
      : null,
    filters.supportType !== undefined ? db.supportType.findUnique({ where: { id: filters.supportType }, ...name }) : null,
    filters.createdBy !== undefined ? db.user.findUnique({ where: { id: filters.createdBy }, ...name }) : null,
  ]);
  return {
    assignee: assignee?.name ?? null,
    company: company?.name ?? null,
    module: module ? moduleFullName(module) : null,
    supportType: supportType?.name ?? null,
    createdBy: author?.name ?? null,
  };
}
