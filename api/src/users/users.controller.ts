import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { CurrentUser, Member, Permission } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import { CreateUserDto, UpdateUserDto, UsersService } from './users.service';
import type { UserDto, UserName } from './users.service';

/**
 * The people who log in (`UsersService`). The list is open to every user, since the case list
 * names who registered each case, with nothing but the names for who does not manage them. Creating
 * and editing users is for administrators.
 */
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Member()
  @Get()
  list(@CurrentUser() me: AuthUser): Promise<UserDto[] | UserName[]> {
    return this.users.list(me);
  }

  @Permission('usuarios.gestionar')
  @Post()
  create(@Body() dto: CreateUserDto, @CurrentUser() me: AuthUser): Promise<UserDto> {
    return this.users.create(dto, me);
  }

  @Permission('usuarios.gestionar')
  @Patch(':id')
  update(@Param('id', IdPipe) id: number, @Body() dto: UpdateUserDto, @CurrentUser() me: AuthUser): Promise<UserDto> {
    return this.users.update(id, dto, me);
  }
}
