import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { changedFields } from '../common/changed-fields';
import { searchKey } from '../common/labels';
import { requiredName } from '../common/named-catalog';
import { violatesUnique } from '../common/prisma-exception.filter';
import { END_SESSIONS } from '../common/session-token';
import type { TokenPayload } from '../common/session-token';
import { EventsService } from '../events/events.service';
import { OPEN_SPACE } from '../spaces/access';
import { lockEdit } from '../spaces/edit-lock';
import { allSpaces, asConsole, withSpace } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';
import { createUser } from '../users/accounts';
import { lockSuperadmins, refuseLastSuperadmin } from '../users/admins';
import { hashPassword, loginName, seededUsernames } from '../users/credentials';
import { lockRoles } from '../users/managers';
import { refuseWeakPassword } from '../users/passwords';
import { auditRole, auditTarget, roleOf } from '../users/users.service';
import { spaceOf } from './admin-spaces.service';
import type { AdminUserDto, AdminUsersPage, CreateAdminUserDto, UpdateAdminUserDto } from './admin.dto';
import { PasswordLimit } from './password-limit';

/** A membership that counts: of an open space, neither being deleted nor being imported, which the user was not taken out of. */
const LIVING_MEMBERSHIP = { removedAt: null, space: OPEN_SPACE } satisfies Prisma.MembershipWhereInput;

const USER = {
  id: true,
  username: true,
  name: true,
  active: true,
  passwordHash: true,
  isSuperadmin: true,
  isAssistant: true,
  mustChangePassword: true,
  createdAt: true,
  memberships: {
    where: LIVING_MEMBERSHIP,
    select: {
      active: true,
      role: { select: { id: true, name: true, systemKey: true } },
      space: { select: { id: true, slug: true, name: true, status: true } },
    },
  },
} satisfies Prisma.UserSelect;
type UserRow = Prisma.UserGetPayload<{ select: typeof USER }>;

const DEFAULT_USERS_PAGE = 50;
const MAX_USERS_PAGE = 200;

/** Which users a list shows, as `parseUsersQuery` reads it. */
export interface UsersQuery {
  q: string;
  page: number;
  pageSize: number;
}

/** The query string of `GET /admin/users`. As in the list of cases, what is not valid counts as not sent. */
export function parseUsersQuery(query: Record<string, unknown>): UsersQuery {
  const text = (name: string): string => {
    const value: unknown = query[name];
    const first: unknown = Array.isArray(value) ? value[0] : value;
    return typeof first === 'string' ? first.trim() : '';
  };
  const count = (name: string): number => (/^\d{1,6}$/.test(text(name)) ? Number(text(name)) : 0);
  return { q: text('q'), page: count('page') || 1, pageSize: Math.min(count('pageSize') || DEFAULT_USERS_PAGE, MAX_USERS_PAGE) };
}

/** The 409 of a username somebody has. */
export const USERNAME_TAKEN_MESSAGE = 'Ya existe un usuario con ese nombre de usuario';

/** Refuses the usernames of the two users the start of the API prepares: whoever made them here would know the password of an account it takes as its own. */
export function refuseSeededUsername(username: string): void {
  if (!Object.values(seededUsernames(process.env)).includes(username)) return;
  throw new ConflictException(`El nombre de usuario «${username}» es de una cuenta que prepara el arranque (ADMIN_USERNAME o MCP_USERNAME del .env). Elige otro.`);
}

/**
 * The accounts of the installation, as a superadmin manages them (docs/multi-tenant.md, phase 3): one
 * username, one name and one password for every space. Their roles are of each space
 * (`AdminSpacesService.putMember`). The readings go over every space (`allSpaces`); the changes are of the
 * account, which is of none, and run as the console (`asConsole`).
 */
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly events: EventsService,
    private readonly audit: AuditService,
    private readonly passwords: PasswordLimit,
  ) {}

  /** A page of the users whose username or name has the text `q`, without minding accents nor capitals, by name. */
  async list({ q, page, pageSize }: UsersQuery): Promise<AdminUsersPage> {
    return allSpaces(async () => {
      // Every user, with the little it takes to choose and to order them: an installation has hundreds of them at most.
      const all = await this.prisma.user.findMany({ select: { id: true, username: true, name: true } });
      const key = searchKey(q);
      const found = all.filter((user) => [user.username, user.name].some((text) => searchKey(text).includes(key)));
      found.sort((a, b) => a.name.localeCompare(b.name, 'es') || a.id - b.id);
      const ids = found.slice((page - 1) * pageSize, page * pageSize).map(({ id }) => id);
      const rows = ids.length > 0 ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: USER }) : [];
      const items = rows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)).map(userDto);
      return { items, total: found.length, page, pageSize };
    });
  }

  /** Makes a user, in a space or in none, who has to change the password `dto` gives them the first time they log in. */
  async create(dto: CreateAdminUserDto, session: TokenPayload): Promise<AdminUserDto> {
    const username = loginName(dto.username);
    const name = requiredName(dto.name);
    refuseWeakPassword(dto.password, username);
    refuseSeededUsername(username);
    this.passwords.take(session.sub);
    // Before the transaction, which would hold its connection meanwhile.
    const passwordHash = await hashPassword(dto.password, session.sub);
    const isSuperadmin = dto.superadmin === true;
    const { membership } = dto;

    const work = async (tx: ScopedTx): Promise<number> => {
      await lockSuperadmins(tx, session);
      const role = membership ? await roleIn(tx, membership.spaceId, membership.roleId) : null;
      const id = await createUser(tx, { username, name, passwordHash, isSuperadmin, mustChangePassword: true });
      const target = auditTarget(id);
      await this.audit.record(tx, { action: 'user.created', target, details: { username, name } });
      if (isSuperadmin) await this.audit.record(tx, { action: 'superadmin.granted', target, details: { username } });
      if (membership && role) {
        await tx.membership.create({ data: { userId: id, ...membership } });
        await this.audit.record(tx, { action: 'memberships.added', target, details: { username, role: auditRole(role) } });
      }
      return id;
    };
    const run = (): Promise<number> => this.prisma.tenantTransaction(work);
    try {
      return await this.read(await (membership ? withSpace(membership.spaceId, run, { console: true }) : asConsole(run)));
    } catch (error) {
      throw violatesUnique(error, 'User', 'username') ? new ConflictException(USERNAME_TAKEN_MESSAGE) : error;
    }
  }

  /**
   * Changes the name of an account, deactivates it in every space or activates it again, and makes it a
   * superadmin or stops it being one: what comes in `dto`. Deactivating and revoking end its sessions. The
   * last superadmin who can log in stays one, whoever asks.
   */
  async update(id: number, dto: UpdateAdminUserDto, session: TokenPayload): Promise<AdminUserDto> {
    const name = dto.name == null ? undefined : requiredName(dto.name);
    const change = await asConsole(() =>
      this.prisma.tenantTransaction(async (tx) => {
        await lockSuperadmins(tx, session);
        const user = await accountOf(tx, id);
        const renamed = changedFields({ name: user.name }, { name: name ?? user.name });
        const active = dto.active != null && dto.active !== user.active ? dto.active : null;
        const superadmin = dto.superadmin != null && dto.superadmin !== user.isSuperadmin ? dto.superadmin : null;

        if (superadmin && user.isAssistant) throw new ConflictException('El usuario del asistente no puede ser superadministrador.');
        const ends = active === false || superadmin === false;
        if (ends && user.isSuperadmin) await refuseLastSuperadmin(tx, id);
        if (active === false && id === session.sub) throw new BadRequestException('No puedes desactivar tu propio usuario');
        if (!renamed && active === null && superadmin === null) return null;

        await tx.user.update({ where: { id }, data: { name, active: active ?? undefined, isSuperadmin: superadmin ?? undefined, ...(ends ? END_SESSIONS : {}) } });
        const target = auditTarget(id);
        const { username } = user;
        if (renamed) await this.audit.record(tx, { action: 'user.updated', target, details: { username, ...renamed } });
        if (active !== null) await this.audit.record(tx, { action: active ? 'user.reactivated' : 'user.deactivated', target, details: { username } });
        if (superadmin !== null) await this.audit.record(tx, { action: superadmin ? 'superadmin.granted' : 'superadmin.revoked', target, details: { username } });
        return { ends, granted: superadmin === true };
      }),
    );
    if (change?.ends) this.events.sessionsEnded(id);
    // Their sessions go on, and may do more in each space: the streams they have open say so.
    else if (change?.granted) for (const spaceId of await this.spacesOf(id)) this.events.membershipChanged({ userId: id, spaceId });
    return this.read(id);
  }

  /**
   * Gives a user another password, which ends their sessions and which they have to change as they log in.
   * The administrators of each space they are in see in their audit that it was done (docs/multi-tenant.md 5).
   */
  async setPassword(id: number, password: string, session: TokenPayload): Promise<AdminUserDto> {
    // Written here, it would end this very session, and the next one would ask for another password.
    if (id === session.sub) throw new BadRequestException('Tu propia contraseña se cambia en Configuración > Mi cuenta, con la contraseña actual.');
    refuseWeakPassword(password);
    this.passwords.take(session.sub);
    const passwordHash = await hashPassword(password, session.sub);
    // Before the transaction, which sees the memberships of no space.
    const copies = await this.spacesOf(id);
    await asConsole(() =>
      this.prisma.tenantTransaction(async (tx) => {
        await lockSuperadmins(tx, session);
        const { username, isAssistant } = await accountOf(tx, id);
        // No person is there to change it, and only the API makes the password of an assistant.
        if (isAssistant) throw new ConflictException('La contraseña del usuario del asistente se cambia en Asistentes o, si es el de MCP_USERNAME, en el .env.');
        refuseWeakPassword(password, username);
        await tx.user.update({ where: { id }, data: { passwordHash, mustChangePassword: true, ...END_SESSIONS } });
        await this.audit.record(tx, { action: 'user.password_reset', target: auditTarget(id), details: { username } }, copies);
      }),
    );
    this.events.sessionsEnded(id);
    return this.read(id);
  }

  /** The user `id` as the list shows them. */
  private async read(id: number): Promise<AdminUserDto> {
    const user = await allSpaces(() => this.prisma.user.findUnique({ where: { id }, select: USER }));
    if (!user) throw new NotFoundException(NO_USER_MESSAGE);
    return userDto(user);
  }

  /** The spaces the user is in, without the ones being deleted. */
  private async spacesOf(userId: number): Promise<number[]> {
    const memberships = await allSpaces(() => this.prisma.membership.findMany({ where: { userId, ...LIVING_MEMBERSHIP }, select: { spaceId: true }, orderBy: { spaceId: 'asc' } }));
    return memberships.map(({ spaceId }) => spaceId);
  }
}

const NO_USER_MESSAGE = 'El usuario no existe';

/** The account `id` under the lock of its edits, which `UsersService` takes too. 404 for one that is not there. */
async function accountOf(tx: ScopedTx, id: number) {
  await lockEdit(tx, 'user', id);
  const user = await tx.user.findUnique({ where: { id }, select: { username: true, name: true, active: true, isSuperadmin: true, isAssistant: true } });
  if (!user) throw new NotFoundException(NO_USER_MESSAGE);
  return user;
}

/** The role `roleId` of the space `spaceId`, the one of `tx`, which nobody deletes until it ends: 404 for a space that is not there, 400 for a role it does not have. */
async function roleIn(tx: ScopedTx, spaceId: number, roleId: number) {
  await spaceOf(tx, spaceId);
  await lockRoles(tx, spaceId, { hold: [roleId] });
  return roleOf(tx, roleId);
}

/** Never with the hash of the password: only whether there is one. */
function userDto({ passwordHash, isSuperadmin, isAssistant, memberships, ...user }: UserRow): AdminUserDto {
  return {
    ...user,
    canLogin: passwordHash !== null,
    superadmin: isSuperadmin,
    assistant: isAssistant,
    memberships: memberships.sort((a, b) => a.space.name.localeCompare(b.space.name, 'es') || a.space.id - b.space.id),
  };
}
