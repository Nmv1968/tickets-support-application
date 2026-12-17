import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseFilters,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { Asking, Permission } from '../common/auth';
import type { Asker } from '../common/auth';
import { datedFileName, download } from '../common/exports';
import { RetryAfterFilter } from '../common/retry-after';
import { FEW_FIELDS, MB, NO_FILE_MESSAGE, Uploads } from '../common/uploads';
import { incomingStorage } from '../tickets/attachment-files';
import { parseTicketFilters } from '../tickets/ticket-filters';
import type { TicketQuery } from '../tickets/ticket-filters';
import type { ImportResult } from './sheet-import';
import { TransferService } from './transfer.service';

const MAX_IMPORT_BYTES = 20 * MB;
const IMPORT_LIMITS = { fileSize: MAX_IMPORT_BYTES, files: 1, ...FEW_FIELDS };

@Controller()
@UseFilters(RetryAfterFilter)
export class TransferController {
  constructor(private readonly transfer: TransferService) {}

  /**
   * `dryRun=1` only reports what would be imported. `createMissing=1` adds the companies,
   * responsibles and support types of the sheet that do not exist, which asks for 'catalogos.editar'
   * too; without it, the rows that name them are rejected. The sheet goes to disk as it arrives.
   */
  @Permission('importar', 'casos.editar')
  @Post('import')
  @HttpCode(HttpStatus.OK)
  @Uploads(IMPORT_LIMITS, FileInterceptor('file', { storage: incomingStorage, limits: IMPORT_LIMITS }))
  import(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Asking() asker: Asker,
    @Query('dryRun') dryRun?: string,
    @Query('dateOrder') dateOrder?: string,
    @Query('createMissing') createMissing?: string,
  ): Promise<ImportResult> {
    if (!file) throw new BadRequestException(NO_FILE_MESSAGE);
    const options = { dryRun: dryRun === '1', dateOrder: dateOrder === 'dmy' ? ('dmy' as const) : ('mdy' as const), createMissing: createMissing === '1' };
    return this.transfer.import(file, options, asker);
  }

  /** Spreadsheet with the columns the import reads and what the system has to choose from, for people to fill in and import. */
  @Permission('importar')
  @Get('import/template')
  async template(@Res({ passthrough: true }) res: Response): Promise<StreamableFile> {
    return download(res, await this.transfer.template(), 'plantilla-casos-soporte.xlsx');
  }

  // Both exports take the filters of the list, and are answered once the file exists (`download`).

  @Permission('casos.ver', 'exportar')
  @Get('export/xlsx')
  async xlsx(@Query() query: TicketQuery, @Res({ passthrough: true }) res: Response, @Asking() asker: Asker): Promise<StreamableFile> {
    const file = await this.transfer.xlsx(parseTicketFilters(query), asker);
    return download(res, file, datedFileName('casos-soporte', 'xlsx'));
  }

  @Permission('casos.ver', 'exportar')
  @Get('export/pdf')
  async pdf(@Query() query: TicketQuery, @Res({ passthrough: true }) res: Response, @Asking() asker: Asker): Promise<StreamableFile> {
    const file = await this.transfer.pdf(parseTicketFilters(query), asker);
    return download(res, file, datedFileName('casos-soporte', 'pdf'));
  }
}
