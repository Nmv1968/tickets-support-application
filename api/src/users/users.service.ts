import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, SystemRole } from '@prisma/client';
import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import type { AuditEvent, AuditRole, AuditTarget } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { ADMIN_ONLY_MESSAGE } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { changedFields } from '../common/changed-fields';
import { MAX_ID } from '../common/id.pipe';
import { rolePermissions } from '../common/permissions';
import { violatesUnique } from '../common/prisma-exception.filter';
import { END_SESSIONS } from '../common/session-token';
import { EventsService } from '../events/events.service';
import { currentSpaceId } from '../spaces/current-space';
import { lockEdit } from '../spaces/edit-lock';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';
import { createAccount, otherSpacesOf, refuseProtectedAccount } from './accounts';
import { lockAdmins, workingSpaceAdmin } from './admins';
import { hashPassword, loginName, seededUsernames } from './credentials';

const ROLE = { message: 'El rol debe ser ADMIN (administrador) o AGENT (agente)' };
/** The 400 of a role the space does not have, or that no role can be. */
const NO_ROLE = { message: 'El rol no existe' };

export class CreateUserDto {
  @IsString()
  @Matches(/^[a-z0-9._-]{3,40}$/i, { message: 'Usuario: 3 a 40 caracteres, solo letras, números, punto, guion' })
  username!: string;

  @IsString() @MinLength(1) @MaxLength(80) name!: string;
  @IsString() @MinLength(6) @MaxLength(200) password!: string;
  /** A role of the space (`GET /roles`). Left out, and `role` too, the new user is an agent. */
  @IsOptional() @IsInt() @Min(1, NO_ROLE) @Max(MAX_ID, NO_ROLE) roleId?: number;
  /** One of the two system roles, as v1 named them, for the clients that still send it. `roleId` wins over it. */
  @IsOptional() @IsEnum(SystemRole, ROLE) role?: SystemRole;
}

export class UpdateUserDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsString() @MinLength(6) @MaxLength(200) password?: string;
  /** A role of the space (`GET /roles`). */
  @IsOptional() @IsInt() @Min(1, NO_ROLE) @Max(MAX_ID, NO_ROLE) roleId?: number;
  /** As in `CreateUserDto`. */
  @IsOptional() @IsEnum(SystemRole, ROLE) role?: SystemRole;
}

/** A user of the space, for who manages them. */
export interface UserDto {
  id: number;
  username: string;
  name: string;
  /** Whether they may come into this space: neither the user nor their membership is deactivated. */
  active: boolean;
  /** False for a user without a password, until someone sets one. */
  canLogin: boolean;
  /** Only a superadmin may edit them (`refuseProtectedAccount`). */
  superadmin: boolean;
  /** The user of the MCP server: their role is always Agente, and another one is a 409. */
  assistant: boolean;
  /** Their role in the space. */
  spaceRole: { id: number; name: string; systemKey: SystemRole | null };
  /** The system role of `spaceRole`, as v1 named it; null for a role the team made. */
  role: SystemRole | null;
}

/** A user of the space, for everybody else: who registered a case. */
export type UserName = Pick<UserDto, 'id' | 'name'>;

const ROLE_FIELDS = { id: true, name: true, systemKey: true } satisfies Prisma.SpaceRoleSelect;

/** A membership with its user and its role: what the list and the edits read. */
const MEMBER = {
  active: true,
  role: { select: ROLE_FIELDS },
  user: { select: { id: true, username: true, name: true, active: true, passwordHash: true, isSuperadmin: true, isAssistant: true } },
} satisfies Prisma.MembershipSelect;

type Member = Prisma.MembershipGetPayload<{ select: typeof MEMBER }>;
type MemberRole = Member['role'];

const isActive = ({ active, user }: Member): boolean => active && user.active;

function toDto(member: Member): UserDto {
  const { user, role } = member;
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    active: isActive(member),
    canLogin: !!user.passwordHash,
    superadmin: user.isSuperadmin,
    assistant: user.isAssistant,
    spaceRole: { id: role.id, name: role.name, systemKey: role.systemKey },
    role: role.systemKey,
  };
}

/** Whether `member` is one of the administrators `workingSpaceAdmin` counts. */
const administers = (member: Member): boolean => member.role.systemKey === SystemRole.ADMIN && isActive(member) && !!member.user.passwordHash;

const auditTarget = (id: number): AuditTarget => ({ type: 'user', id });

const auditRole = ({ id, name }: MemberRole): AuditRole => ({ id, name });

/** What an edit of a user writes, as `UsersService.update` works it out. Undefined or null: nothing of it. */
interface UserEdit {
  name?: string;
  /** An administrator gives them another password. Only that: no event says which one. */
  passwordReset: boolean;
  /** Another role than the one they have. */
  newRole: MemberRole | null;
  active?: boolean;
}

/** What the audit says of an edit of `member`, as they were: one event for each kind of change, none for what was already so. */
function editEvents({ active, role, user }: Member, edit: UserEdit): AuditEvent[] {
  const target = auditTarget(user.id);
  const { username } = user;
  const events: AuditEvent[] = [];
  const renamed = changedFields({ name: user.name }, { name: edit.name ?? user.name });
  if (renamed || edit.passwordReset) {
    const names = renamed ?? { before: {}, after: {} };
    events.push({ action: 'users.updated', target, details: { username, ...names, passwordReset: edit.passwordReset ? true : undefined } });
  }
  if (edit.newRole) {
    events.push({ action: 'memberships.role_changed', target, details: { username, before: auditRole(role), after: auditRole(edit.newRole) } });
  }
  if (edit.active === false && active) events.push({ action: 'memberships.deactivated', target, details: { username } });
  if (edit.active === true && !(active && user.active)) {
    events.push({ action: 'memberships.reactivated', target, details: { username, accountActivated: user.active ? undefined : true } });
  }
  return events;
}

const usernameTaken = (): ConflictException => new ConflictException('Ya existe un usuario con ese nombre de usuario');

/**
 * The people who log in, as the members of the space of the request (docs/multi-tenant.md 2): the
 * account (username, name, password) is one for every space, the role and whether they may come in are
 * of their membership. Being a user says nothing about attending cases: the responsibles of the cases
 * are a catalog of their own (see `ASSIGNEES`).
 */
@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly events: EventsService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The users of the space, the active ones first. Whoever does not manage them gets only their names:
   * the list of cases says who registered each one.
   */
  async list(me: AuthUser): Promise<UserDto[] | UserName[]> {
    const members = await this.prisma.membership.findMany({ where: { removedAt: null }, select: MEMBER, orderBy: { user: { name: 'asc' } } });
    const users = [...members.filter(isActive), ...members.filter((member) => !isActive(member))].map(toDto);
    return me.permissions.includes('usuarios.gestionar') ? users : users.map(({ id, name }) => ({ id, name }));
  }

  async create(dto: CreateUserDto): Promise<UserDto> {
    const spaceId = currentSpaceId();
    const username = loginName(dto.username);
    // The users of the .env are of the start-up (`SeedService`), whether it has made them yet or not:
    // made from a space, its administrators would know the password of the next superadmin.
    if (Object.values(seededUsernames(process.env)).includes(username)) throw usernameTaken();
    if (await this.prisma.user.findUnique({ where: { username }, select: { id: true } })) throw usernameTaken();
    const account = { username, name: dto.name.trim(), passwordHash: await hashPassword(dto.password) };
    try {
      return await this.prisma.tenantTransaction(async (tx) => {
        const role = (await askedRole(tx, spaceId, dto)) ?? (await systemRole(tx, spaceId, SystemRole.AGENT));
        const id = await createAccount(tx, spaceId, account, role.id);
        await this.audit.record(tx, { action: 'users.created', target: auditTarget(id), details: { username, name: account.name, role: auditRole(role) } });
        return toDto(await membershipOf(tx, spaceId, id));
      });
    } catch (error) {
      // Somebody took it between the look above and this write, or has it in another space: the look above
      // does not see the users of the others.
      throw violatesUnique(error, 'User', 'username') ? usernameTaken() : error;
    }
  }

  /**
   * An edit of user `id` by `me`, who manages the users of the space. The role and "Desactivar" are
   * written on the membership: the user goes on in the other spaces they are in. "Activar" also takes
   * away the block of the whole user (`User.active`), where `refuseProtectedAccount` lets `me`.
   */
  async update(id: number, dto: UpdateUserDto, me: AuthUser): Promise<UserDto> {
    if (dto.active === false && id === me.id) {
      throw new BadRequestException('No puedes desactivar tu propio usuario');
    }
    // Written here, it would end this very session (see below). In Mi cuenta it asks for the current
    // one, as it does of everybody, and answers the new token the session goes on with.
    if (dto.password && id === me.id) {
      throw new BadRequestException('Tu propia contraseña se cambia en Configuración > Mi cuenta, con la contraseña actual.');
    }
    const spaceId = currentSpaceId();
    // `@IsOptional()` lets a null through, and these columns cannot be empty: null means "not sent".
    const name = dto.name?.trim();
    const active = dto.active ?? undefined;
    // Before the transaction, which would hold its connection meanwhile.
    const passwordHash = dto.password ? await hashPassword(dto.password) : undefined;

    const { ends, user } = await this.prisma.tenantTransaction(async (tx) => {
      const asksRole = dto.roleId != null || dto.role != null;
      if (asksRole || active !== undefined) await lockAdmins(tx, spaceId);
      // The account is one for every space: so is the lock of its edits. Always after the other one.
      await lockEdit(tx, 'user', id);
      await refuseFormerManager(tx, spaceId, me);
      const member = await membershipOf(tx, spaceId, id);
      const role = await askedRole(tx, spaceId, dto);
      const newRole = role && role.id !== member.role.id ? role : null;
      if (newRole && id === me.id) {
        throw new BadRequestException('No puedes cambiar tu propio rol. Otro administrador puede hacerlo.');
      }
      const unblocks = active === true && !member.user.active;
      const edit = { account: name !== undefined || passwordHash !== undefined || unblocks, membership: asksRole || active !== undefined };
      await refuseProtectedAccount(tx, spaceId, member.user, edit, me);
      if (role && member.user.isAssistant && role.systemKey !== SystemRole.AGENT) {
        throw new ConflictException('El usuario del asistente siempre tiene el rol Agente.');
      }

      // A new password, another role or the user deactivated: the sessions the user has open end.
      // Whoever had the old password, or an administrator demoted, does not go on with them. The role and
      // the state in this space of somebody who works in others too leave their sessions alone, which are
      // of all of them: each request reads the membership again, so it is not let in here with the old one.
      const ends = passwordHash !== undefined || active === false || newRole !== null;
      const endsSessions = passwordHash !== undefined || (ends && (await otherSpacesOf(tx, id, spaceId)) === 0);
      if (active !== undefined || newRole) {
        await tx.membership.update({ where: { userId_spaceId: { userId: id, spaceId } }, data: { active, roleId: newRole?.id } });
      }
      if (edit.account || endsSessions) {
        await tx.user.update({ where: { id }, data: { name, passwordHash, active: unblocks ? true : undefined, ...(endsSessions ? END_SESSIONS : {}) } });
      }

      const after = await membershipOf(tx, spaceId, id);
      // Thrown inside the transaction, which undoes the edit.
      if (administers(member) && !administers(after) && (await tx.membership.count({ where: workingSpaceAdmin(spaceId) })) === 0) {
        throw new BadRequestException('Debe quedar al menos un administrador activo. Haz administrador a otra persona antes.');
      }
      for (const event of editEvents(member, { name, passwordReset: passwordHash !== undefined, newRole, active })) await this.audit.record(tx, event);
      return { ends, user: toDto(after) };
    });
    // Once the edit is committed: the streams of events the user has open end too. Where their session goes on, the app opens another.
    if (ends) this.events.sessionsEnded(id);
    return user;
  }
}

/** The membership of user `id` in the space, with its user and its role; 404 for who is not in it, or was taken out. */
function membershipOf(tx: ScopedTx, spaceId: number, id: number): Promise<Member> {
  return tx.membership.findUniqueOrThrow({ where: { userId_spaceId: { userId: id, spaceId }, removedAt: null }, select: MEMBER });
}

/**
 * 403 for who stopped managing the users of the space since the guard let the request in: another
 * administrator may have taken them away while this edit waited for `lockAdmins`. A superadmin manages
 * them with no membership.
 */
async function refuseFormerManager(tx: ScopedTx, spaceId: number, me: AuthUser): Promise<void> {
  if (me.superadmin) return;
  const member = await tx.membership.findUnique({
    where: { userId_spaceId: { userId: me.id, spaceId }, active: true, removedAt: null, user: { active: true } },
    select: { role: { select: { systemKey: true, permissions: true } } },
  });
  if (!member || !rolePermissions(member.role).includes('usuarios.gestionar')) throw new ForbiddenException(ADMIN_ONLY_MESSAGE);
}

/** The role of the space the request names, by its id or by the name v1 gave it; null when it names none. */
async function askedRole(tx: ScopedTx, spaceId: number, { roleId, role }: Pick<UpdateUserDto, 'roleId' | 'role'>): Promise<MemberRole | null> {
  if (roleId == null) return role == null ? null : systemRole(tx, spaceId, role);
  const found = await tx.spaceRole.findUnique({ where: { id: roleId }, select: ROLE_FIELDS });
  if (!found) throw new BadRequestException(NO_ROLE.message);
  return found;
}

/** A system role of the space: every space has the two (`SpaceProvisioner`). */
function systemRole(tx: ScopedTx, spaceId: number, systemKey: SystemRole): Promise<MemberRole> {
  return tx.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey } }, select: ROLE_FIELDS });
}
