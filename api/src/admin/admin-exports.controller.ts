import { Body, Controller, Delete, Get, HttpCode, HttpStatus, NotFoundException, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { CurrentSession, Superadmin } from '../common/auth';
import type { RequestSession } from '../common/session-token';
import { SpaceExports } from '../spaces/export/space-exports';
import type { ExportJob } from '../spaces/export/space-exports';
import { StartExportDto } from './admin.dto';

/**
 * The packages of the spaces (docs/multi-tenant.md 6.2): each one is prepared in the background, the console asks
 * how it goes, and the browser downloads it by its address, with the cookie of the session.
 */
@Superadmin()
@Controller('admin/exports')
export class AdminExportsController {
  constructor(private readonly exports: SpaceExports) {}

  /** The ones there are since the API started, the last one first. */
  @Get()
  list(): ExportJob[] {
    return this.exports.list();
  }

  /** Of a suspended space too. */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  start(@Body() dto: StartExportDto, @CurrentSession() session: RequestSession): Promise<ExportJob> {
    return this.exports.start(dto, session);
  }

  @Get(':id')
  one(@Param('id') id: string): ExportJob {
    return this.exports.get(id);
  }

  /** The package itself, sent from its file as fast as it is read. Express answers a range of it too: a browser goes on with a download that was cut. */
  @Get(':id/file')
  async download(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const { path, name } = this.exports.file(id);
    await new Promise<void>((resolve, reject) => {
      // Its folder begins with a dot, which Express would take for a file nobody should see.
      res.download(path, name, { dotfiles: 'allow' }, (error) => {
        // Once something went out there is nobody left to tell: the browser went away, or sees that the file is cut.
        if (!error || res.headersSent) resolve();
        else reject(new NotFoundException('El archivo de esa exportación ya no está. Vuelve a exportar el espacio.'));
      });
    });
  }

  /** Cancels the one in progress, or takes the package away. */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id') id: string): Promise<void> {
    return this.exports.remove(id);
  }
}
