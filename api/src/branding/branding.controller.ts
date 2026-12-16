import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Put,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { Member, Public, SpaceAdmin } from '../common/auth';
import { FEW_FIELDS, MB, Uploads } from '../common/uploads';
import { currentSpaceId } from '../spaces/current-space';
import { BrandingService } from './branding.service';

/**
 * Hard stop for the upload itself, well above what the service accepts: a file between the two
 * gets the message of the service, which names the size a logo may really have.
 */
const UPLOAD_LIMIT_BYTES = 8 * MB;
const LOGO_LIMITS = { fileSize: UPLOAD_LIMIT_BYTES, files: 1, ...FEW_FIELDS };

@Controller('branding')
export class BrandingController {
  constructor(private readonly branding: BrandingService) {}

  /** What the web needs before anyone logs in: whether there is a logo, and which one (`BrandingService.defaultLogo`). */
  @Public()
  @Get()
  async info(): Promise<{ logoVersion: string | null }> {
    return { logoVersion: (await this.branding.defaultLogo())?.version ?? null };
  }

  /** The same inside a space: its own logo, whatever the login page shows. */
  @Member()
  @Get('space')
  async spaceInfo(): Promise<{ logoVersion: string | null }> {
    return { logoVersion: (await this.branding.logo(currentSpaceId()))?.version ?? null };
  }

  /**
   * The logo itself. Public: the login page and the browser tab icon ask for it without a session.
   * The web asks with the version in the address, so a browser may keep the answer for good; a new
   * logo has a new address. The version is also what finds the space of the logo (`Space.logoHash`):
   * a person who has not logged in has no space yet.
   */
  @Public()
  @Get('logo')
  async logo(@Res({ passthrough: true }) res: Response, @Query('v') version?: unknown): Promise<StreamableFile> {
    const logo = await this.branding.logoByHash(version);
    if (!logo) throw new NotFoundException('No hay un logo configurado');
    res.set({
      'Content-Type': logo.mime,
      'Content-Length': String(logo.data.length),
      'Cache-Control': 'public, max-age=31536000, immutable',
      // The file came from a person: the browser must take it as the image it was checked to be.
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
    });
    return new StreamableFile(logo.data);
  }

  @SpaceAdmin()
  @Put('logo')
  @Uploads(LOGO_LIMITS, FileInterceptor('file', { limits: LOGO_LIMITS }))
  async setLogo(@UploadedFile() file: Express.Multer.File | undefined): Promise<{ logoVersion: string }> {
    if (!file) throw new BadRequestException('No se recibió ninguna imagen');
    return { logoVersion: (await this.branding.setLogo(file.buffer)).version };
  }

  @SpaceAdmin()
  @Delete('logo')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeLogo(): Promise<void> {
    await this.branding.removeLogo();
  }
}
