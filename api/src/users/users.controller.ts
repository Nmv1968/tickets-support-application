import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, UseFilters } from '@nestjs/common';
import { CurrentSession, CurrentUser, Member, Permission } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import { RetryAfterFilter } from '../common/retry-after';
import type { RequestSession } from '../common/session-token';
import { CreateUserDto, UpdateUserDto, UsersService } from './users.service';
import type { UserDto, UserName } from './users.service';

/**
 * The people who log in (`UsersService`). The list is open to every user, since the case list
 * names who registered each case, with nothing but the names for who does not manage them, and so is
 * the list of who registered a case. The rest is for who does, as far as their own role goes
 * (`refuseBeyond`).
 */
@UseFilters(RetryAfterFilter)
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Member()
  @Get()
  list(@CurrentUser() me: AuthUser): Promise<UserDto[] | UserName[]> {
    return this.users.list(me);
  }

  /** Everyone who registered a case of the space, members or not: the filter "Registrado por" of the list. */
  @Member()
  @Get('creators')
  creators(): Promise<UserName[]> {
    return this.users.creators();
  }

  @Permission('usuarios.gestionar')
  @Post()
  create(@Body() dto: CreateUserDto, @CurrentUser() me: AuthUser, @CurrentSession() session: RequestSession): Promise<UserDto> {
    return this.users.create(dto, me, session);
  }

  @Permission('usuarios.gestionar')
  @Patch(':id')
  update(@Param('id', IdPipe) id: number, @Body() dto: UpdateUserDto, @CurrentUser() me: AuthUser, @CurrentSession() session: RequestSession): Promise<UserDto> {
    return this.users.update(id, dto, me, session);
  }

  /** Takes a user out of the space. Their account stays, and so do the other spaces they are in. */
  @Permission('usuarios.gestionar')
  @Delete(':id/membership')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeMembership(@Param('id', IdPipe) id: number, @CurrentUser() me: AuthUser, @CurrentSession() session: RequestSession): Promise<void> {
    return this.users.removeMembership(id, me, session);
  }
}
