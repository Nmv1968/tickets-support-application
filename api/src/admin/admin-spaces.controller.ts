import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put } from '@nestjs/common';
import { Superadmin } from '../common/auth';
import { IdPipe } from '../common/id.pipe';
import type { UserDto } from '../users/users.service';
import { AdminSpacesService, CreateSpaceDto, MemberDto, SpaceStatusDto } from './admin-spaces.service';
import type { AdminSpaceDto } from './admin-spaces.service';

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
  create(@Body() dto: CreateSpaceDto): Promise<AdminSpaceDto> {
    return this.spaces.create(dto);
  }

  /** Suspends the space or opens it again. */
  @Patch(':id')
  setStatus(@Param('id', IdPipe) id: number, @Body() dto: SpaceStatusDto): Promise<AdminSpaceDto> {
    return this.spaces.setStatus(id, dto.status);
  }

  /** Puts the user in the space with that role, or gives them that role if they are in it already. */
  @Put(':id/members/:userId')
  putMember(@Param('id', IdPipe) id: number, @Param('userId', IdPipe) userId: number, @Body() dto: MemberDto): Promise<UserDto> {
    return this.spaces.putMember(id, userId, dto.roleId);
  }

  @Delete(':id/members/:userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeMember(@Param('id', IdPipe) id: number, @Param('userId', IdPipe) userId: number): Promise<void> {
    return this.spaces.removeMember(id, userId);
  }
}
