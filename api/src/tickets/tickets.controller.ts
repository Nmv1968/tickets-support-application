import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query } from '@nestjs/common';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { CurrentUser } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import { parseTicketFilters } from './ticket-filters';
import type { TicketQuery } from './ticket-filters';
import { EMPTY_NOTE, NOTE_TOO_LONG, TEXT_MAX, TicketInput } from './ticket-input';
import type { TicketDetailDto, TicketListDto } from './ticket-mappers';
import { TicketsService } from './tickets.service';

export class NoteDto {
  @IsString()
  @MinLength(1, { message: EMPTY_NOTE })
  @MaxLength(TEXT_MAX, NOTE_TOO_LONG)
  text!: string;
}

@Controller('tickets')
export class TicketsController {
  constructor(private readonly tickets: TicketsService) {}

  @Get()
  list(@Query() query: TicketQuery): Promise<{ items: TicketListDto[]; total: number; page: number; pageSize: number }> {
    return this.tickets.list(parseTicketFilters(query));
  }

  /** Delivery promises due, forgotten cases and SLA-overdue cases, for the notification bell. */
  @Get('reminders')
  reminders(): ReturnType<TicketsService['reminders']> {
    return this.tickets.reminders();
  }

  /**
   * A case by its code ("SOP-00012"), with the same answer as `GET /tickets/:id`. What the MCP server
   * looks a case up by: the code is made of the number of the case in its space, which is its id
   * only while the space numbers by id. 404 for a code that names no case and for a text that is not
   * a code. Before `:id`, as `reminders`, so that the path is never read as an id.
   */
  @Get('by-code/:code')
  getByCode(@Param('code') code: string): Promise<TicketDetailDto> {
    return this.tickets.getByCode(code);
  }

  @Get(':id')
  get(@Param('id', IdPipe) id: number): Promise<TicketDetailDto> {
    return this.tickets.get(id);
  }

  @Post()
  create(@Body() dto: TicketInput, @CurrentUser() user: AuthUser): Promise<TicketDetailDto> {
    return this.tickets.create(dto, user);
  }

  @Patch(':id')
  update(
    @Param('id', IdPipe) id: number,
    @Body() dto: TicketInput,
    @CurrentUser() user: AuthUser,
  ): Promise<TicketDetailDto> {
    return this.tickets.update(id, dto, user);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id', IdPipe) id: number): Promise<void> {
    return this.tickets.remove(id);
  }

  @Post(':id/notes')
  addNote(
    @Param('id', IdPipe) id: number,
    @Body() dto: NoteDto,
    @CurrentUser() user: AuthUser,
  ): Promise<TicketDetailDto> {
    return this.tickets.addNote(id, dto.text, user);
  }

  @Delete(':id/notes/:noteId')
  removeNote(
    @Param('id', IdPipe) id: number,
    @Param('noteId', IdPipe) noteId: number,
  ): Promise<TicketDetailDto> {
    return this.tickets.removeNote(id, noteId);
  }

  @Post(':id/timer/start')
  startTimer(@Param('id', IdPipe) id: number): Promise<TicketDetailDto> {
    return this.tickets.startTimer(id);
  }

  @Post(':id/timer/stop')
  stopTimer(@Param('id', IdPipe) id: number): Promise<TicketDetailDto> {
    return this.tickets.stopTimer(id);
  }
}
