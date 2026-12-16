import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { SystemRole } from '@prisma/client';
import { compare } from 'bcryptjs';
import { SYSTEM_ACTOR } from './audit/actions';
import type { AuditDetails } from './audit/actions';
import { AuditService } from './audit/audit.service';
import { END_SESSIONS } from './common/session-token';
import { EventsService } from './events/events.service';
import { readDefaultSpaceId } from './spaces/default-space';
import { asConsole, withSpace } from './spaces/space-context';
import { SpaceProvisioner } from './spaces/space-provisioner';
import { TenantPrisma } from './spaces/tenant-prisma';
import type { ScopedTx } from './spaces/tenant-prisma';
import { createAccount, otherSpacesOf } from './users/accounts';
import { WORKING_SUPERADMIN, lockAdmins, workingSpaceAdmin } from './users/admins';
import { hashPassword, seededUsernames } from './users/credentials';

/** How long each step on the users may take: two bcrypt hashes on a slow machine, and the wait for the lock. */
const STEP_TIMEOUT_MS = 30_000;

/**
 * Fills empty tables on first start. Of the data that exists it only touches the assistant user
 * (see `seedAssistantUser`), the first user when no superadmin can log in (see `seedSuperadmin`), and
 * the system roles and the hours of the SLA a space lacks (`SpaceProvisioner`).
 */
@Injectable()
export class SeedService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SeedService.name);

  /**
   * `events` hears of each write here that ends the sessions of a user, as it hears of every one
   * (`EventsService.sessionsEnded`). On a start no stream is open yet: the API listens after it.
   */
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly events: EventsService,
    private readonly spaces: SpaceProvisioner,
    private readonly audit: AuditService,
  ) {}

  /**
   * Runs outside any request, so it names its context (docs/multi-tenant.md 3.1 and 3.5): the spaces
   * and whether there are users, which are global, as the console (`asConsole`); what it gives a space,
   * in that space (`withSpace`); the two users, with their flags and their memberships, as both (`step`).
   */
  async onApplicationBootstrap(): Promise<void> {
    await asConsole(async () => {
      const spaceId = await readDefaultSpaceId(this.prisma);
      // An installation without users is a new one (docs/multi-tenant.md 6.1). Its modules go in before
      // any user is made: a first start cut short after that would leave the next one with users, no new
      // installation to see, and the installation without its modules for ever. Cut short before, the
      // next start is a new installation again, and gives the default space only what it lacks.
      if ((await this.prisma.user.count()) === 0) await this.seedModules(spaceId);
      // Before the users: each one gets a role of the space.
      await this.spaces.provisionAll();

      if (spaceId === null) {
        this.logger.warn('No hay espacio por defecto: el arranque no prepara el usuario de ADMIN_USERNAME ni el del asistente (MCP_USERNAME).');
        return;
      }
      // The assistant first: making it an agent may leave nobody who administers, and the next step
      // is the one that sees to that.
      await this.step('el usuario del asistente (MCP_USERNAME)', spaceId, (tx) => this.seedAssistantUser(tx, spaceId));
      await this.step('el superadministrador (ADMIN_USERNAME)', spaceId, (tx) => this.seedSuperadmin(tx, spaceId));
    });
  }

  /**
   * The initial modules, in the default space of a new installation, as v1 did on its first start.
   * No other start adds modules, to the default space or to any other.
   */
  private async seedModules(spaceId: number | null): Promise<void> {
    if (spaceId === null) {
      this.logger.warn('No hay espacio por defecto: la instalación nueva arranca sin los módulos iniciales.');
      return;
    }
    await this.spaces.provision(spaceId, { modules: true });
  }

  /**
   * Runs `work`, a step on the users of the default space `spaceId`, in one transaction of that space:
   * the user and their membership are written together or not at all. As the console too: only it sees
   * a user who is not in the space yet, and marks the superadmin and the assistant. Under the lock of its
   * administrators, so that an edit made through another API still running, or another start at the same
   * time, waits for it. `work` answers the id of the user whose sessions it ended, or null. A failure
   * never stops the start: it is logged, and the team goes on with the installation as it was.
   */
  private async step(what: string, spaceId: number, work: (tx: ScopedTx) => Promise<number | null>): Promise<void> {
    try {
      const ended = await withSpace(
        spaceId,
        () =>
          this.prisma.tenantTransaction(
            async (tx) => {
              await lockAdmins(tx, spaceId);
              return work(tx);
            },
            { timeout: STEP_TIMEOUT_MS },
          ),
        { console: true },
      );
      if (ended !== null) this.events.sessionsEnded(ended);
    } catch (error) {
      this.logger.error(
        `No se pudo preparar ${what} y no se cambió nada: el API arranca igual y lo intenta de nuevo en el próximo arranque.`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * User the MCP server logs in with, so cases an AI assistant registers or closes show
   * its name in the history. Exists only when MCP_PASSWORD is set. The password follows
   * the environment on every start, and so does its role in the default space: an agent, whatever
   * someone made it in the app, and never a superadmin. Name and active state stay as edited in the
   * app. When the password or the role had to be put back, the sessions open with the user end, as with
   * any change of password or role, and the audit keeps it. A user with that name who is also in another space belongs to
   * another team: it is left alone, unless it already was the assistant. Any other user of the team is
   * adopted, and the log warns of what was theirs and is not any more: MCP_USERNAME may name the
   * account of a person by mistake. With another MCP_USERNAME, whoever was the assistant before is an
   * agent like any other again (`releaseAssistants`).
   */
  private async seedAssistantUser(tx: ScopedTx, spaceId: number): Promise<number | null> {
    const password = process.env.MCP_PASSWORD;
    if (!password) return null;
    const username = seededUsernames(process.env).assistant;
    const agent = await this.roleId(tx, spaceId, SystemRole.AGENT);
    const user = await tx.user.findUnique({ where: { username }, select: { id: true, passwordHash: true, isAssistant: true, isSuperadmin: true } });
    if (user && !user.isAssistant && (await otherSpacesOf(tx, user.id, spaceId)) > 0) {
      this.logger.error(
        `El usuario "${username}" de MCP_USERNAME pertenece a otro espacio y no se toca: no será el del asistente. ` +
          'Pon en MCP_USERNAME un nombre que no use nadie y reinicia el API.',
      );
      return null;
    }

    await this.releaseAssistants(tx, spaceId, username);
    if (!user) {
      const account = { username, name: process.env.MCP_NAME ?? 'Claude', passwordHash: await hashPassword(password), isAssistant: true };
      await createAccount(tx, spaceId, account, agent);
      return null;
    }

    const samePassword = !!user.passwordHash && (await compare(password, user.passwordHash));
    const key = { userId_spaceId: { userId: user.id, spaceId } };
    const membership = await tx.membership.findUnique({ where: key, select: { roleId: true } });
    if (membership?.roleId !== agent) {
      await tx.membership.upsert({ where: key, create: { userId: user.id, spaceId, roleId: agent }, update: { roleId: agent } });
    }
    const demoted = user.isSuperadmin || (membership !== null && membership.roleId !== agent);
    const ends = !samePassword || demoted;
    // Nothing is written when it already is as it has to be: the MCP server would log in again for nothing.
    if (ends || !user.isAssistant) {
      const data = { isAssistant: true, isSuperadmin: false, passwordHash: samePassword ? undefined : await hashPassword(password), ...(ends ? END_SESSIONS : {}) };
      await tx.user.update({ where: { id: user.id }, data });
    }
    if (ends) {
      await this.audit.record(tx, {
        action: 'seed.assistant_reset',
        actor: SYSTEM_ACTOR,
        target: { type: 'user', id: user.id },
        details: { username, passwordReset: !samePassword, madeAgent: demoted, adopted: !user.isAssistant },
      });
    }
    // The assistant of v1 is adopted too, on the first start after the update: nothing of it changes.
    if (ends && !user.isAssistant) {
      this.logger.warn(
        `El usuario "${username}" de MCP_USERNAME ya existía y ahora es el del asistente: quedó con la contraseña de MCP_PASSWORD, con el rol Agente y sin sus sesiones. ` +
          'Si es la cuenta de una persona, pon en MCP_USERNAME un nombre que no use nadie y reinicia el API; después, devuélvele su contraseña y su rol en Configuración > Usuarios.',
      );
    }
    return ends ? user.id : null;
  }

  /**
   * The default space has one assistant, the user `username` of MCP_USERNAME: whoever else is marked as
   * one there was it with an earlier value of the .env. They stay as they are, an agent with their
   * sessions, but may be given another role again. One who is in another space too is left alone.
   */
  private async releaseAssistants(tx: ScopedTx, spaceId: number, username: string): Promise<void> {
    const where = { user: { isAssistant: true, username: { not: username } } };
    for (const { user } of await tx.membership.findMany({ where, select: { user: { select: { id: true, username: true } } } })) {
      if ((await otherSpacesOf(tx, user.id, spaceId)) > 0) continue;
      await tx.user.update({ where: { id: user.id }, data: { isAssistant: false } });
      this.logger.log(
        `El usuario "${user.username}" ya no es el del asistente, que ahora es "${username}" (MCP_USERNAME): sigue como Agente, y su rol se puede cambiar en Configuración > Usuarios.`,
      );
    }
  }

  /**
   * The superadmin: the user of ADMIN_USERNAME, looked for only while no superadmin can log in. That is
   * on the first start, on the one after the update from v1 (the migration marks nobody) and whenever
   * the access is lost. What it does depends on that user (the table of docs/multi-tenant.md 6.1):
   *  - there is none: makes it with ADMIN_PASSWORD, as superadmin and administrator of the default space;
   *  - an administrator of the default space who can log in: marks it, and its sessions go on;
   *  - anything else (deactivated, an agent, without a password) while another administrator can log in:
   *    leaves it alone, and warns. Nobody opens again an account that an administrator closed;
   *  - anything else and nobody is left who administers: as v1 did, makes it an active administrator
   *    again, with the password it has or else the one of ADMIN_PASSWORD, and its sessions end.
   * A user who is also in another space is never made superadmin here: whoever manages that space could
   * have made it with that name, and knows its password. Each superadmin made here stays in the audit.
   */
  private async seedSuperadmin(tx: ScopedTx, spaceId: number): Promise<number | null> {
    if ((await tx.user.count({ where: WORKING_SUPERADMIN })) > 0) return null;

    const username = seededUsernames(process.env).admin;
    const password = process.env.ADMIN_PASSWORD;
    const administrator = await this.roleId(tx, spaceId, SystemRole.ADMIN);
    const user = await tx.user.findUnique({ where: { username }, select: { id: true, passwordHash: true, isSuperadmin: true } });
    const administrators = await tx.membership.findMany({ where: workingSpaceAdmin(spaceId), select: { userId: true } });

    if (user && !user.isSuperadmin && (await otherSpacesOf(tx, user.id, spaceId)) > 0) {
      this.logger.error(
        `El usuario "${username}" de ADMIN_USERNAME pertenece a otro espacio y no se toca: la instalación queda sin superadministrador. ` +
          'Pon en ADMIN_USERNAME un administrador que solo esté en el espacio por defecto, o un nombre que no use nadie, y reinicia el API.',
      );
      return null;
    }

    if (user && administrators.some(({ userId }) => userId === user.id)) {
      await tx.user.update({ where: { id: user.id }, data: { isSuperadmin: true, isAssistant: false } });
      await this.recordSuperadmin(tx, user.id, { username, how: 'marked' });
      this.logger.log(`El usuario "${username}" de ADMIN_USERNAME es ahora superadministrador.`);
      return null;
    }

    if (user && administrators.length > 0) {
      this.logger.warn(
        `Ningún superadministrador puede iniciar sesión. El usuario "${username}" de ADMIN_USERNAME no es un administrador activo con contraseña, ` +
          'y no se toca porque queda otro que sí lo es: el equipo sigue igual, pero la instalación queda sin superadministrador. ' +
          'Pon en ADMIN_USERNAME un administrador activo y reinicia el API.',
      );
      return null;
    }

    // What ADMIN_PASSWORD gives: only to who has no password yet.
    const fromEnv = password && !user?.passwordHash ? { name: process.env.ADMIN_NAME ?? 'Administrador', passwordHash: await hashPassword(password) } : null;
    if (!user && fromEnv) {
      const id = await createAccount(tx, spaceId, { username, ...fromEnv, isSuperadmin: true }, administrator);
      await this.recordSuperadmin(tx, id, { username, how: 'created' });
      this.logger.log(`Usuario inicial "${username}" creado como superadministrador, con la contraseña de ADMIN_PASSWORD.`);
      return null;
    }
    if (!user || (!user.passwordHash && !fromEnv)) {
      this.logger.warn(
        administrators.length > 0
          ? `Ningún superadministrador puede iniciar sesión, y ADMIN_PASSWORD no está definido para crear el usuario "${username}" de ADMIN_USERNAME: ` +
              'el equipo sigue igual, pero la instalación queda sin superadministrador.'
          : 'No hay ningún administrador que pueda iniciar sesión y ADMIN_PASSWORD no está definido: nadie puede administrar el sistema.',
      );
      return null;
    }

    // The user changes role, password or state: a session they had open does not go on.
    await tx.membership.upsert({
      where: { userId_spaceId: { userId: user.id, spaceId } },
      create: { userId: user.id, spaceId, roleId: administrator },
      update: { roleId: administrator, active: true, removedAt: null },
    });
    const data = { isSuperadmin: true, isAssistant: false, active: true, ...fromEnv, ...END_SESSIONS };
    await tx.user.update({ where: { id: user.id }, data });
    await this.recordSuperadmin(tx, user.id, { username, how: 'restored' });
    this.logger.log(
      `No quedaba ningún administrador: el usuario "${username}" vuelve a serlo, como superadministrador y con ` +
        (fromEnv ? 'la contraseña de ADMIN_PASSWORD.' : 'su contraseña de siempre.'),
    );
    return user.id;
  }

  private recordSuperadmin(tx: ScopedTx, id: number, details: AuditDetails['seed.superadmin_restored']): Promise<void> {
    return this.audit.record(tx, { action: 'seed.superadmin_restored', actor: SYSTEM_ACTOR, target: { type: 'user', id }, details });
  }

  /** The id of a system role of the space. `provisionAll` gave it the ones it lacked. */
  private async roleId(tx: ScopedTx, spaceId: number, systemKey: SystemRole): Promise<number> {
    return (await tx.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey } }, select: { id: true } })).id;
  }
}
