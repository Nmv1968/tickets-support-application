import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { IsInt, Max, Min } from 'class-validator';
import { CurrentUser, Permission } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { IdPipe, MAX_ID } from '../common/id.pipe';
import { NOTICE_NOT_FOUND, NoticesService } from './notices.service';
import type { NoticesAnswer } from './notices.service';

const NO_NOTICE = { message: NOTICE_NOT_FOUND };

/** `PUT /notices/read`. */
export class ReadNoticesDto {
  /** The newest notice they have seen: that one and every one before it are read. */
  @IsInt() @Min(1, NO_NOTICE) @Max(MAX_ID, NO_NOTICE) id!: number;
}

/**
 * The notices of the bell of who asks: the cases somebody else made them a responsible of. For who may see the
 * cases, as the bell is. Under /notices and not /tickets: marking one read changes no case, and
 * `ChangeEventsInterceptor` would tell every browser of the space that one did.
 */
@Permission('casos.ver')
@Controller('notices')
export class NoticesController {
  constructor(private readonly notices: NoticesService) {}

  @Get()
  list(@CurrentUser() user: AuthUser): Promise<NoticesAnswer> {
    return this.notices.list(user);
  }

  /** "Marcar como leídos". */
  @Put('read')
  read(@Body() { id }: ReadNoticesDto, @CurrentUser() user: AuthUser): Promise<NoticesAnswer> {
    return this.notices.markUpTo(user, id);
  }

  /** The person opened the case of one. */
  @Put(':id/read')
  readOne(@Param('id', IdPipe) id: number, @CurrentUser() user: AuthUser): Promise<NoticesAnswer> {
    return this.notices.markOne(user, id);
  }
}
