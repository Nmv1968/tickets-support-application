import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, SystemRole } from '@prisma/client';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import type { AuditTarget } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { changedFields } from '../common/changed-fields';
import { searchKey } from '../common/labels';
import { requiredName } from '../common/named-catalog';
import { PERMISSION_KEYS, normalizePermissions, permissionValue, rolePermissions } from '../common/permissions';
import type { PermissionKey } from '../common/permissions';
import { violatesUnique } from '../common/prisma-exception.filter';
import type { TokenPayload } from '../common/session-token';
import { STORABLE, notStorable, tooLong } from '../common/validation';
import { EventsService } from '../events/events.service';
import { currentSpaceId } from '../spaces/current-space';
import { holdEdits, lockEdit } from '../spaces/edit-lock';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';
import { refuseBeyond, stillManages } from './managers';
import { agentRole } from './users.service';

/** The longest name of a role. */
export const ROLE_NAME_MAX = 60;

/** The most roles a space has, the two system ones among them. */
export const MAX_ROLES = 50;

const PERMISSION_LIST = { message: `Los permisos deben ser una lista de: ${PERMISSION_KEYS.join(', ')}` };

/** `POST /roles`. */
export class CreateRoleDto {
  @IsString()
  @MinLength(1, { message: 'El nombre es obligatorio' })
  @MaxLength(ROLE_NAME_MAX, tooLong('El nombre', ROLE_NAME_MAX))
  @Matches(STORABLE, notStorable('El nombre'))
  name!: string;

  /** The whole set, with what each one implies (`checkedPermissions`). */
  @IsArray(PERMISSION_LIST)
  @ArrayMaxSize(PERMISSION_KEYS.length, PERMISSION_LIST)
  @IsIn(PERMISSION_KEYS, { ...PERMISSION_LIST, each: true })
  permissions!: PermissionKey[];
}

/** `PATCH /roles/:id`: what is sent, the rest stays. The permissions sent are the whole set from then on. */
export class UpdateRoleDto {
  @IsOptional()
  @IsString()
  @MinLength(1, { message: 'El nombre es obligatorio' })
  @MaxLength(ROLE_NAME_MAX, tooLong('El nombre', ROLE_NAME_MAX))
  @Matches(STORABLE, notStorable('El nombre'))
  name?: string;

  @IsOptional()
  @IsArray(PERMISSION_LIST)
  @ArrayMaxSize(PERMISSION_KEYS.length, PERMISSION_LIST)
  @IsIn(PERMISSION_KEYS, { ...PERMISSION_LIST, each: true })
  permissions?: PermissionKey[];
}

export interface RoleDto {
  id: number;
  name: string;
  /** Which of the two roles every space has, null for one the team made. */
  systemKey: SystemRole | null;
  /** What it lets do, with what each permission implies. */
  permissions: PermissionKey[];
}

const ROLE = { id: true, name: true, systemKey: true, permissions: true } satisfies Prisma.SpaceRoleSelect;

const roleDto = (role: Prisma.SpaceRoleGetPayload<{ select: typeof ROLE }>): RoleDto => ({
  id: role.id,
  name: role.name,
  systemKey: role.systemKey,
  permissions: rolePermissions(role),
});

/**
 * The permissions of a request as a role keeps them: each once, in the order of `PERMISSION_KEYS`. 400 for a
 * set without what one of them implies: whoever asks for it is told, instead of getting a role with more than
 * they said.
 */
function checkedPermissions(asked: readonly PermissionKey[]): PermissionKey[] {
  if (asked.length === 0) throw new BadRequestException('Elige al menos un permiso para el rol.');
  const permissions = normalizePermissions(asked);
  const missing = permissions.filter((key) => !asked.includes(key));
  if (missing.length === 0) return permissions;
  const without = asked.filter((key) => normalizePermissions([key]).some((implied) => missing.includes(implied)));
  throw new BadRequestException(`Con ${[...new Set(without)].join(', ')} el rol necesita también ${missing.join(', ')}.`);
}

/** The role as `refuseBeyond` asks for one, before there is a row. */
const rights = (permissions: readonly PermissionKey[]) => ({ systemKey: null, permissions: permissions.map(permissionValue) });

const target = (id: number): AuditTarget => ({ type: 'role', id });

/**
 * The roles of the space of the request (docs/multi-tenant.md 4): the two system ones, which are the same in every
 * space and nobody changes, and the ones its team makes. Who manages the users manages them, as far as their own
 * role goes (`refuseBeyond`). Each change goes in one transaction with its row of the audit, under the lock of the
 * role (`lockRoles`), which whatever rests on it holds: nobody is given a role that is being deleted, and nobody
 * manages the users with a permission their role no longer has.
 */
@Injectable()
export class RolesService {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly events: EventsService,
    private readonly audit: AuditService,
  ) {}

  /** The system roles first, Administrador and Agente; then the ones of the team, by name. */
  async list(): Promise<RoleDto[]> {
    const roles = await this.prisma.spaceRole.findMany({ select: ROLE, orderBy: [{ systemKey: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }] });
    return roles.map(roleDto);
  }

  /** Makes a role, for who has the session `session`. */
  async create(dto: CreateRoleDto, session: TokenPayload): Promise<RoleDto> {
    const spaceId = currentSpaceId();
    const name = requiredName(dto.name);
    const permissions = checkedPermissions(dto.permissions);
    return unlessTaken(() =>
      this.prisma.tenantTransaction(async (tx) => {
        await holdEdits(tx, 'user', session.sub);
        const manager = await stillManages(tx, spaceId, session);
        refuseBeyond(manager, rights(permissions), 'role');
        // Of two at once with one place left, the second counts the first.
        await lockEdit(tx, 'roles', spaceId);
        if ((await tx.spaceRole.count({ where: { spaceId } })) >= MAX_ROLES) {
          throw new ConflictException(`Ya hay ${MAX_ROLES} roles, que es el máximo. Elimina uno que nadie tenga para crear otro.`);
        }
        const data = { spaceId, name, nameKey: searchKey(name), permissions: permissions.map(permissionValue) };
        const role = await tx.spaceRole.create({ data, select: ROLE });
        await this.audit.record(tx, { action: 'roles.created', target: target(role.id), details: { name, permissions } });
        return roleDto(role);
      }),
    );
  }

  /** Changes the name or the permissions of a role: what it lets do from now on, to everybody who has it. Their sessions go on. */
  async update(id: number, dto: UpdateRoleDto, session: TokenPayload): Promise<RoleDto> {
    const spaceId = currentSpaceId();
    // `@IsOptional()` lets a null through: not sent.
    const name = dto.name == null ? null : requiredName(dto.name);
    const permissions = dto.permissions == null ? null : checkedPermissions(dto.permissions);
    const { role, changed } = await unlessTaken(() =>
      this.prisma.tenantTransaction(async (tx) => {
        const before = await this.editable(tx, spaceId, id, session);
        if (permissions) refuseBeyond(before.manager, rights(permissions), 'role');
        const had = before.role.permissions;
        const has = permissions ?? had;
        const renamed = changedFields({ name: before.role.name }, { name: name ?? before.role.name });
        const granted = has.filter((key) => !had.includes(key));
        const revoked = had.filter((key) => !has.includes(key));
        if (!renamed && !granted.length && !revoked.length) return { role: before.role, changed: false };

        const data = { name: name ?? undefined, nameKey: name === null ? undefined : searchKey(name), permissions: has.map(permissionValue) };
        const role = await tx.spaceRole.update({ where: { id }, data, select: ROLE });
        const details = { name: before.role.name, ...(renamed ?? { before: {}, after: {} }), granted, revoked };
        await this.audit.record(tx, { action: 'roles.updated', target: target(id), details });
        return { role: roleDto(role), changed: true };
      }),
    );
    // Once it is committed: the streams of who has the role ask again what they may do.
    if (changed) this.events.rolesChanged({ roleId: id, spaceId });
    return role;
  }

  /** Deletes a role nobody has. Who was taken out of the space with it keeps their row, as an agent: only the console puts them in again, with the role it chooses. */
  async remove(id: number, session: TokenPayload): Promise<void> {
    const spaceId = currentSpaceId();
    await this.prisma.tenantTransaction(async (tx) => {
      const { role } = await this.editable(tx, spaceId, id, session);
      const { name, permissions } = role;
      // The deactivated ones have it too: they may be activated again.
      const users = await tx.membership.count({ where: { spaceId, roleId: id, removedAt: null } });
      if (users > 0) {
        throw new ConflictException(
          users === 1 ? `1 usuario tiene el rol «${name}». Dale otro rol antes de eliminarlo.` : `${users} usuarios tienen el rol «${name}». Dales otro rol antes de eliminarlo.`,
        );
      }
      await tx.membership.updateMany({ where: { spaceId, roleId: id }, data: { roleId: (await agentRole(tx, spaceId)).id } });
      await tx.spaceRole.delete({ where: { id } });
      await this.audit.record(tx, { action: 'roles.deleted', target: target(id), details: { name, permissions } });
    });
  }

  /**
   * The role `id` under the lock of its edits, for who has `session` and may change it, and who that is: 404 for a
   * role that is not there, 409 for a system one, and the 403s of `stillManages` and of `refuseBeyond`.
   */
  private async editable(tx: ScopedTx, spaceId: number, id: number, session: TokenPayload) {
    await holdEdits(tx, 'user', session.sub);
    const manager = await stillManages(tx, spaceId, session, { edit: id });
    const row = await tx.spaceRole.findUnique({ where: { id }, select: ROLE });
    if (!row) throw new NotFoundException('El rol no existe');
    if (row.systemKey) throw new ConflictException('Los roles Administrador y Agente son los mismos en todo el sistema: no se pueden cambiar ni eliminar.');
    refuseBeyond(manager, row, 'role');
    return { manager, role: roleDto(row) };
  }
}

/** Does `write`, which stores a name: the 409 of one that another role of the space has, capitals and accents aside. */
async function unlessTaken<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    throw violatesUnique(error, 'SpaceRole', 'nameKey') ? new ConflictException('Ya existe un rol con ese nombre') : error;
  }
}
