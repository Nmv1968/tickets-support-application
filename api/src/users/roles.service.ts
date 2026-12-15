import { Injectable } from '@nestjs/common';
import type { SystemRole } from '@prisma/client';
import { rolePermissions } from '../common/permissions';
import type { PermissionKey } from '../common/permissions';
import { TenantPrisma } from '../spaces/tenant-prisma';

export interface RoleDto {
  id: number;
  name: string;
  /** Which of the two roles every space has, null for one the team made. */
  systemKey: SystemRole | null;
  /** What it lets do, with what each permission implies. */
  permissions: PermissionKey[];
}

/** The roles of the space of the request. Only read until phase 4, which lets a team make its own. */
@Injectable()
export class RolesService {
  constructor(private readonly prisma: TenantPrisma) {}

  /** The system roles first, Administrador and Agente; then the ones of the team, by name. */
  async list(): Promise<RoleDto[]> {
    const roles = await this.prisma.spaceRole.findMany({ orderBy: [{ systemKey: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }] });
    return roles.map((role) => ({ id: role.id, name: role.name, systemKey: role.systemKey, permissions: rolePermissions(role) }));
  }
}
