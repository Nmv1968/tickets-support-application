import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { requirePermissions } from '../common/auth';
import type { AuthUser } from '../common/auth';
import type { FileKind } from '../common/exports';
import { SettingsService } from '../settings/settings.service';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { spaceWhere } from '../tickets/ticket-filters';
import type { TicketFilters } from '../tickets/ticket-filters';
import type { ExportFile } from './export-cases';
import { templateFile } from './import-template';
import { pdfExport } from './pdf-export';
import { importSheet } from './sheet-import';
import type { ImportOptions, ImportResult } from './sheet-import';
import type { SheetFile } from './sheet-reading';
import { xlsxExport } from './xlsx-export';

/**
 * What the controller of the transfers calls: the import of a sheet of cases and its template
 * (sheet-import.ts, import-template.ts), and the exports of the list to Excel and to PDF
 * (xlsx-export.ts, pdf-export.ts). Each job is in a file of its own; this service gives them the
 * database, the one of the space of the request (TenantPrisma), and the exports the query of the
 * filters with the reminder rules of the moment.
 */
@Injectable()
export class TransferService {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  /** Adding to the catalogs what the sheet names is editing them: 403 without 'catalogos.editar'. A preview adds nothing. */
  async import(file: SheetFile, options: ImportOptions, user: AuthUser): Promise<ImportResult> {
    if (options.createMissing && !options.dryRun) await requirePermissions(this.prisma, user, ['catalogos.editar']);
    return importSheet(this.prisma, this.audit, file, options, user);
  }

  template(): Promise<Buffer> {
    return templateFile(this.prisma);
  }

  async xlsx(filters: TicketFilters): Promise<Buffer> {
    return this.recorded('xlsx', filters, await xlsxExport(this.prisma, filters, await this.where(filters)));
  }

  async pdf(filters: TicketFilters): Promise<Buffer> {
    return this.recorded('pdf', filters, await pdfExport(this.prisma, filters, await this.where(filters)));
  }

  /**
   * The file of an export once the audit was told of it. Detached: the file is made by then, and a
   * person does not lose it because its row could not be written (docs/multi-tenant.md 5).
   */
  private recorded(format: FileKind, asked: TicketFilters, { file, count }: ExportFile): Buffer {
    // The file has every page of the list, whichever one the filters were at.
    const filters = { ...asked };
    delete filters.page;
    delete filters.pageSize;
    this.audit.recordDetached({ action: 'export.cases', details: { format, filters, count } });
    return file;
  }

  /** The query of the cases the filters choose, as the list runs it. */
  private async where(filters: TicketFilters): Promise<Prisma.TicketWhereInput> {
    return spaceWhere(filters, await this.settings.reminderRules());
  }
}
