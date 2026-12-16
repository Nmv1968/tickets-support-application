import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post } from '@nestjs/common';
import { CurrentSession, Member, Permission } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import type { RequestSession } from '../common/session-token';
import { CreateRoleDto, RolesService, UpdateRoleDto } from './roles.service';
import type { RoleDto } from './roles.service';

/** The roles a user of the space may have. Everybody in it may read them: nothing here says who has which. Who manages the users makes them. */
@Controller('roles')
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  @Member()
  @Get()
  list(): Promise<RoleDto[]> {
    return this.roles.list();
  }

  @Permission('usuarios.gestionar')
  @Post()
  create(@Body() dto: CreateRoleDto, @CurrentSession() session: RequestSession): Promise<RoleDto> {
    return this.roles.create(dto, session);
  }

  @Permission('usuarios.gestionar')
  @Patch(':id')
  update(@Param('id', IdPipe) id: number, @Body() dto: UpdateRoleDto, @CurrentSession() session: RequestSession): Promise<RoleDto> {
    return this.roles.update(id, dto, session);
  }

  /** Only a role nobody has. */
  @Permission('usuarios.gestionar')
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id', IdPipe) id: number, @CurrentSession() session: RequestSession): Promise<void> {
    return this.roles.remove(id, session);
  }
}
