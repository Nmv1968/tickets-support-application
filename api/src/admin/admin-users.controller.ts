import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, UseFilters } from '@nestjs/common';
import { CurrentSession, Superadmin } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import { RetryAfterFilter } from '../common/retry-after';
import type { RequestSession } from '../common/session-token';
import { AdminUsersService, parseUsersQuery } from './admin-users.service';
import { AdminPasswordDto, CreateAdminUserDto, UpdateAdminUserDto } from './admin.dto';
import type { AdminUserDto, AdminUsersPage } from './admin.dto';

/** The users of the installation, whatever space they are in. Their roles are in `admin/spaces/:id/members`. */
@Superadmin()
@UseFilters(RetryAfterFilter)
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

  @Get()
  list(@Query() query: Record<string, unknown>): Promise<AdminUsersPage> {
    return this.users.list(parseUsersQuery(query));
  }

  @Post()
  create(@Body() dto: CreateAdminUserDto, @CurrentSession() session: RequestSession): Promise<AdminUserDto> {
    return this.users.create(dto, session);
  }

  /** Their name, whether they may come in anywhere, and whether they are a superadmin. */
  @Patch(':id')
  update(@Param('id', IdPipe) id: number, @Body() dto: UpdateAdminUserDto, @CurrentSession() session: RequestSession): Promise<AdminUserDto> {
    return this.users.update(id, dto, session);
  }

  /** Another password, which they have to change as they log in. */
  @Post(':id/password')
  @HttpCode(HttpStatus.OK)
  setPassword(@Param('id', IdPipe) id: number, @Body() dto: AdminPasswordDto, @CurrentSession() session: RequestSession): Promise<AdminUserDto> {
    return this.users.setPassword(id, dto.password, session);
  }
}
