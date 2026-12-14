import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Role } from '@prisma/client';
import { compare } from 'bcryptjs';
import { END_SESSIONS } from './common/session-token';
import { EventsService } from './events/events.service';
import { readDefaultSpaceId } from './spaces/default-space';
import { asConsole } from './spaces/space-context';
import { SpaceProvisioner } from './spaces/space-provisioner';
import { TenantPrisma } from './spaces/tenant-prisma';
import { WORKING_ADMIN } from './users/admins';
import { hashPassword, seededUsernames } from './users/credentials';

/**
 * Fills empty tables on first start. Of the data that exists it only touches the assistant user
 * (see `seedAssistantUser`), the first user when nobody is left who can administer, and the hours
 * of the SLA a space lacks (`SpaceProvisioner`).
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
  ) {}

  /**
   * Runs outside any request, so it names its context (docs/multi-tenant.md 3.1 and 3.5): the users
   * and the spaces, which are global, as the console (`asConsole`); what it gives a space, in that
   * space (`SpaceProvisioner`, with `withSpace`).
   */
  async onApplicationBootstrap(): Promise<void> {
    await asConsole(async () => {
      // An installation without users is a new one (docs/multi-tenant.md 6.1). Its modules go in before
      // any user is made: a first start cut short after that would leave the next one with users, no new
      // installation to see, and the installation without its modules for ever. Cut short before, the
      // next start is a new installation again, and gives the default space only what it lacks.
      if ((await this.prisma.user.count()) === 0) await this.seedModules();

      // The assistant first: making it an agent may leave nobody who administers, and the next step
      // is the one that sees to that.
      await this.seedAssistantUser();
      await this.seedAdmin();

      await this.spaces.provisionAll();
    });
  }

  /**
   * The initial modules, in the default space of a new installation, as v1 did on its first start.
   * No other start adds modules, to the default space or to any other.
   */
  private async seedModules(): Promise<void> {
    const spaceId = await readDefaultSpaceId(this.prisma);
    if (spaceId === null) {
      this.logger.warn('No hay espacio por defecto: la instalación nueva arranca sin los módulos iniciales.');
      return;
    }
    await this.spaces.provision(spaceId, { modules: true });
  }

  /**
   * User the MCP server logs in with, so cases an AI assistant registers or closes show
   * its name in the history. Exists only when MCP_PASSWORD is set. The password follows
   * the environment on every start, and so does its role: an agent, whatever someone made
   * it in the app. Name and active state stay as edited in the app. When either one had to
   * be put back, the sessions open with the user end, as with any change of password or role.
   */
  private async seedAssistantUser(): Promise<void> {
    const password = process.env.MCP_PASSWORD;
    if (!password) return;
    const username = seededUsernames(process.env).assistant;
    const existing = await this.prisma.user.findUnique({ where: { username }, select: { passwordHash: true, role: true } });
    const samePassword = !!existing?.passwordHash && (await compare(password, existing.passwordHash));
    if (samePassword && existing?.role === Role.AGENT) return;

    const passwordHash = samePassword && existing?.passwordHash ? existing.passwordHash : await hashPassword(password);
    const { id } = await this.prisma.user.upsert({
      where: { username },
      create: { username, name: process.env.MCP_NAME ?? 'Claude', passwordHash, role: Role.AGENT },
      update: { passwordHash, role: Role.AGENT, ...END_SESSIONS },
    });
    // A user made now has no session yet.
    if (existing) this.events.sessionsEnded(id);
  }

  /**
   * The first user, an administrator. Made when no administrator can log in: on the first start,
   * and also if the assistant user was the only one (it has just become an agent). A user with
   * that username who already has a password keeps it, and becomes an administrator again.
   */
  private async seedAdmin(): Promise<void> {
    if ((await this.prisma.user.count({ where: WORKING_ADMIN })) > 0) return;

    const username = seededUsernames(process.env).admin;
    const password = process.env.ADMIN_PASSWORD;
    if (!password) {
      this.logger.warn('No hay ningún administrador que pueda iniciar sesión y ADMIN_PASSWORD no está definido: nadie puede administrar el sistema.');
      return;
    }

    // Either way the user changes role, password or state: a session they had open does not go on.
    const existing = await this.prisma.user.findUnique({ where: { username }, select: { passwordHash: true } });
    if (existing?.passwordHash) {
      const { id } = await this.prisma.user.update({ where: { username }, data: { role: Role.ADMIN, active: true, ...END_SESSIONS } });
      this.events.sessionsEnded(id);
      this.logger.log(`No quedaba ningún administrador: el usuario "${username}" vuelve a serlo, con su contraseña de siempre.`);
      return;
    }

    const data = { name: process.env.ADMIN_NAME ?? 'Administrador', passwordHash: await hashPassword(password), active: true, role: Role.ADMIN };
    const { id } = await this.prisma.user.upsert({ where: { username }, create: { username, ...data }, update: { ...data, ...END_SESSIONS } });
    if (existing) this.events.sessionsEnded(id);
    this.logger.log(`Usuario inicial "${username}" creado como administrador, con la contraseña de ADMIN_PASSWORD.`);
  }
}
