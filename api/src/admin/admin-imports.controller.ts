import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Req } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentSession, Superadmin } from '../common/auth';
import type { RequestSession } from '../common/session-token';
import { ImportFolder } from '../spaces/import/import-folder';
import type { ServerFile } from '../spaces/import/import-folder';
import { ImportUploads } from '../spaces/import/import-uploads';
import type { ImportUpload } from '../spaces/import/import-uploads';
import { SpaceImports } from '../spaces/import/space-imports';
import type { ImportJob } from '../spaces/import/space-imports';
import { AdminImportsService } from './admin-imports.service';
import { NewUploadDto, OpenImportDto, PassphraseDto, StartImportDto } from './admin.dto';

/**
 * The import that makes a space (docs/multi-tenant.md 6.2). There is one at a time in the installation, in the
 * background, and the console asks how it goes: `checking`, perhaps `locked` until somebody writes its passphrase,
 * `ready` until somebody answers what its preview asks, `importing`, and `done` or `failed`.
 */
@Superadmin()
@Controller('admin/imports')
export class AdminImportsController {
  constructor(
    private readonly imports: SpaceImports,
    private readonly opening: AdminImportsService,
    private readonly uploads: ImportUploads,
    private readonly folder: ImportFolder,
  ) {}

  /** The one there is, in progress or just over. With none, the answer is empty. */
  @Get()
  current(): ImportJob | null {
    return this.imports.current();
  }

  /** Begins to read a file that was uploaded whole, or one of the folder of the server. Nothing is written until `start`. */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  open(@Body() dto: OpenImportDto): Promise<ImportJob> {
    return this.opening.open(dto);
  }

  // The addresses with a name go before the ones with an id, which would take them.

  /** What there is in the folder of the server. */
  @Get('files')
  files(): Promise<ServerFile[]> {
    return this.folder.list();
  }

  /** Makes room for a file that will arrive by parts. */
  @Post('uploads')
  begin(@Body() { name, size }: NewUploadDto): Promise<ImportUpload> {
    return this.uploads.begin(name, size);
  }

  /** Which parts of it are here: what an upload that was cut goes on from. */
  @Get('uploads/:id')
  upload(@Param('id') id: string): ImportUpload {
    return this.uploads.get(id);
  }

  /**
   * One part, from 1, as it is (`application/octet-stream`): not a form, so the request is read here and no
   * parser touches it. `X-Part-Sha256` may say what it has to be.
   *
   * Out of the general limit of requests: a file of 20 GB is 2,500 parts, and a fast network sends them in less
   * than three minutes. What bounds it is that only a superadmin gets here, with an upload begun before, of which
   * there are few at a time and of a size already said.
   */
  @SkipThrottle()
  @Put('uploads/:id/parts/:part')
  @HttpCode(HttpStatus.NO_CONTENT)
  write(@Param('id') id: string, @Param('part') part: string, @Req() req: Request): Promise<void> {
    const bytes = req.headers['content-length'];
    return this.uploads.write(id, /^\d+$/.test(part) ? Number(part) : NaN, { body: req, bytes: bytes === undefined ? null : Number(bytes), sha256: req.get('x-part-sha256') });
  }

  @Delete('uploads/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeUpload(@Param('id') id: string): Promise<void> {
    return this.uploads.remove(id);
  }

  @Get(':id')
  one(@Param('id') id: string): ImportJob {
    return this.imports.get(id);
  }

  /** The passphrase of an encrypted package. */
  @Post(':id/passphrase')
  @HttpCode(HttpStatus.ACCEPTED)
  unlock(@Param('id') id: string, @Body() dto: PassphraseDto): ImportJob {
    return this.imports.unlock(id, dto.passphrase);
  }

  /** Makes the space, with the answers to the preview. Refused, the import waits for other ones. */
  @Post(':id/start')
  @HttpCode(HttpStatus.ACCEPTED)
  start(@Param('id') id: string, @Body() dto: StartImportDto, @CurrentSession() session: RequestSession): Promise<ImportJob> {
    return this.imports.start(id, dto, session);
  }

  /** Cancels it, and undoes what it wrote; or forgets one that is over. */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id') id: string): Promise<void> {
    return this.imports.remove(id);
  }
}
