import { randomBytes } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { SystemRole } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { requiredName, tidyName } from '../common/named-catalog';
import { violatesUnique } from '../common/prisma-exception.filter';
import { END_SESSIONS } from '../common/session-token';
import type { TokenPayload } from '../common/session-token';
import { EventsService } from '../events/events.service';
import { OPEN_SPACE } from '../spaces/access';
import { readDefaultSpaceId } from '../spaces/default-space';
import { lockEdit } from '../spaces/edit-lock';
import { allSpaces, withSpace } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';
import { createAccount } from '../users/accounts';
import { lockAdmins, lockSuperadmins } from '../users/admins';
import { hashPassword, loginName, seededUsernames } from '../users/credentials';
import { auditRole, auditTarget } from '../users/users.service';
import { spaceOf } from './admin-spaces.service';
import { USERNAME_TAKEN_MESSAGE, refuseSeededUsername } from './admin-users.service';
import type { AdminAssistantDto, AssistantCredentialsDto, CreateAssistantDto } from './admin.dto';
import { PasswordLimit } from './password-limit';

/** What the usernames the console proposes start with: `asistente-equipo-norte`. */
const PREFIX = 'asistente-';
/** The longest username there may be (`USERNAME`), and the longest name. */
const USERNAME_LENGTH = 40;
const NAME_LENGTH = 80;

const ROLE = { id: true, name: true, systemKey: true } satisfies Prisma.SpaceRoleSelect;

/** The 409 of any change to the assistant of the .env: the next start would undo it. */
export const ENV_ASSISTANT_MESSAGE =
  'El usuario asistente de este espacio es el de MCP_USERNAME y MCP_PASSWORD del .env. Lo prepara el API cada vez que inicia: se cambia en ese archivo y no aquí.';

/**
 * The assistant of each space: the user its MCP server logs in with (docs/multi-tenant.md, phase 3). A
 * space has one at most, always with the role Agente, and it is of no other. Its password is made here, at
 * random, and said once: what is stored is its hash. The one of MCP_USERNAME is of the start of the API
 * (`SeedService`), and nothing here touches it. A space whose assistant was deactivated or taken out has
 * none, and may be given another one.
 *
 * Every change runs in that space as the console, under the lock of its administrators, which the start of
 * the API takes too: of two at once, one makes the assistant and the other finds it.
 */
@Injectable()
export class AdminAssistantsService {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly events: EventsService,
    private readonly audit: AuditService,
    private readonly passwords: PasswordLimit,
  ) {}

  /** Every open space, in the order they were made, each with its assistant or none. */
  async list(): Promise<AdminAssistantDto[]> {
    const [spaces, defaultId] = await Promise.all([
      this.prisma.space.findMany({ where: OPEN_SPACE, select: { id: true, slug: true, name: true, status: true }, orderBy: { id: 'asc' } }),
      readDefaultSpaceId(this.prisma),
    ]);
    const [members, likely] = await allSpaces(() =>
      Promise.all([
        this.prisma.membership.findMany({
          where: { removedAt: null, user: { isAssistant: true } },
          select: { spaceId: true, active: true, user: { select: { id: true, username: true, name: true, active: true } } },
          orderBy: [{ spaceId: 'asc' }, { userId: 'asc' }],
        }),
        this.prisma.user.findMany({ where: { username: { startsWith: PREFIX } }, select: { username: true } }),
      ]),
    );

    const { assistant: envUsername, admin } = seededUsernames(process.env);
    const taken = new Set([...likely.map(({ username }) => username), envUsername, admin]);
    const isItsSpace = (id: number): boolean => members.some(({ spaceId, user }) => spaceId === id && user.username === envUsername);
    const envSpace = process.env.MCP_PASSWORD ? spaceOfEnv(spaces, defaultId, isItsSpace) : null;

    return spaces.map((space) => {
      const member = members.find(({ spaceId, active, user }) => spaceId === space.id && active && user.active);
      return {
        space: { ...space, isDefault: space.id === defaultId },
        // One made here stays the one of its space, and is managed here: the start of the API does not take its place.
        fromEnv: space.id === envSpace && (!member || member.user.username === envUsername),
        assistant: member ? { id: member.user.id, username: member.user.username, name: member.user.name } : null,
        suggestedUsername: freeUsername(space.slug, taken),
      };
    });
  }

  /** Makes the assistant of the space, and says its password: nobody can read it again. */
  async create(spaceId: number, dto: CreateAssistantDto, session: TokenPayload): Promise<AssistantCredentialsDto> {
    const { space, assistant, suggestedUsername } = await this.ownOf(spaceId);
    if (assistant) throw alreadyThere(assistant.username);
    const username = dto.username == null ? suggestedUsername : loginName(dto.username);
    const name = dto.name == null ? tidyName(`Asistente de ${space.name}`).slice(0, NAME_LENGTH).trim() : requiredName(dto.name);
    refuseSeededUsername(username);
    const { password, passwordHash } = await this.newPassword(session);
    try {
      await this.inSpace(spaceId, session, async (tx) => {
        const there = await assistantOf(tx, spaceId);
        if (there) throw alreadyThere(there.username);
        await this.takeOutFormer(tx, spaceId);
        const role = await tx.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey: SystemRole.AGENT } }, select: ROLE });
        const id = await createAccount(tx, spaceId, { username, name, passwordHash, isAssistant: true }, role.id);
        const target = auditTarget(id);
        await this.audit.record(tx, { action: 'user.created', target, details: { username, name, assistant: true } });
        await this.audit.record(tx, { action: 'memberships.added', target, details: { username, role: auditRole(role) } });
      });
    } catch (error) {
      throw violatesUnique(error, 'User', 'username') ? new ConflictException(USERNAME_TAKEN_MESSAGE) : error;
    }
    return this.credentials(spaceId, username, password);
  }

  /** Gives the assistant of the space another password, and says it. The MCP server that had the old one is out. */
  async resetPassword(spaceId: number, session: TokenPayload): Promise<AssistantCredentialsDto> {
    const { assistant } = await this.ownOf(spaceId);
    if (!assistant) throw new NotFoundException(NO_ASSISTANT_MESSAGE);
    const { password, passwordHash } = await this.newPassword(session);
    const { id, username } = await this.inSpace(spaceId, session, async (tx) => {
      const { id, username } = await lockedAssistant(tx, spaceId);
      // Never `mustChangePassword`: no person is there to change it.
      await tx.user.update({ where: { id }, data: { passwordHash, mustChangePassword: false, ...END_SESSIONS } });
      await this.audit.record(tx, { action: 'user.password_reset', target: auditTarget(id), details: { username } }, [spaceId]);
      return { id, username };
    });
    this.events.sessionsEnded(id);
    return this.credentials(spaceId, username, password);
  }

  /** Takes the assistant out of the space and closes its account, which is of no other. What it registered keeps its name. */
  async remove(spaceId: number, session: TokenPayload): Promise<AdminAssistantDto> {
    await this.ownOf(spaceId);
    const id = await this.inSpace(spaceId, session, async (tx) => {
      const { id, username } = await lockedAssistant(tx, spaceId);
      await this.takeOut(tx, spaceId, id);
      await tx.user.update({ where: { id }, data: { active: false, ...END_SESSIONS } });
      await this.audit.record(tx, { action: 'user.deactivated', target: auditTarget(id), details: { username } });
      return id;
    });
    this.events.sessionsEnded(id);
    return this.entryOf(spaceId);
  }

  /** The space `id` as the list has it; 404 for one that is not there. */
  private async entryOf(id: number): Promise<AdminAssistantDto> {
    const entry = (await this.list()).find(({ space }) => space.id === id);
    if (!entry) throw new NotFoundException('El espacio no existe');
    return entry;
  }

  /** The same, for a change: 409 for the space whose assistant is the one of the .env. */
  private async ownOf(id: number): Promise<AdminAssistantDto> {
    const entry = await this.entryOf(id);
    if (entry.fromEnv) throw new ConflictException(ENV_ASSISTANT_MESSAGE);
    return entry;
  }

  /** A password nobody chose: 32 letters, numbers, - and _, which a .env takes as they are. Before any transaction, which would hold its connection meanwhile. */
  private async newPassword(session: TokenPayload): Promise<{ password: string; passwordHash: string }> {
    this.passwords.take(session.sub);
    const password = randomBytes(24).toString('base64url');
    return { password, passwordHash: await hashPassword(password, session.sub) };
  }

  private async credentials(spaceId: number, username: string, password: string): Promise<AssistantCredentialsDto> {
    const assistant = await this.entryOf(spaceId);
    return { assistant, credentials: { username, password, space: assistant.space.slug } };
  }

  /**
   * Takes out of the space the assistants it had, all of them deactivated by now: were one activated again,
   * the space would have two.
   */
  private async takeOutFormer(tx: ScopedTx, spaceId: number): Promise<void> {
    const former = await tx.membership.findMany({ where: { spaceId, removedAt: null, user: { isAssistant: true } }, select: { userId: true } });
    for (const { userId } of former) await this.takeOut(tx, spaceId, userId);
  }

  private async takeOut(tx: ScopedTx, spaceId: number, userId: number): Promise<void> {
    const { user, role } = await tx.membership.update({
      where: { userId_spaceId: { userId, spaceId } },
      data: { removedAt: new Date() },
      select: { user: { select: { username: true } }, role: { select: ROLE } },
    });
    await this.audit.record(tx, { action: 'memberships.removed', target: auditTarget(userId), details: { username: user.username, role: auditRole(role) } });
  }

  /** One transaction in the space, as the console, with its locks in the order of every edit: 7314, 7310 and then the one of the user. */
  private inSpace<T>(spaceId: number, session: TokenPayload, work: (tx: ScopedTx) => Promise<T>): Promise<T> {
    const run = (): Promise<T> =>
      this.prisma.tenantTransaction(async (tx) => {
        await lockSuperadmins(tx, session);
        await lockAdmins(tx, spaceId);
        await spaceOf(tx, spaceId);
        return work(tx);
      });
    return withSpace(spaceId, run, { console: true });
  }
}

const NO_ASSISTANT_MESSAGE = 'El espacio no tiene un usuario asistente';

const alreadyThere = (username: string): ConflictException => new ConflictException(`El espacio ya tiene un usuario asistente: ${username}. Quítalo antes de crear otro.`);

/** The assistant of the space that may log in: neither deactivated nor taken out. */
async function assistantOf(tx: ScopedTx, spaceId: number): Promise<{ id: number; username: string } | null> {
  const member = await tx.membership.findFirst({
    where: { spaceId, active: true, removedAt: null, user: { isAssistant: true, active: true } },
    select: { user: { select: { id: true, username: true } } },
    orderBy: { userId: 'asc' },
  });
  return member?.user ?? null;
}

/** The same, for a change of its account, under the lock of its edits; 404 without one. */
async function lockedAssistant(tx: ScopedTx, spaceId: number): Promise<{ id: number; username: string }> {
  const assistant = await assistantOf(tx, spaceId);
  if (!assistant) throw new NotFoundException(NO_ASSISTANT_MESSAGE);
  await lockEdit(tx, 'user', assistant.id);
  return assistant;
}

/**
 * The space of the assistant of the .env, as the start of the API finds it (`SeedService.assistantSpace`):
 * the one it is in (`isItsSpace`), also deactivated there, and the default one while it is in none. The
 * start puts it there only if that one has no assistant.
 */
function spaceOfEnv(spaces: { id: number }[], defaultId: number | null, isItsSpace: (id: number) => boolean): number | null {
  if (defaultId !== null && isItsSpace(defaultId)) return defaultId;
  return spaces.find(({ id }) => isItsSpace(id))?.id ?? defaultId;
}

/** `asistente-<slug>`, cut to what a username holds and with a number when somebody has it. */
function freeUsername(slug: string, taken: ReadonlySet<string>): string {
  for (let number = 1; ; number++) {
    const end = number === 1 ? '' : `-${number}`;
    const username = `${PREFIX}${slug}`.slice(0, USERNAME_LENGTH - end.length).replace(/-+$/, '') + end;
    if (!taken.has(username)) return username;
  }
}
