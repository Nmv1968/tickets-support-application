import { Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Res, StreamableFile, UploadedFiles, UseGuards } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { createReadStream } from 'node:fs';
import { Permission } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import { FEW_FIELDS, Uploads } from '../common/uploads';
import { attachmentStorage } from './attachment-files';
import { AttachmentsService } from './attachments.service';
import { McpClientGuard } from './mcp-client.guard';
import type { TicketDetailDto } from './ticket-mappers';

const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_FILES = 10;
/** What one upload may carry. The largest request of the API: nginx admits it and little more (web/nginx.conf). */
const UPLOAD_LIMITS = { fileSize: MAX_FILE_BYTES, files: MAX_FILES, ...FEW_FIELDS };

@UseGuards(McpClientGuard)
@Controller()
export class AttachmentsController {
  constructor(private readonly attachments: AttachmentsService) {}

  /** The files go to disk as they arrive (`attachmentStorage`), and into place with their rows (`AttachmentsService.upload`). */
  @Permission('casos.editar')
  @Post('tickets/:id/attachments')
  @Uploads(UPLOAD_LIMITS, FilesInterceptor('files', MAX_FILES, { storage: attachmentStorage, limits: UPLOAD_LIMITS }))
  upload(@Param('id', IdPipe) id: number, @UploadedFiles() files: Express.Multer.File[] | undefined): Promise<TicketDetailDto> {
    return this.attachments.upload(id, files);
  }

  @Permission('casos.ver')
  @Get('attachments/:id')
  async download(@Param('id', IdPipe) id: number, @Res({ passthrough: true }) res: Response): Promise<StreamableFile> {
    const { attachment, path } = await this.attachments.find(id);
    res.set({
      'Content-Type': attachment.mime,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
      'X-Content-Type-Options': 'nosniff',
    });
    return new StreamableFile(createReadStream(path));
  }

  @Permission('casos.editar')
  @Delete('attachments/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id', IdPipe) id: number): Promise<void> {
    return this.attachments.remove(id);
  }
}
