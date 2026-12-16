import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SpaceStatus } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { IsEnum, IsInt, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { MAX_ID } from '../common/id.pipe';
import { requiredName } from '../common/named-catalog';
import { violatesUnique } from '../common/prisma-exception.filter';
import { EventsService } from '../events/events.service';
import { OWN_ROLE_HINT, readDatabaseRole, skipsRowSecurity } from '../spaces/database-role';
import { lockEdit } from '../spaces/edit-lock';
import { withSpace } from '../spaces/space-context';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx, TenantTransactionOptions } from '../spaces/tenant-prisma';
import { switchToCounters } from '../spaces/ticket-numbers';
import { refuseAssistantRole } from '../users/accounts';
import { lockAdmins } from '../users/admins';
import { NO_ROLE, auditRole, auditTarget, membershipOf, roleOf, toDto } from '../users/users.service';
import type { UserDto } from '../users/users.service';

/** What a slug is made of. It goes in the addresses of the web, in `X-Space` and in the .env of the MCP server. */
const SLUG = /^(?=.{2,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class CreateSpaceDto {
  /** Never changes once the space is made (docs/multi-tenant.md, Q7). */
  @IsString()
  @Matches(SLUG, { message: 'El identificador del espacio debe tener de 2 a 40 caracteres: letras minúsculas sin tildes, números y guiones entre ellos, como «equipo-norte»' })
  slug!: string;

  @IsString() @MinLength(1) @MaxLength(80) name!: string;
}

export class SpaceStatusDto {
  @IsEnum(SpaceStatus, { message: 'El estado del espacio debe ser ACTIVE (activo) o SUSPENDED (suspendido)' })
  status!: SpaceStatus;
}

export class MemberDto {
  /** A role of that space: `GET /roles` with its slug in `X-Space`. */
  @IsInt() @Min(1, NO_ROLE) @Max(MAX_ID, NO_ROLE) roleId!: number;
}

const SPACE = { id: true, slug: true, name: true, status: true, createdAt: true, suspendedAt: true } satisfies Prisma.SpaceSelect;

/** A space, for the superadmins. */
export type AdminSpaceDto = Prisma.SpaceGetPayload<{ select: typeof SPACE }>;

/** The 409 of a second space where the policies of the database hold nobody: only the code would keep one team from the data of another. */
export const NO_ROW_SECURITY_MESSAGE =
  'No se puede crear otro espacio: la API se conecta a la base de datos con un usuario al que no se le aplica la seguridad por filas (superusuario o con BYPASSRLS), ' +
  `que es la que separa los datos de los espacios. ${OWN_ROLE_HINT}`;

/** Making a space may wait for the cases being stored (`SWITCH_WAIT_MS`), besides its own writes. */
const CREATION: TenantTransactionOptions = { timeout: 10_000 };

/**
 * The spaces of the installation and who is in each, as a superadmin manages them. Every change runs in
 * the space it is about, as the console (`withSpace` with `{ console: true }`): its rows of the audit say
 * so (`asSuperadmin`), and the policies of the database let it see a user of no space yet.
 */
@Injectable()
export class AdminSpacesService {
  private readonly logger = new Logger(AdminSpacesService.name);

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly provisioner: SpaceProvisioner,
    private readonly events: EventsService,
    private readonly audit: AuditService,
  ) {}

  list(): Promise<AdminSpaceDto[]> {
    return this.prisma.space.findMany({ where: { deletedAt: null }, select: SPACE, orderBy: { id: 'asc' } });
  }

  /**
   * Makes a space with what every one starts with (`SpaceProvisioner`), without modules (Q10) nor
   * members. The spaces that numbered their cases by id go on by their counter from then on
   * (`switchToCounters`). All of it in one transaction: a creation that fails leaves the installation
   * with one space as it was, numbering included.
   */
  async create(dto: CreateSpaceDto): Promise<AdminSpaceDto> {
    const name = requiredName(dto.name);
    // The id first: the transaction runs in the space it makes.
    const [{ id }] = await this.prisma.$queryRaw<{ id: number }[]>`SELECT nextval(pg_get_serial_sequence('"Space"', 'id'))::int AS id`;
    try {
      const { space, switched } = await this.inSpace(
        id,
        async (tx) => {
          if (skipsRowSecurity(await readDatabaseRole(tx))) throw new ConflictException(NO_ROW_SECURITY_MESSAGE);
          const space = await tx.space.create({ data: { id, slug: dto.slug, name, lastTicketNumber: 0 }, select: SPACE });
          await this.provisioner.fill(id);
          await this.audit.record(tx, { action: 'space.created', target: { type: 'space', id }, details: { slug: space.slug, name } });
          // Last: from here to the commit, the spaces that change register no case.
          return { space, switched: await switchToCounters(tx) };
        },
        CREATION,
      );
      if (switched.length > 0) {
        this.logger.log(`Con el espacio «${space.slug}» hay más de uno: el número de cada caso ya no es su id en los espacios que numeraban así (${switched.join(', ')}).`);
      }
      return space;
    } catch (error) {
      throw violatesUnique(error, 'Space', 'slug') ? new ConflictException('Ya existe un espacio con ese identificador.') : error;
    }
  }

  /** Suspends a space, which closes it for its members at once, or opens it again. */
  async setStatus(id: number, status: SpaceStatus): Promise<AdminSpaceDto> {
    const suspended = status === SpaceStatus.SUSPENDED;
    const { space, changed } = await this.inSpace(id, async (tx) => {
      await lockEdit(tx, 'space', id);
      const before = await spaceOf(tx, id);
      if (before.status === status) return { space: before, changed: false };
      const space = await tx.space.update({ where: { id }, data: { status, suspendedAt: suspended ? new Date() : null }, select: SPACE });
      await this.audit.record(tx, {
        action: suspended ? 'space.suspended' : 'space.reactivated',
        target: { type: 'space', id },
        details: { slug: space.slug, name: space.name },
      });
      return { space, changed: true };
    });
    if (changed && suspended) this.events.spaceClosed(id);
    return space;
  }

  /**
   * Puts the user in the space with the role `roleId`, again if they were taken out of it, or gives them
   * that role if they are in it. Somebody an administrator of the space deactivated stays so: that is
   * theirs to undo. Unlike in Usuarios, the space may be left without an administrator, as it is when it
   * is made: a superadmin needs none to work in it.
   */
  async putMember(spaceId: number, userId: number, roleId: number): Promise<UserDto> {
    const { member, changed } = await this.inSpace(spaceId, async (tx) => {
      await lockMember(tx, spaceId, userId);
      const user = await tx.user.findUnique({ where: { id: userId }, select: { username: true, isAssistant: true } });
      if (!user) throw new NotFoundException('El usuario no existe');
      const role = await roleOf(tx, roleId);
      refuseAssistantRole(user, role);
      const key = { userId_spaceId: { userId, spaceId } };
      const before = await tx.membership.findUnique({ where: key, select: { removedAt: true, role: { select: { id: true, name: true, systemKey: true } } } });
      const target = auditTarget(userId);
      const { username } = user;
      if (!before || before.removedAt) {
        if (before) await tx.membership.update({ where: key, data: { roleId, active: true, removedAt: null } });
        else await tx.membership.create({ data: { userId, spaceId, roleId } });
        await this.audit.record(tx, { action: 'memberships.added', target, details: { username, role: auditRole(role) } });
      } else if (before.role.id !== roleId) {
        await tx.membership.update({ where: key, data: { roleId } });
        await this.audit.record(tx, { action: 'memberships.role_changed', target, details: { username, before: auditRole(before.role), after: auditRole(role) } });
      } else {
        return { member: toDto(await membershipOf(tx, spaceId, userId)), changed: false };
      }
      return { member: toDto(await membershipOf(tx, spaceId, userId)), changed: true };
    });
    if (changed) this.events.membershipChanged({ userId, spaceId });
    return member;
  }

  /** Takes the user out of the space: their sessions go on, in the spaces they have left. What they registered there keeps their name. */
  async removeMember(spaceId: number, userId: number): Promise<void> {
    await this.inSpace(spaceId, async (tx) => {
      await lockMember(tx, spaceId, userId);
      const { user, role } = await membershipOf(tx, spaceId, userId);
      await tx.membership.update({ where: { userId_spaceId: { userId, spaceId } }, data: { removedAt: new Date() } });
      await this.audit.record(tx, { action: 'memberships.removed', target: auditTarget(userId), details: { username: user.username, role: auditRole(role) } });
    });
    this.events.membershipEnded({ userId, spaceId });
  }

  /** One transaction in the space `id`, as the console. */
  private inSpace<T>(id: number, work: (tx: ScopedTx) => Promise<T>, options?: TenantTransactionOptions): Promise<T> {
    return withSpace(id, () => this.prisma.tenantTransaction(work, options), { console: true });
  }
}

/** The space `id`; 404 for one that is not there or was deleted. */
async function spaceOf(tx: ScopedTx, id: number): Promise<AdminSpaceDto> {
  const space = await tx.space.findUnique({ where: { id, deletedAt: null }, select: SPACE });
  if (!space) throw new NotFoundException('El espacio no existe');
  return space;
}

/** The locks of an edit of a membership, in the order `UsersService.update` takes them, and the space it is in. */
async function lockMember(tx: ScopedTx, spaceId: number, userId: number): Promise<void> {
  await lockAdmins(tx, spaceId);
  await lockEdit(tx, 'user', userId);
  await spaceOf(tx, spaceId);
}
