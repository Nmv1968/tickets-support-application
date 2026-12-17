import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma, SystemRole } from '@prisma/client';
import { IsBoolean, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import type { AuditEvent, AuditRole, AuditTarget } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/auth';
import { changedFields } from '../common/changed-fields';
import { MAX_ID } from '../common/id.pipe';
import { violatesUnique } from '../common/prisma-exception.filter';
import { TooManyAttemptsException } from '../common/retry-after';
import { END_SESSIONS } from '../common/session-token';
import type { TokenPayload } from '../common/session-token';
import { EventsService } from '../events/events.service';
import { currentSpaceId } from '../spaces/current-space';
import { holdEdits, lockEdit } from '../spaces/edit-lock';
import { TenantPrisma, readTransaction } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';
import { createAccount, editableAccounts, refuseAssistantRole, refuseProtectedAccount } from './accounts';
import { lockAdmins, workingSpaceAdmin } from './admins';
import { CreateConflicts } from './create-conflicts';
import { hashPassword, loginName, seededUsernames } from './credentials';
import { refuseBeyond, stillManages } from './managers';
import { MIN_PASSWORD_LENGTH, SHORT_PASSWORD, refuseWeakPassword } from './passwords';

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
  /** A role of the space (`GET /roles`). Left out, the new user is an agent. */
  @IsOptional() @IsInt() @Min(1, NO_ROLE) @Max(MAX_ID, NO_ROLE) roleId?: number;
}

export class UpdateUserDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsString() @MinLength(MIN_PASSWORD_LENGTH, SHORT_PASSWORD) @MaxLength(200) password?: string;
  /** A role of the space (`GET /roles`). */
  @IsOptional() @IsInt() @Min(1, NO_ROLE) @Max(MAX_ID, NO_ROLE) roleId?: number;
}

/** A user of the space, for who manages them. */
export interface UserDto {
  id: number;
  username: string;
  name: string;
  /** Whether they may come into this space: neither the user nor their membership is deactivated. */
  active: boolean;
  /** Whether the user is not deactivated in every space, whatever their membership of this one says. */
  accountActive: boolean;
  /** Whether who reads it may change what is one for every space: the name, the password and `accountActive` (`editableAccounts`). */
  accountEditable: boolean;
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

/** With its permissions, which no answer has: they say who may give it (`refuseBeyond`). */
const ROLE_FIELDS = { id: true, name: true, systemKey: true, permissions: true } satisfies Prisma.SpaceRoleSelect;

/** A membership with its user and its role: what the list and the edits read. */
const MEMBER = {
  active: true,
  role: { select: ROLE_FIELDS },
  user: { select: { id: true, username: true, name: true, active: true, passwordHash: true, isSuperadmin: true, isAssistant: true } },
} satisfies Prisma.MembershipSelect;

export type Member = Prisma.MembershipGetPayload<{ select: typeof MEMBER }>;
type MemberRole = Member['role'];

const isActive = ({ active, user }: Member): boolean => active && user.active;

/** `member` for who manages them. `accountEditable`, whether they may change the account. */
export function toDto(member: Member, accountEditable: boolean): UserDto {
  const { user, role } = member;
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    active: isActive(member),
    accountActive: user.active,
    accountEditable,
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

export const auditRole = ({ id, name }: Pick<MemberRole, 'id' | 'name'>): AuditRole => ({ id, name });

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
 * are a catalog of their own (see `ASSIGNEES`), whose entries may each be linked to one member.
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
    const sorted = [...members.filter(isActive), ...members.filter((member) => !isActive(member))];
    if (!me.permissions.includes('usuarios.gestionar')) return sorted.map(({ user: { id, name } }) => ({ id, name }));
    const users = sorted.map(({ user }) => user);
    const editable = await editableAccounts(this.prisma, currentSpaceId(), users, me);
    return sorted.map((member) => toDto(member, editable.has(member.user.id)));
  }

  /**
   * Everyone who registered a case of the space, by name: the filter "Registrado por" of the list. Not only its
   * members, as `list`: also who was taken out of it, and a superadmin who never was in it. Read by the ids of
   * the cases: in a space the database shows every superadmin, and the ones without a case are no author here.
   * Who the database does not show, a former superadmin who never was in the space, is left out.
   */
  creators(): Promise<UserName[]> {
    return this.prisma.tenantTransaction(async (tx) => {
      const authors = await tx.ticket.groupBy({ by: ['createdById'], where: { spaceId: currentSpaceId(), createdById: { not: null } } });
      const ids = authors.flatMap(({ createdById }) => (createdById === null ? [] : [createdById]));
      return tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
    }, readTransaction(2));
  }

  /**
   * Makes a user of the space, for `me` and their `session`: not once they stopped managing its users
   * (`stillManages`), nor with a role that lets do more than theirs (`refuseBeyond`).
   */
  async create(dto: CreateUserDto, me: AuthUser, session: TokenPayload): Promise<UserDto> {
    const spaceId = currentSpaceId();
    const username = loginName(dto.username);
    refuseWeakPassword(dto.password, username);
    this.refuseManyConflicts(me);
    // The users of the .env are of the start-up (`SeedService`), whether it has made them yet or not:
    // made from a space, its administrators would know the password of the next superadmin.
    if (Object.values(seededUsernames(process.env)).includes(username)) throw this.usernameTaken(username, me);
    if (await this.prisma.user.findUnique({ where: { username }, select: { id: true } })) throw this.usernameTaken(username, me);
    const account = { username, name: dto.name.trim(), passwordHash: await hashPassword(dto.password, me.id) };
    try {
      return await this.prisma.tenantTransaction(async (tx) => {
        await holdEdits(tx, 'user', me.id);
        const manager = await stillManages(tx, spaceId, session, { hold: [dto.roleId] });
        const role = dto.roleId == null ? await agentRole(tx, spaceId) : await roleOf(tx, dto.roleId);
        refuseBeyond(manager, role, 'give');
        const id = await createAccount(tx, spaceId, account, role.id);
        await this.audit.record(tx, { action: 'users.created', target: auditTarget(id), details: { username, name: account.name, role: auditRole(role) } });
        // Just made: in no other space, and no superadmin.
        return toDto(await membershipOf(tx, spaceId, id), true);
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
   * Neither the role they have nor the one they get lets do more than the one of `me` (`refuseBeyond`).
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
    const passwordHash = dto.password ? await hashPassword(dto.password, me.id) : undefined;

    const { member: before, newRole, user } = await this.prisma.tenantTransaction(async (tx) => {
      const asksRole = dto.roleId != null;
      if (asksRole || active !== undefined) await lockAdmins(tx, spaceId);
      // The account is one for every space: so is the lock of its edits. Always after the other one.
      await lockAccount(tx, id, me.id);
      const manager = await stillManages(tx, spaceId, session, { hold: [await roleIdOf(tx, spaceId, id), dto.roleId] });
      const member = await membershipOf(tx, spaceId, id);
      const role = dto.roleId == null ? null : await roleOf(tx, dto.roleId);
      const newRole = role && role.id !== member.role.id ? role : null;
      if (newRole && id === me.id) {
        throw new BadRequestException('No puedes cambiar tu propio rol. Otro administrador puede hacerlo.');
      }
      const unblocks = active === true && !member.user.active;
      const edit = { account: name !== undefined || passwordHash !== undefined || unblocks, membership: asksRole || active !== undefined };
      await refuseProtectedAccount(tx, spaceId, member.user, edit, manager);
      if (edit.account || edit.membership) refuseBeyond(manager, member.role, 'user');
      if (newRole) refuseBeyond(manager, newRole, 'give');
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
      if (administers(member) && !administers(after)) await refuseNoAdmin(tx, spaceId);
      for (const event of editEvents(member, { name, passwordReset: passwordHash !== undefined, newRole, active })) await this.audit.record(tx, event);
      const editable = await editableAccounts(tx, spaceId, [after.user], manager);
      return { member, newRole, user: toDto(after, editable.has(id)) };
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

  /**
   * Takes the user `id` out of the space, for `me` and their `session`, with the rules of an edit of their
   * membership. The row stays, marked: what they registered keeps their name, and they go on in the other spaces
   * they are in. Only the console puts them in again (`AdminSpacesService.putMember`).
   */
  async removeMembership(id: number, me: AuthUser, session: TokenPayload): Promise<void> {
    if (id === me.id) throw new BadRequestException('No puedes quitarte del espacio a ti mismo. Otro administrador puede hacerlo.');
    const spaceId = currentSpaceId();
    await this.prisma.tenantTransaction(async (tx) => {
      await lockAdmins(tx, spaceId);
      await lockAccount(tx, id, me.id);
      const manager = await stillManages(tx, spaceId, session, { hold: [await roleIdOf(tx, spaceId, id)] });
      const member = await membershipOf(tx, spaceId, id);
      await refuseProtectedAccount(tx, spaceId, member.user, { account: false, membership: true }, manager);
      refuseBeyond(manager, member.role, 'user');
      await tx.membership.update({ where: { userId_spaceId: { userId: id, spaceId } }, data: { removedAt: new Date() } });
      if (administers(member)) await refuseNoAdmin(tx, spaceId);
      await this.audit.record(tx, { action: 'memberships.removed', target: auditTarget(id), details: { username: member.user.username, role: auditRole(member.role) } });
    });
    this.events.membershipEnded({ userId: id, spaceId });
  }
}

/** Refuses an edit that has just left the space without an administrator who can log in: thrown inside the transaction, which undoes it. */
async function refuseNoAdmin(tx: ScopedTx, spaceId: number): Promise<void> {
  if ((await tx.membership.count({ where: workingSpaceAdmin(spaceId) })) > 0) return;
  throw new BadRequestException('Debe quedar al menos un administrador activo. Haz administrador a otra persona antes.');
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

/** Which role the user `id` has in the space, to hold it back before it is read (`lockRoles`); undefined for who is not in it. */
async function roleIdOf(tx: ScopedTx, spaceId: number, id: number): Promise<number | undefined> {
  return (await tx.membership.findUnique({ where: { userId_spaceId: { userId: id, spaceId } }, select: { roleId: true } }))?.roleId;
}

/** The role `id` of the space in progress; 400 for one it does not have, or was deleted. Under `lockRoles`, for who gives it to somebody. */
export async function roleOf(tx: ScopedTx, id: number): Promise<MemberRole> {
  const found = await tx.spaceRole.findUnique({ where: { id }, select: ROLE_FIELDS });
  if (!found) throw new BadRequestException(NO_ROLE.message);
  return found;
}

/** The role Agente of the space: every space has it (`SpaceProvisioner`), and nobody changes it, so it needs no lock. */
export function agentRole(tx: ScopedTx, spaceId: number): Promise<MemberRole> {
  return tx.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey: SystemRole.AGENT } }, select: ROLE_FIELDS });
}
