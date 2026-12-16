import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, SystemRole } from '@prisma/client';
import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import type { AuditEvent, AuditRole, AuditTarget } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { ADMIN_ONLY_MESSAGE, sessionOver } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { changedFields } from '../common/changed-fields';
import { MAX_ID } from '../common/id.pipe';
import { rolePermissions } from '../common/permissions';
import { violatesUnique } from '../common/prisma-exception.filter';
import { TooManyAttemptsException } from '../common/retry-after';
import { END_SESSIONS, sessionStands } from '../common/session-token';
import type { TokenPayload } from '../common/session-token';
import { EventsService } from '../events/events.service';
import { currentSpaceId } from '../spaces/current-space';
import { holdEdits, lockEdit } from '../spaces/edit-lock';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';
import { createAccount, refuseAssistantRole, refuseProtectedAccount } from './accounts';
import { lockAdmins, workingSpaceAdmin } from './admins';
import { CreateConflicts } from './create-conflicts';
import { hashPassword, loginName, seededUsernames } from './credentials';
import { MIN_PASSWORD_LENGTH, SHORT_PASSWORD, refuseWeakPassword } from './passwords';

const ROLE = { message: 'El rol debe ser ADMIN (administrador) o AGENT (agente)' };
/** The 400 of a role the space does not have, or that no role can be. */
export const NO_ROLE = { message: 'El rol no existe' };

/** What a username is made of, whoever makes the user: an administrator here, or a superadmin in the console. */
export const USERNAME = /^[a-z0-9._-]{3,40}$/i;
export const USERNAME_RULE = { message: 'Usuario: 3 a 40 caracteres, solo letras, números, punto, guion' };

export class CreateUserDto {
  @IsString()
  @Matches(USERNAME, USERNAME_RULE)
  username!: string;

  @IsString() @MinLength(1) @MaxLength(80) name!: string;
  @IsString() @MinLength(MIN_PASSWORD_LENGTH, SHORT_PASSWORD) @MaxLength(200) password!: string;
  /** A role of the space (`GET /roles`). Left out, and `role` too, the new user is an agent. */
  @IsOptional() @IsInt() @Min(1, NO_ROLE) @Max(MAX_ID, NO_ROLE) roleId?: number;
  /** One of the two system roles, as v1 named them, for the clients that still send it. `roleId` wins over it. */
  @IsOptional() @IsEnum(SystemRole, ROLE) role?: SystemRole;
}

export class UpdateUserDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsString() @MinLength(MIN_PASSWORD_LENGTH, SHORT_PASSWORD) @MaxLength(200) password?: string;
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

export type Member = Prisma.MembershipGetPayload<{ select: typeof MEMBER }>;
type MemberRole = Member['role'];

const isActive = ({ active, user }: Member): boolean => active && user.active;

export function toDto(member: Member): UserDto {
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

export const auditTarget = (id: number): AuditTarget => ({ type: 'user', id });

export const auditRole = ({ id, name }: MemberRole): AuditRole => ({ id, name });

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

/** The 429 of `CreateConflicts`. */
export const TOO_MANY_CONFLICTS_MESSAGE = 'Intentaste crear demasiados usuarios con nombres que ya existen. Espera 15 minutos y vuelve a intentarlo.';

/**
 * The people who log in, as the members of the space of the request (docs/multi-tenant.md 2): the
 * account (username, name, password) is one for every space, the role and whether they may come in are
 * of their membership. Being a user says nothing about attending cases: the responsibles of the cases
 * are a catalog of their own (see `ASSIGNEES`).
 */
@Injectable()
export class UsersService {
  private readonly conflicts = new CreateConflicts();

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

  /** Makes a user of the space, for `me` and their `session`: not once they stopped managing its users (`stillManages`). */
  async create(dto: CreateUserDto, me: AuthUser, session: TokenPayload): Promise<UserDto> {
    const spaceId = currentSpaceId();
    const username = loginName(dto.username);
    refuseWeakPassword(dto.password, username);
    this.refuseManyConflicts(me);
    // The users of the .env are of the start-up (`SeedService`), whether it has made them yet or not:
    // made from a space, its administrators would know the password of the next superadmin.
    if (Object.values(seededUsernames(process.env)).includes(username)) throw this.usernameTaken(username, me);
    if (await this.prisma.user.findUnique({ where: { username }, select: { id: true } })) throw this.usernameTaken(username, me);
    const account = { username, name: dto.name.trim(), passwordHash: await hashPassword(dto.password) };
    try {
      return await this.prisma.tenantTransaction(async (tx) => {
        await holdEdits(tx, 'user', me.id);
        await stillManages(tx, spaceId, session);
        const role = (await askedRole(tx, spaceId, dto)) ?? (await systemRole(tx, spaceId, SystemRole.AGENT));
        const id = await createAccount(tx, spaceId, account, role.id);
        await this.audit.record(tx, { action: 'users.created', target: auditTarget(id), details: { username, name: account.name, role: auditRole(role) } });
        return toDto(await membershipOf(tx, spaceId, id));
      });
    } catch (error) {
      // Somebody took it between the look above and this write, or has it in another space: the look above
      // does not see the users of the others.
      throw violatesUnique(error, 'User', 'username') ? this.usernameTaken(username, me) : error;
    }
  }

  /** The 409 of a username somebody has, in this space or in another one: counted for `me` (`CreateConflicts`) and told to the audit. */
  private usernameTaken(username: string, me: AuthUser): ConflictException {
    // Asked again: of many requests at once, only as many as the limit are told that the name is taken.
    this.refuseManyConflicts(me);
    this.conflicts.add(me.id);
    this.audit.recordDetached({ action: 'users.create_conflict', details: { username } });
    return new ConflictException('Ya existe un usuario con ese nombre de usuario');
  }

  private refuseManyConflicts(me: AuthUser): void {
    const blocked = this.conflicts.blockedFor(me.id);
    if (blocked > 0) throw new TooManyAttemptsException(TOO_MANY_CONFLICTS_MESSAGE, blocked);
  }

  /**
   * An edit of user `id` by `me`, who manages the users of the space, with their `session`. The role and
   * "Desactivar" are written on the membership: the user goes on in the other spaces they are in. "Activar"
   * also takes away the block of the whole user (`User.active`), where `refuseProtectedAccount` lets `me`.
   */
  async update(id: number, dto: UpdateUserDto, me: AuthUser, session: TokenPayload): Promise<UserDto> {
    if (dto.active === false && id === me.id) {
      throw new BadRequestException('No puedes desactivar tu propio usuario');
    }
    // Written here, it would end this very session (see below). In Mi cuenta it asks for the current
    // one, as it does of everybody, and answers the new token the session goes on with.
    if (dto.password && id === me.id) {
      throw new BadRequestException('Tu propia contraseña se cambia en Configuración > Mi cuenta, con la contraseña actual.');
    }
    if (dto.password) refuseWeakPassword(dto.password);
    const spaceId = currentSpaceId();
    // `@IsOptional()` lets a null through, and these columns cannot be empty: null means "not sent".
    const name = dto.name?.trim();
    const active = dto.active ?? undefined;
    // Before the transaction, which would hold its connection meanwhile.
    const passwordHash = dto.password ? await hashPassword(dto.password) : undefined;

    const { member: before, newRole, user } = await this.prisma.tenantTransaction(async (tx) => {
      const asksRole = dto.roleId != null || dto.role != null;
      if (asksRole || active !== undefined) await lockAdmins(tx, spaceId);
      // The account is one for every space: so is the lock of its edits. Always after the other one.
      await lockAccount(tx, id, me.id);
      const manager = await stillManages(tx, spaceId, session);
      const member = await membershipOf(tx, spaceId, id);
      const role = await askedRole(tx, spaceId, dto);
      const newRole = role && role.id !== member.role.id ? role : null;
      if (newRole && id === me.id) {
        throw new BadRequestException('No puedes cambiar tu propio rol. Otro administrador puede hacerlo.');
      }
      const unblocks = active === true && !member.user.active;
      const edit = { account: name !== undefined || passwordHash !== undefined || unblocks, membership: asksRole || active !== undefined };
      await refuseProtectedAccount(tx, spaceId, member.user, edit, manager);
      if (dto.password) refuseWeakPassword(dto.password, member.user.username);
      if (role) refuseAssistantRole(member.user, role);

      if (active !== undefined || newRole) {
        await tx.membership.update({ where: { userId_spaceId: { userId: id, spaceId } }, data: { active, roleId: newRole?.id } });
      }
      if (edit.account) {
        // A new password ends the sessions the user has open: whoever had the old one does not go on with
        // them. Nobody has to change one given here, also when it takes the place of one of the console. The role
        // and the state in this space leave the sessions alone (docs/multi-tenant.md, phase 2): each request
        // reads the membership again, and the streams of events hear of it below.
        const newPassword = passwordHash === undefined ? {} : { passwordHash, mustChangePassword: false, ...END_SESSIONS };
        await tx.user.update({ where: { id }, data: { name, active: unblocks ? true : undefined, ...newPassword } });
      }

      const after = await membershipOf(tx, spaceId, id);
      // Thrown inside the transaction, which undoes the edit.
      if (administers(member) && !administers(after) && (await tx.membership.count({ where: workingSpaceAdmin(spaceId) })) === 0) {
        throw new BadRequestException('Debe quedar al menos un administrador activo. Haz administrador a otra persona antes.');
      }
      for (const event of editEvents(member, { name, passwordReset: passwordHash !== undefined, newRole, active })) await this.audit.record(tx, event);
      return { member, newRole, user: toDto(after) };
    });
    // Once the edit is committed: the streams of events the user has open hear what changed for them.
    if (passwordHash !== undefined) this.events.sessionsEnded(id);
    if (active === false) {
      if (before.active) this.events.membershipEnded({ userId: id, spaceId });
    } else if (newRole || (active === true && !isActive(before))) {
      this.events.membershipChanged({ userId: id, spaceId });
    }
    return user;
  }
}

/** The membership of user `id` in the space, with its user and its role; 404 for who is not in it, or was taken out. */
export function membershipOf(tx: ScopedTx, spaceId: number, id: number): Promise<Member> {
  return tx.membership.findUniqueOrThrow({ where: { userId_spaceId: { userId: id, spaceId }, removedAt: null }, select: MEMBER });
}

/**
 * Takes the lock of the edits of the user `id`, and holds back the ones of who edits them (`stillManages`). The
 * lowest id first: two who edit each other at once never wait for each other.
 */
async function lockAccount(tx: ScopedTx, id: number, by: number): Promise<void> {
  if (by < id) await holdEdits(tx, 'user', by);
  await lockEdit(tx, 'user', id);
  if (by > id) await holdEdits(tx, 'user', by);
}

/**
 * What the guard let `session` do, checked again in the transaction that does it: while a password was hashed or
 * a lock waited for, somebody may have revoked who asks, deactivated them, given them another password, or
 * taken them out of the space or of its administrators. Each of those is an edit of their account (`lockEdit`),
 * so once they are held back (`holdEdits`) the answer is good until the commit. 401 when the session is over, 403
 * for who no longer manages the users of the space. Answers whether they are a superadmin, who manages them
 * with no membership.
 */
async function stillManages(tx: ScopedTx, spaceId: number, session: TokenPayload): Promise<Pick<AuthUser, 'superadmin'>> {
  const user = await tx.user.findUnique({ where: { id: session.sub }, select: { active: true, isSuperadmin: true, tokenVersion: true } });
  if (!sessionStands(user, session)) throw sessionOver();
  if (user.isSuperadmin) return { superadmin: true };
  const member = await tx.membership.findUnique({
    where: { userId_spaceId: { userId: session.sub, spaceId }, active: true, removedAt: null },
    select: { role: { select: { systemKey: true, permissions: true } } },
  });
  if (!member || !rolePermissions(member.role).includes('usuarios.gestionar')) throw new ForbiddenException(ADMIN_ONLY_MESSAGE);
  return { superadmin: false };
}

/** The role of the space the request names, by its id or by the name v1 gave it; null when it names none. */
async function askedRole(tx: ScopedTx, spaceId: number, { roleId, role }: Pick<UpdateUserDto, 'roleId' | 'role'>): Promise<MemberRole | null> {
  if (roleId == null) return role == null ? null : systemRole(tx, spaceId, role);
  return roleOf(tx, roleId);
}

/** The role `id` of the space in progress; 400 for one it does not have. */
export async function roleOf(tx: ScopedTx, id: number): Promise<MemberRole> {
  const found = await tx.spaceRole.findUnique({ where: { id }, select: ROLE_FIELDS });
  if (!found) throw new BadRequestException(NO_ROLE.message);
  return found;
}

/** A system role of the space: every space has the two (`SpaceProvisioner`). */
function systemRole(tx: ScopedTx, spaceId: number, systemKey: SystemRole): Promise<MemberRole> {
  return tx.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey } }, select: ROLE_FIELDS });
}
