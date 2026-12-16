import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put } from '@nestjs/common';
import { CurrentSession, Superadmin } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import type { RequestSession } from '../common/session-token';
import type { UserDto } from '../users/users.service';
import { AdminSpacesService } from './admin-spaces.service';
import { CreateSpaceDto, DefaultSpaceDto, DeleteSpaceDto, MemberDto, UpdateSpaceDto } from './admin.dto';
import type { AdminRoleDto, AdminSpaceDto } from './admin.dto';

/** The spaces, for a superadmin, who need not be in any: the space comes in the path, never in `X-Space`. */
@Superadmin()
@Controller('admin/spaces')
export class AdminSpacesController {
  constructor(private readonly spaces: AdminSpacesService) {}

  @Get()
  list(): Promise<AdminSpaceDto[]> {
    return this.spaces.list();
  }

  @Post()
  create(@Body() dto: CreateSpaceDto, @CurrentSession() session: RequestSession): Promise<AdminSpaceDto> {
    return this.spaces.create(dto, session);
  }

  /** Changes its name, suspends it or opens it again. */
  @Patch(':id')
  update(@Param('id', IdPipe) id: number, @Body() dto: UpdateSpaceDto, @CurrentSession() session: RequestSession): Promise<AdminSpaceDto> {
    return this.spaces.update(id, dto, session);
  }

  /** Deletes the space, whose name comes in the body. 202: what it had goes after the answer, and until then it is in the list, `deleting`. */
  @Delete(':id')
  @HttpCode(HttpStatus.ACCEPTED)
  remove(@Param('id', IdPipe) id: number, @Body() dto: DeleteSpaceDto, @CurrentSession() session: RequestSession): Promise<AdminSpaceDto> {
    return this.spaces.remove(id, dto.name, session);
  }

  /** The roles a member of the space may have. `GET /roles` has them too, for whoever is in it: here nobody goes in. */
  @Get(':id/roles')
  roles(@Param('id', IdPipe) id: number): Promise<AdminRoleDto[]> {
    return this.spaces.roles(id);
  }

  /** Puts the user in the space with that role, or gives them that role if they are in it already. */
  @Put(':id/members/:userId')
  putMember(@Param('id', IdPipe) id: number, @Param('userId', IdPipe) userId: number, @Body() dto: MemberDto, @CurrentSession() session: RequestSession): Promise<UserDto> {
    return this.spaces.putMember(id, userId, dto.roleId, session);
  }

  @Delete(':id/members/:userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeMember(@Param('id', IdPipe) id: number, @Param('userId', IdPipe) userId: number, @CurrentSession() session: RequestSession): Promise<void> {
    return this.spaces.removeMember(id, userId, session);
  }
}

/** Which space is the default one. */
@Superadmin()
@Controller('admin/default-space')
export class DefaultSpaceController {
  constructor(private readonly spaces: AdminSpacesService) {}

  @Put()
  set(@Body() dto: DefaultSpaceDto, @CurrentSession() session: RequestSession): Promise<AdminSpaceDto> {
    return this.spaces.setDefault(dto.spaceId, session);
  }
}
