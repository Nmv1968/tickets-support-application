import { Injectable } from '@nestjs/common';
import type { Priority, Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import type { Asker } from '../common/auth';
import { drawPdf } from '../common/draw-pdf';
import { datedFileName, refuseOverLimit, textLimit } from '../common/exports';
import type { FileKind, FileName } from '../common/exports';
import { FileQueue } from '../common/file-queue';
import { XLSX_EXPORT_LIMIT, XLSX_TEXT_LIMIT } from '../common/xlsx';
import { currentSpaceId } from '../spaces/current-space';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { eachCasePage, everyCase } from '../tickets/every-case';
import { parseTicketFilters, spaceWhere } from '../tickets/ticket-filters';
import { DashboardReadings } from './dashboard-readings';
import { buildReportWorkbook, caseCounter, reportPdf, reportSelect, summarySelect } from './dashboard.report';
import type { ReportOptions, StatusCount, Summary } from './dashboard.report';

export interface DashboardDto {
  totals: { total: number; unresolved: number; pending: number; resolved: number; overdue: number };
  /** Creation to resolution, for cases resolved inside the app. Imported history has no resolution time. */
  avgResolutionHours: number | null;
  /** Percentage of cases with a deadline that were resolved on time. Open cases count once overdue. */
  slaCompliance: number | null;
  /** Sums over cases that have an estimate. */
  estimatedMinutes: number;
  spentMinutes: number;
  byAssignee: StatusCount[];
  /** The ten companies with most cases, under the name each has in the catalog. */
  byCompany: { name: string; total: number }[];
  byModule: { name: string; total: number }[];
  byPriority: { priority: Priority | null; total: number }[];
  /** A case with two types counts in both. The cases without one go last, as "Sin tipo" and with no colour. */
  bySupportType: { name: string; color: string | null; total: number }[];
  /** The last twelve months with cases. */
  monthly: { month: string; total: number; resolved: number; open: number }[];
}

/** The query of the screen and of its report: the cases dated in a range, and whether the archived ones count. */
export interface DashboardQuery {
  from?: string;
  to?: string;
  /** `exclude` leaves the archived cases out. */
  archived?: string;
}

/** What the names of the files of the report start with; then comes the day it was made. */
const REPORT_FILE = 'reporte-soporte';

/** A file of the report, with the name it is downloaded under. */
export interface ReportFile {
  file: Buffer;
  filename: FileName;
}

/**
 * The numbers of the cases of the space of the request, for the screen and for the two files of its
 * report, which cover the same cases.
 */
@Injectable()
export class DashboardService {
  private readonly readings = new DashboardReadings<DashboardDto>();

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly audit: AuditService,
    private readonly files: FileQueue,
  ) {}

  /** The numbers of the screen, for `asker`, when their turn comes (`DashboardReadings`). */
  async summary(query: DashboardQuery, asker: Asker): Promise<DashboardDto> {
    // Outside the turn: a day that does not exist is refused at once.
    const { where } = selection(query);
    const asked = JSON.stringify([query.from, query.to, query.archived]);
    return this.readings.read(currentSpaceId(), asked, () => this.numbers(where), asker.left);
  }

  private async numbers(where: Prisma.TicketWhereInput): Promise<DashboardDto> {
    const summary = await this.count(where, new Date());
    return {
      totals: summary.totals,
      avgResolutionHours: summary.avgResolutionHours,
      slaCompliance: summary.slaCompliance,
      estimatedMinutes: summary.estimatedMinutes,
      spentMinutes: summary.spentMinutes,
      byAssignee: summary.byAssignee,
      // The screen draws the top of the long lists. The spreadsheet of the report has them whole.
      byCompany: summary.byCompany.slice(0, 10).map(({ name, total }) => ({ name, total })),
      byModule: summary.byModule.slice(0, 12),
      byPriority: summary.byPriority,
      bySupportType: summary.bySupportType,
      monthly: summary.monthly.slice(-12),
    };
  }

  /** The report as a spreadsheet for analysis: the summaries, and every case in a table. */
  xlsx(query: DashboardQuery, asker: Asker): Promise<ReportFile> {
    return this.files.run(asker, () => this.workbook(selection(query)));
  }

  private async workbook({ where, options }: Selection): Promise<ReportFile> {
    // As the export of the list.
    await refuseOverLimit(
      this.prisma,
      where,
      XLSX_EXPORT_LIMIT,
      (total) =>
        `El reporte en Excel admite hasta ${XLSX_EXPORT_LIMIT} casos y el periodo elegido tiene ${total}. ` +
        'Acota el periodo con las fechas "Desde" y "Hasta" y descarga el reporte por partes.',
    );
    // By case number: the order the sheet of data has when nobody has sorted it yet.
    const rows = await everyCase(this.prisma, {
      where,
      orderBy: { number: 'asc' },
      select: reportSelect,
      before: textLimit(
        XLSX_TEXT_LIMIT,
        'Las descripciones de los casos del periodo elegido son demasiado largas para un solo archivo de Excel. ' +
          'Acota el periodo con las fechas "Desde" y "Hasta" y descarga el reporte por partes.',
        { notes: false, layout: false },
      ),
    });
    const file = Buffer.from(await buildReportWorkbook(rows, options).xlsx.writeBuffer());
    return this.recorded('xlsx', file, options, rows.length);
  }

  /** The report as a document to read or print: the indicators, and each breakdown with its bars. */
  pdf(query: DashboardQuery, asker: Asker): Promise<ReportFile> {
    return this.files.run(asker, () => this.document(selection(query)));
  }

  private async document({ where, options }: Selection): Promise<ReportFile> {
    // No limit of cases: the document holds the numbers, not the cases, and the screen loads as many. It has a
    // row for each responsible, module and support type, though, and an import adds up to 20,000 of them.
    const summary = await this.count(where, options.now);
    const file = await drawPdf(
      reportPdf(summary, options),
      'El reporte del periodo elegido tiene demasiados responsables, módulos o tipos de soporte para un solo PDF. ' +
        'Acota el periodo con las fechas "Desde" y "Hasta" y descarga el reporte por partes.',
    );
    return this.recorded('pdf', file, options, summary.totals.total);
  }

  /** The numbers of the cases of `where`, however many they are: each page is counted and let go. */
  private async count(where: Prisma.TicketWhereInput, now: Date): Promise<Summary> {
    const counter = caseCounter(now);
    await eachCasePage(this.prisma, { where, orderBy: { number: 'asc' }, select: summarySelect }, counter.add);
    return counter.summary();
  }

  /**
   * A file of the report, once the audit was told of it. Detached, as the exports of the list: the
   * file is made by then, and a person does not lose it because its row could not be written.
   */
  private recorded(format: FileKind, file: Buffer, { from, to, includeArchived, now }: ReportOptions, count: number): ReportFile {
    const details = { format, period: { from: from ?? null, to: to ?? null }, archived: includeArchived ? 'include' : 'exclude', count } as const;
    this.audit.recordDetached({ action: 'export.dashboard_report', details });
    return { file, filename: datedFileName(REPORT_FILE, format, now) };
  }
}

interface Selection {
  where: Prisma.TicketWhereInput;
  options: ReportOptions;
}

/**
 * The cases the screen and its report are about, and how the report describes them. A day of the
 * range that does not exist is a 400 (see `parseTicketFilters`).
 */
function selection({ from, to, archived }: DashboardQuery): Selection {
  const range = parseTicketFilters({ from, to });
  // The numbers are about the work done: an archived case counts like any other, unless the person leaves them out.
  const includeArchived = archived !== 'exclude';
  return {
    where: spaceWhere({ ...range, archived: includeArchived ? 'all' : undefined }),
    options: { from: range.from, to: range.to, includeArchived, now: new Date() },
  };
}
