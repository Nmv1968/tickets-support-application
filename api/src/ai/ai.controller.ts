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
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { AnyPermission, Member, Permission } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import { FEW_FIELDS, MB, Uploads } from '../common/uploads';
import { TicketsService } from '../tickets/tickets.service';
import type { TicketDetailDto } from '../tickets/ticket-mappers';
import { AiService } from './ai.service';
import type { ProviderConfigDto, TicketDraft } from './ai.service';
import { AiError, isProviderId } from './types';
import type { AiModelInfo, ProviderId } from './types';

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

/** Provider problems reach the user as HTTP 422 with a readable message. */
async function run<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof AiError) throw new UnprocessableEntityException(error.message);
    throw error;
  }
}

@Controller('ai')
export class AiController {
  constructor(
    private readonly ai: AiService,
    private readonly tickets: TicketsService,
  ) {}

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
    return run(() => this.ai.models(providerId(dto.provider), { apiKey: dto.apiKey, baseUrl: dto.baseUrl }));
  }

  @Permission('config.ia')
  @Post('test/:provider')
  @HttpCode(HttpStatus.OK)
  test(@Param('provider') provider: string): Promise<{ ok: boolean; message: string; ms: number }> {
    return run(() => this.ai.test(providerId(provider)));
  }

  /** Drafts the message for the client of one case and returns the updated case. Who only closes cases writes it too. */
  @AnyPermission('casos.editar', 'casos.cerrar')
  @Post('reply/:ticketId')
  @HttpCode(HttpStatus.OK)
  async reply(@Param('ticketId', IdPipe) ticketId: number): Promise<TicketDetailDto> {
    await run(() => this.ai.reply(ticketId));
    return this.tickets.get(ticketId);
  }

  @Permission('casos.editar')
  @Post('analyze')
  @HttpCode(HttpStatus.OK)
  @Uploads(ANALYZE_LIMITS, FilesInterceptor('images', MAX_IMAGES, { limits: ANALYZE_LIMITS }))
  analyze(@UploadedFiles() files: Express.Multer.File[] | undefined, @Body('text') text?: unknown): Promise<TicketDraft> {
    const images = files ?? [];
    // Nothing checks a single value of the body before it gets here: a form field sent twice
    // arrives as an array, and a JSON body can carry a number or an object.
    if (text !== undefined && typeof text !== 'string') throw new BadRequestException('El campo "text" no es válido. Debe ser un solo texto.');
    const cleanText = (text ?? '').trim().slice(0, 8000);
    if (!images.length && !cleanText) throw new BadRequestException('Envía una imagen o un texto');
    if (images.some((file) => !IMAGE_TYPES.includes(file.mimetype))) {
      throw new BadRequestException('Solo se aceptan imágenes JPG, PNG, WEBP o GIF');
    }
    return run(() =>
      this.ai.analyze(
        cleanText,
        images.map((file) => ({ mime: file.mimetype, base64: file.buffer.toString('base64') })),
      ),
    );
  }
}
