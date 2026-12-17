import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { readFile } from 'node:fs/promises';
import { AuditService } from '../audit/audit.service';
import { requirePermissions } from '../common/auth';
import type { Asker, AuthUser } from '../common/auth';
import type { FileKind } from '../common/exports';
import { FileQueue } from '../common/file-queue';
import { SettingsService } from '../settings/settings.service';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { removeFiles } from '../tickets/attachment-files';
import { spaceWhere } from '../tickets/ticket-filters';
import type { TicketFilters } from '../tickets/ticket-filters';
import type { ExportFile } from './export-cases';
import { templateFile } from './import-template';
import { pdfExport } from './pdf-export';
import { importSheet } from './sheet-import';
import type { ImportOptions, ImportResult } from './sheet-import';
import { xlsxExport } from './xlsx-export';

/** The sheet of an import as multer left it: on disk (`incomingStorage`), because it may wait for its turn. */
export type UploadedSheet = Pick<Express.Multer.File, 'path' | 'originalname'>;

/**
 * What the controller of the transfers calls: the import of a sheet of cases and its template
 * (sheet-import.ts, import-template.ts), and the exports of the list to Excel and to PDF
 * (xlsx-export.ts, pdf-export.ts). Each job is in a file of its own; this service gives them the
 * database, the one of the space of the request (TenantPrisma), the exports the query of the filters
 * with the reminder rules of the moment, and the import and the exports their turn (FileQueue).
 */
@Injectable()
export class TransferService {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly files: FileQueue,
  ) {}

  /**
   * Adding to the catalogs what the sheet names is editing them: 403 without 'catalogos.editar', before the wait
   * and after it. A preview adds nothing. The file goes away with the answer, whatever it is.
   */
  async import({ path, originalname }: UploadedSheet, options: ImportOptions, asker: Asker): Promise<ImportResult> {
    const mayAdd = async (user: AuthUser): Promise<void> => {
      if (options.createMissing && !options.dryRun) await requirePermissions(this.prisma, user, ['catalogos.editar']);
    };
    try {
      await mayAdd(asker.user);
      return await this.files.run(asker, async (user) => {
        await mayAdd(user);
        return importSheet(this.prisma, this.audit, { buffer: await readFile(path), originalname }, options, user);
      });
    } finally {
      await removeFiles([path]);
    }
  }

  template(): Promise<Buffer> {
    return templateFile(this.prisma);
  }

  xlsx(filters: TicketFilters, asker: Asker): Promise<Buffer> {
    return this.files.run(asker, async () => this.recorded('xlsx', filters, await xlsxExport(this.prisma, filters, await this.where(filters))));
  }

  pdf(filters: TicketFilters, asker: Asker): Promise<Buffer> {
    return this.files.run(asker, async () => this.recorded('pdf', filters, await pdfExport(this.prisma, filters, await this.where(filters))));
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
