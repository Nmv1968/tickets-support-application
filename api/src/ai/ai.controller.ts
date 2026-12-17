import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  UnprocessableEntityException,
  UploadedFiles,
  UseFilters,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { readFile } from 'node:fs/promises';
import { AnyPermission, CurrentUser, Member, Permission } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import { RetryAfterFilter, TooManyAttemptsException } from '../common/retry-after';
import { Slots } from '../common/slots';
import { FEW_FIELDS, MB, Uploads } from '../common/uploads';
import { currentSpaceId } from '../spaces/current-space';
import { incomingStorage, removeFiles } from '../tickets/attachment-files';
import { TicketsService } from '../tickets/tickets.service';
import type { TicketDetailDto } from '../tickets/ticket-mappers';
import { AiService } from './ai.service';
import type { ProviderConfigDto, TicketDraft } from './ai.service';
import { RefusedAddressError } from './guarded-fetch';
import { AiError, isProviderId } from './types';
import type { AiImage, AiModelInfo, ProviderId } from './types';

class SaveConfigDto {
  @IsOptional() @IsString() @MaxLength(500) apiKey?: string;
  @IsOptional() @IsString() @MaxLength(300) baseUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(200) model?: string | null;
  @IsOptional() @IsBoolean() active?: boolean;
}

class ModelsDto {
  @IsString() provider!: string;
  @IsOptional() @IsString() @MaxLength(500) apiKey?: string;
  @IsOptional() @IsString() @MaxLength(300) baseUrl?: string | null;
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const MAX_IMAGE_BYTES = 8 * MB;
const MAX_IMAGES = 4;
/** The text goes in a field of the form, and may be a long chat pasted whole: up to 1 MB, of which the AI is given the start. */
const ANALYZE_LIMITS = { fileSize: MAX_IMAGE_BYTES, files: MAX_IMAGES, fields: FEW_FIELDS.fields, fieldSize: MB };

function providerId(value: string): ProviderId {
  if (!isProviderId(value)) throw new BadRequestException('Proveedor de IA desconocido');
  return value;
}

/**
 * Calls to the AI a space may have in progress at once. Whoever configures its AI may own the server,
 * which decides how long each call lasts and how much memory its answer takes (`MAX_ANSWER_BYTES`), and
 * the memory of the API is the one of every space. Each space has its own, so that none can leave the
 * others without AI.
 */
export const MAX_CALLS = 10;

/**
 * Bytes of images that may be at the AI at once: of one space, the most that one analysis sends, and of all of them.
 * They are in memory until it answers, in base64, inside the JSON and on their way out: up to six times their size.
 * Without this, ten analyses at once ended the API. The web sends each image with some hundreds of KB.
 */
export const MAX_SPACE_IMAGE_BYTES = MAX_IMAGES * MAX_IMAGE_BYTES;
export const MAX_API_IMAGE_BYTES = 2 * MAX_SPACE_IMAGE_BYTES;
/** Whose place the ones of the whole API take. */
const API = 0;

/** What the 429 of a call too many says to wait. */
const RETRY_MS = 10_000;

@Controller('ai')
@UseFilters(RetryAfterFilter)
export class AiController {
  private readonly calls = new Slots(MAX_CALLS);
  private readonly spaceImages = new Slots(MAX_SPACE_IMAGE_BYTES);
  private readonly apiImages = new Slots(MAX_API_IMAGE_BYTES);

  constructor(
    private readonly ai: AiService,
    private readonly tickets: TicketsService,
  ) {}

  /**
   * Asks the provider for something. Its problems reach the user as HTTP 422 with a readable message, an
   * address the API does not call, as a 400, and a call too many of the space, as a 429.
   */
  private async run<T>(action: () => Promise<T>): Promise<T> {
    const release = this.calls.claim(currentSpaceId());
    if (!release) {
      throw new TooManyAttemptsException(`El equipo ya tiene ${MAX_CALLS} solicitudes a la IA en curso. Espera a que termine alguna e intenta de nuevo.`, RETRY_MS);
    }
    try {
      return await action();
    } catch (error) {
      if (error instanceof RefusedAddressError) throw new BadRequestException(error.message);
      if (error instanceof AiError) throw new UnprocessableEntityException(error.message);
      throw error;
    } finally {
      release();
    }
  }

  /**
   * Whether the AI can be asked for something now: an active provider with a model chosen. For
   * every user, to offer the AI actions; the configuration itself, with the key and the address,
   * is for who has `config.ia`.
   */
  @Member()
  @Get('status')
  async status(): Promise<{ ready: boolean }> {
    return { ready: await this.ai.ready() };
  }

  @Permission('config.ia')
  @Get('config')
  config(): Promise<ProviderConfigDto[]> {
    return this.ai.config();
  }

  @Permission('config.ia')
  @Put('config/:provider')
  @HttpCode(HttpStatus.NO_CONTENT)
  save(@Param('provider') provider: string, @Body() dto: SaveConfigDto): Promise<void> {
    return this.ai.save(providerId(provider), dto);
  }

  @Permission('config.ia')
  @Post('models')
  @HttpCode(HttpStatus.OK)
  models(@Body() dto: ModelsDto): Promise<AiModelInfo[]> {
    return this.run(() => this.ai.models(providerId(dto.provider), { apiKey: dto.apiKey, baseUrl: dto.baseUrl }));
  }

  @Permission('config.ia')
  @Post('test/:provider')
  @HttpCode(HttpStatus.OK)
  test(@Param('provider') provider: string): Promise<{ ok: boolean; message: string; ms: number }> {
    return this.run(() => this.ai.test(providerId(provider)));
  }

  /** Drafts the message for the client of one case and returns the updated case. Who only closes cases writes it too. */
  @AnyPermission('casos.editar', 'casos.cerrar')
  @Post('reply/:ticketId')
  @HttpCode(HttpStatus.OK)
  async reply(@Param('ticketId', IdPipe) ticketId: number, @CurrentUser() user: AuthUser): Promise<TicketDetailDto> {
    await this.run(() => this.ai.reply(ticketId, user));
    return this.tickets.get(ticketId);
  }

  @Permission('casos.editar')
  @Post('analyze')
  @HttpCode(HttpStatus.OK)
  @Uploads(ANALYZE_LIMITS, FilesInterceptor('images', MAX_IMAGES, { storage: incomingStorage, limits: ANALYZE_LIMITS }))
  async analyze(@UploadedFiles() files: Express.Multer.File[] | undefined, @CurrentUser() user: AuthUser, @Body('text') text?: unknown): Promise<TicketDraft> {
    const images = files ?? [];
    try {
      // Nothing checks a single value of the body before it gets here: a form field sent twice
      // arrives as an array, and a JSON body can carry a number or an object.
      if (text !== undefined && typeof text !== 'string') throw new BadRequestException('El campo "text" no es válido. Debe ser un solo texto.');
      const cleanText = (text ?? '').trim().slice(0, 8000);
      if (!images.length && !cleanText) throw new BadRequestException('Envía una imagen o un texto');
      if (images.some((file) => !IMAGE_TYPES.includes(file.mimetype))) {
        throw new BadRequestException('Solo se aceptan imágenes JPG, PNG, WEBP o GIF');
      }
      return await this.run(() => this.withImages(images, (read) => this.ai.analyze(cleanText, read, user)));
    } finally {
      await removeFiles(images.map(({ path }) => path));
    }
  }

  /** Does `work` with the images read from the disk, where multer left them, once there is room in memory for them. */
  private async withImages<T>(images: Express.Multer.File[], work: (read: AiImage[]) => Promise<T>): Promise<T> {
    const bytes = images.reduce((sum, { size }) => sum + size, 0);
    const ofSpace = this.spaceImages.claim(currentSpaceId(), bytes);
    const ofApi = ofSpace && this.apiImages.claim(API, bytes);
    try {
      if (!ofApi) {
        throw new TooManyAttemptsException('Ya se están analizando muchas imágenes a la vez. Espera a que termine algún análisis e intenta de nuevo.', RETRY_MS);
      }
      const read: AiImage[] = [];
      // One after another, so that only the base64 of each one stays.
      for (const { mimetype, path } of images) read.push({ mime: mimetype, base64: await readFile(path, 'base64') });
      return await work(read);
    } finally {
      ofApi?.();
      ofSpace?.();
    }
  }
}
