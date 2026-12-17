import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SpaceStatus } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { changedFields } from '../common/changed-fields';
import { searchKey } from '../common/labels';
import { requiredName } from '../common/named-catalog';
import { violatesUnique } from '../common/prisma-exception.filter';
import type { TokenPayload } from '../common/session-token';
import { EventsService } from '../events/events.service';
import { OWN_ROLE_HINT, readDatabaseRole, skipsRowSecurity } from '../spaces/database-role';
import { DEFAULT_SPACE_SETTING, readDefaultSpaceId } from '../spaces/default-space';
import { lockEdit } from '../spaces/edit-lock';
import { allSpaces, withSpace } from '../spaces/space-context';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx, TenantTransactionOptions } from '../spaces/tenant-prisma';
import { switchToCounters } from '../spaces/ticket-numbers';
import { otherSpacesOf, refuseAssistantRole } from '../users/accounts';
import { lockAdmins, lockSuperadmins } from '../users/admins';
import { lockRoles } from '../users/managers';
import { auditRole, auditTarget, membershipOf, roleOf, toDto } from '../users/users.service';
import type { UserDto } from '../users/users.service';
import type { AdminRoleDto, AdminSpaceDto, CreateSpaceDto, UpdateSpaceDto } from './admin.dto';
import { SpacePurge } from './space-purge.service';

const SPACE = { id: true, slug: true, name: true, status: true, createdAt: true, suspendedAt: true, deletedAt: true } satisfies Prisma.SpaceSelect;
type SpaceRow = Prisma.SpaceGetPayload<{ select: typeof SPACE }>;

/** The 409 of a second space where the policies of the database hold nobody: only the code would keep one team from the data of another. */
export const NO_ROW_SECURITY_MESSAGE =
  'No se puede crear otro espacio: la API se conecta a la base de datos con un usuario al que no se le aplica la seguridad por filas (superusuario o con BYPASSRLS), ' +
  `que es la que separa los datos de los espacios. ${OWN_ROLE_HINT}`;

/** What every 409 about the default space says to do. */
const ANOTHER_DEFAULT_FIRST = 'Elige antes otro espacio como predeterminado.';

/** Making a space may wait for the cases being stored (`SWITCH_WAIT_MS`), besides its own writes. */
const CREATION: TenantTransactionOptions = { timeout: 10_000 };

/**
 * The spaces of the installation, which one is the default and who is in each, as a superadmin manages
 * them. The list reads them all (`allSpaces`), to count who and what is in each. Every change runs in
 * the space it is about, as the console (`withSpace` with `{ console: true }`): its rows of the audit say
 * so (`asSuperadmin`), and the policies of the database let it see a user of no space yet. And for the
 * `session` of who asks, which has to be the one of a superadmin still (`change`).
 */
@Injectable()
export class AdminSpacesService {
  private readonly logger = new Logger(AdminSpacesService.name);

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly provisioner: SpaceProvisioner,
    private readonly events: EventsService,
    private readonly audit: AuditService,
    private readonly purge: SpacePurge,
  ) {}

  /** Every space, the suspended ones and the ones being imported or deleted too, in the order they were made. */
  async list(): Promise<AdminSpaceDto[]> {
    const [spaces, defaultId] = await Promise.all([this.prisma.space.findMany({ select: SPACE, orderBy: { id: 'asc' } }), readDefaultSpaceId(this.prisma)]);
    const [members, cases] = await allSpaces(() =>
      Promise.all([
        this.prisma.membership.groupBy({ by: ['spaceId'], where: { removedAt: null }, _count: { _all: true } }),
        this.prisma.ticket.groupBy({ by: ['spaceId'], _count: { _all: true } }),
      ]),
    );
    const countOf = (groups: { spaceId: number; _count: { _all: number } }[], id: number): number => groups.find(({ spaceId }) => spaceId === id)?._count._all ?? 0;
    return spaces.map((space) => spaceDto(space, { isDefault: space.id === defaultId, members: countOf(members, space.id), cases: countOf(cases, space.id) }));
  }

  /**
   * Makes a space with what every one starts with (`SpaceProvisioner`), without modules (Q10) nor
   * members. The spaces that numbered their cases by id go on by their counter from then on
   * (`switchToCounters`). All of it in one transaction: a creation that fails leaves the installation
   * with one space as it was, numbering included.
   */
  async create(dto: CreateSpaceDto, session: TokenPayload): Promise<AdminSpaceDto> {
    const name = requiredName(dto.name);
    // The id first: the transaction runs in the space it makes.
    const [{ id }] = await this.prisma.$queryRaw<{ id: number }[]>`SELECT nextval(pg_get_serial_sequence('"Space"', 'id'))::int AS id`;
    try {
      const { space, switched } = await this.change(
        id,
        session,
        async (tx) => {
          if (skipsRowSecurity(await readDatabaseRole(tx))) throw new ConflictException(NO_ROW_SECURITY_MESSAGE);
          await refuseTakenName(tx, id, name);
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
      return spaceDto(space, { isDefault: false, members: 0, cases: 0 });
    } catch (error) {
      throw violatesUnique(error, 'Space', 'slug') ? new ConflictException('Ya existe un espacio con ese identificador.') : error;
    }
  }

  /**
   * Changes the name of a space, or suspends it, which closes it for its members at once, or opens it again:
   * what comes in `dto`. The default space goes on being open until another one takes its place.
   */
  async update(id: number, dto: UpdateSpaceDto, session: TokenPayload): Promise<AdminSpaceDto> {
    const { space, closed } = await this.change(id, session, async (tx) => {
      const { before, isDefault } = await this.lockSpace(tx, id);
      const name = dto.name == null ? before.name : requiredName(dto.name);
      const status = dto.status ?? before.status;
      const renamed = changedFields({ name: before.name }, { name });
      const moved = status !== before.status;
      const suspended = status === SpaceStatus.SUSPENDED;
      if (moved && suspended && isDefault) throw new ConflictException(`No se puede suspender el espacio predeterminado. ${ANOTHER_DEFAULT_FIRST}`);
      if (!renamed && !moved) return { space: await this.counted(tx, before, isDefault), closed: false };
      if (renamed) await refuseTakenName(tx, id, name);

      const space = await tx.space.update({ where: { id }, data: { name, ...(moved && { status, suspendedAt: suspended ? new Date() : null }) }, select: SPACE });
      const target = { type: 'space', id } as const;
      const { slug } = space;
      if (renamed) await this.audit.record(tx, { action: 'space.renamed', target, details: { slug, ...renamed } });
      if (moved) await this.audit.record(tx, { action: suspended ? 'space.suspended' : 'space.reactivated', target, details: { slug, name } });
      return { space: await this.counted(tx, space, isDefault), closed: moved && suspended };
    });
    if (closed) this.events.spaceClosed(id);
    return space;
  }

  /**
   * Makes the space the default one: the one the start of the API works in (docs/multi-tenant.md 2). It moves
   * nobody. The assistant of the .env stays in the space it is in (`SeedService`).
   */
  async setDefault(id: number, session: TokenPayload): Promise<AdminSpaceDto> {
    return this.change(id, session, async (tx) => {
      const { before: space, isDefault } = await this.lockSpace(tx, id);
      if (!isDefault) {
        if (space.status === SpaceStatus.SUSPENDED) throw new ConflictException('El espacio está suspendido: reactívalo antes de hacerlo el predeterminado.');
        await tx.instanceSetting.upsert({ where: { key: DEFAULT_SPACE_SETTING }, create: { key: DEFAULT_SPACE_SETTING, value: id }, update: { value: id } });
        await this.audit.record(tx, { action: 'space.default_changed', target: { type: 'space', id }, details: { slug: space.slug, name: space.name } });
      }
      return this.counted(tx, space, true);
    });
  }

  /**
   * Deletes a space for good, when `typedName` is its name. This only marks it: from the commit on it is
   * nobody's, and what it had goes in the background (`SpacePurge`), which may take a while. The sessions of
   * its members go on, in the spaces they have left. Its slug is taken until it is gone.
   */
  async remove(id: number, typedName: string, session: TokenPayload): Promise<AdminSpaceDto> {
    const space = await this.change(id, session, async (tx) => {
      const { before, isDefault } = await this.lockSpace(tx, id);
      if (isDefault) throw new ConflictException(`No se puede eliminar el espacio predeterminado. ${ANOTHER_DEFAULT_FIRST}`);
      if (requiredName(typedName) !== before.name) throw new BadRequestException(`El nombre no es el del espacio. Para eliminarlo, escribe «${before.name}».`);
      const space = await this.counted(tx, await tx.space.update({ where: { id }, data: { deletedAt: new Date() }, select: SPACE }), false);
      const { slug, name, members, cases } = space;
      await this.audit.record(tx, { action: 'space.deleted', target: { type: 'space', id }, details: { slug, name, members, cases } });
      return space;
    });
    this.events.spaceClosed(id);
    this.purge.start(id);
    return space;
  }

  /** The roles of the space `id`, in the order Usuarios has them. Reading them is not going in: it leaves no row. */
  async roles(id: number): Promise<AdminRoleDto[]> {
    return this.inSpace(id, async (tx) => {
      await spaceOf(tx, id);
      return tx.spaceRole.findMany({ where: { spaceId: id }, select: { id: true, name: true, systemKey: true }, orderBy: [{ systemKey: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }] });
    });
  }

  /**
   * Puts the user in the space with the role `roleId`, again if they were taken out of it, or gives them
   * that role if they are in it. Somebody an administrator of the space deactivated stays so: that is
   * theirs to undo. An assistant comes only to the space they are of (`refuseSecondAssistant`). Unlike in
   * Usuarios, the space may be left without an administrator, as it is when it is made: a superadmin needs
   * none to work in it.
   */
  async putMember(spaceId: number, userId: number, roleId: number, session: TokenPayload): Promise<UserDto> {
    const { member, changed } = await this.change(spaceId, session, async (tx) => {
      await lockMember(tx, spaceId, userId);
      const user = await tx.user.findUnique({ where: { id: userId }, select: { username: true, isAssistant: true } });
      if (!user) throw new NotFoundException('El usuario no existe');
      // Under the lock of the role: an administrator of the space may be deleting it.
      await lockRoles(tx, spaceId, { hold: [roleId] });
      const role = await roleOf(tx, roleId);
      refuseAssistantRole(user, role);
      const key = { userId_spaceId: { userId, spaceId } };
      const before = await tx.membership.findUnique({ where: key, select: { removedAt: true, role: { select: { id: true, name: true, systemKey: true } } } });
      const target = auditTarget(userId);
      const { username } = user;
      if (!before || before.removedAt) {
        if (user.isAssistant) await refuseSecondAssistant(tx, spaceId, userId);
        if (before) await tx.membership.update({ where: key, data: { roleId, active: true, removedAt: null } });
        else await tx.membership.create({ data: { userId, spaceId, roleId } });
        await this.audit.record(tx, { action: 'memberships.added', target, details: { username, role: auditRole(role) } });
      } else if (before.role.id !== roleId) {
        await tx.membership.update({ where: key, data: { roleId } });
        await this.audit.record(tx, { action: 'memberships.role_changed', target, details: { username, before: auditRole(before.role), after: auditRole(role) } });
      } else {
        return { member: toDto(await membershipOf(tx, spaceId, userId), true), changed: false };
      }
      return { member: toDto(await membershipOf(tx, spaceId, userId), true), changed: true };
    });
    if (changed) this.events.membershipChanged({ userId, spaceId });
    return member;
  }

  /** Takes the user out of the space: their sessions go on, in the spaces they have left. What they registered there keeps their name. */
  async removeMember(spaceId: number, userId: number, session: TokenPayload): Promise<void> {
    await this.change(spaceId, session, async (tx) => {
      await lockMember(tx, spaceId, userId);
      const { user, role } = await membershipOf(tx, spaceId, userId);
      await tx.membership.update({ where: { userId_spaceId: { userId, spaceId } }, data: { removedAt: new Date() } });
      await this.audit.record(tx, { action: 'memberships.removed', target: auditTarget(userId), details: { username: user.username, role: auditRole(role) } });
    });
    this.events.membershipEnded({ userId, spaceId });
  }

  /**
   * The space `id` under the locks of its edits, and whether it is the default one: both stay so until `tx`
   * ends. The lock of the default space first: it is of no space, and no two edits can leave the default one
   * suspended or deleted.
   */
  private async lockSpace(tx: ScopedTx, id: number): Promise<{ before: SpaceRow; isDefault: boolean }> {
    await lockEdit(tx, 'defaultSpace');
    await lockEdit(tx, 'space', id);
    return { before: await spaceOf(tx, id), isDefault: (await readDefaultSpaceId(tx)) === id };
  }

  /** `space`, the one of `tx`, as the console answers it. */
  private async counted(tx: ScopedTx, space: SpaceRow, isDefault: boolean): Promise<AdminSpaceDto> {
    const spaceId = space.id;
    return spaceDto(space, { isDefault, members: await tx.membership.count({ where: { spaceId, removedAt: null } }), cases: await tx.ticket.count({ where: { spaceId } }) });
  }

  /**
   * The transaction of a change of the space `id` that `session` asks for, under the lock of the superadmins,
   * which goes before any other (`lockSuperadmins`): whoever ended that session while this waited stops it here.
   */
  private change<T>(id: number, session: TokenPayload, work: (tx: ScopedTx) => Promise<T>, options?: TenantTransactionOptions): Promise<T> {
    const checked = async (tx: ScopedTx): Promise<T> => {
      await lockSuperadmins(tx, session);
      return work(tx);
    };
    return this.inSpace(id, checked, options);
  }

  /** One transaction in the space `id`, as the console. */
  private inSpace<T>(id: number, work: (tx: ScopedTx) => Promise<T>, options?: TenantTransactionOptions): Promise<T> {
    return withSpace(id, () => this.prisma.tenantTransaction(work, options), { console: true });
  }
}

function spaceDto({ deletedAt, ...space }: SpaceRow, counts: Pick<AdminSpaceDto, 'isDefault' | 'members' | 'cases'>): AdminSpaceDto {
  return { ...space, deleting: deletedAt !== null, ...counts };
}

/** The space `id`; 404 for one that is not there or was deleted, and 409 for one that is being imported: until that ends, nothing of it changes. */
export async function spaceOf(tx: ScopedTx, id: number): Promise<SpaceRow> {
  const space = await tx.space.findUnique({ where: { id, deletedAt: null }, select: SPACE });
  if (!space) throw new NotFoundException('El espacio no existe');
  if (space.status === SpaceStatus.IMPORTING) throw new ConflictException(`El espacio «${space.name}» se está importando. Espera a que termine, o cancela la importación.`);
  return space;
}

/**
 * 409 when another space is called `name`, capitals and accents aside: by its name a person chooses which one
 * to enter, to put somebody in and to delete. One being deleted is nobody's any more. The lock of the
 * superadmins, which every change of a name is under, keeps two from taking it at once.
 */
export async function refuseTakenName(tx: ScopedTx, id: number, name: string): Promise<void> {
  const others = await tx.space.findMany({ where: { id: { not: id }, deletedAt: null }, select: { name: true } });
  if (others.some((other) => searchKey(other.name) === searchKey(name))) throw new ConflictException('Ya existe un espacio con ese nombre.');
}

/**
 * An assistant is of one space, and a space has one (docs/multi-tenant.md, phase 3). 409 for one who is of
 * another space, also if they were taken out of it, and for a space that has its own. A deactivated one
 * counts: an administrator of the space may activate it again.
 */
async function refuseSecondAssistant(tx: ScopedTx, spaceId: number, userId: number): Promise<void> {
  if ((await otherSpacesOf(tx, userId, spaceId)) > 0) throw new ConflictException('El usuario del asistente es de otro espacio, y solo puede estar en uno. Crea el de este en Asistentes.');
  const others = await tx.membership.count({ where: { spaceId, userId: { not: userId }, removedAt: null, user: { isAssistant: true } } });
  if (others > 0) throw new ConflictException('El espacio ya tiene un usuario asistente, y solo puede tener uno.');
}

/** The locks of an edit of a membership, in the order `UsersService.update` takes them, and the space it is in. */
async function lockMember(tx: ScopedTx, spaceId: number, userId: number): Promise<void> {
  await lockAdmins(tx, spaceId);
  await lockEdit(tx, 'user', userId);
  await spaceOf(tx, spaceId);
}
