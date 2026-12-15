import { Controller, Get } from '@nestjs/common';
import { Member } from '../common/auth';
import { RolesService } from './roles.service';
import type { RoleDto } from './roles.service';

/** The roles a user of the space may have. Everybody in it may read them: nothing here says who has which. */
@Controller('roles')
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  @Member()
  @Get()
  list(): Promise<RoleDto[]> {
    return this.roles.list();
  }
}
