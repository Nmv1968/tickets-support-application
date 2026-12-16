import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, UseFilters } from '@nestjs/common';
import { CurrentSession, Superadmin } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import { RetryAfterFilter } from '../common/retry-after';
import type { RequestSession } from '../common/session-token';
import { AdminAssistantsService } from './admin-assistants.service';
import { CreateAssistantDto } from './admin.dto';
import type { AdminAssistantDto, AssistantCredentialsDto } from './admin.dto';

/** The assistant of each space. The two answers with a password are the only ones that ever have it. */
@Superadmin()
@UseFilters(RetryAfterFilter)
@Controller('admin')
export class AdminAssistantsController {
  constructor(private readonly assistants: AdminAssistantsService) {}

  @Get('assistants')
  list(): Promise<AdminAssistantDto[]> {
    return this.assistants.list();
  }

  @Post('spaces/:id/assistant')
  create(@Param('id', IdPipe) id: number, @Body() dto: CreateAssistantDto, @CurrentSession() session: RequestSession): Promise<AssistantCredentialsDto> {
    return this.assistants.create(id, dto, session);
  }

  @Post('spaces/:id/assistant/password')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Param('id', IdPipe) id: number, @CurrentSession() session: RequestSession): Promise<AssistantCredentialsDto> {
    return this.assistants.resetPassword(id, session);
  }

  /** Takes it out and closes its account. Answers the space as the list has it now, free for another one. */
  @Delete('spaces/:id/assistant')
  remove(@Param('id', IdPipe) id: number, @CurrentSession() session: RequestSession): Promise<AdminAssistantDto> {
    return this.assistants.remove(id, session);
  }
}
