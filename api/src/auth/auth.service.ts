import { BadRequestException, Injectable, Logger, OnApplicationShutdown, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { compare, getRounds } from 'bcryptjs';
import type { LoginFailureReason } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { inASpace, requestSpace, sessionOver, sessionUser, spaceEntered, userSpaces } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { TooManyAttemptsException } from '../common/retry-after';
import { END_SESSIONS, sessionStands, signedSession, tokenLifetime, tokenPayload } from '../common/session-token';
import type { RequestSession } from '../common/session-token';
import { clientAddress, failedLoginLimit } from '../common/throttle';
import { EventsService } from '../events/events.service';
import { hasSeveralSpaces } from '../spaces/access';
import { readDefaultSpaceId } from '../spaces/default-space';
import { lockEdit } from '../spaces/edit-lock';
import { allSpaces, fillStore, forUser } from '../spaces/space-context';
import { SpaceNotFoundException } from '../spaces/space-errors';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { PASSWORD_COST, hasOldCost, hashPassword, loginName, passwordWork } from '../users/credentials';
import { refuseWeakPassword } from '../users/passwords';
import { AddressFailures } from './address-failures';
import { LoginAudit } from './login-audit';
import { LoginFailures } from './login-failures';
import type { SessionAnswer, SessionUserAnswer, SpaceSummary } from './session.dto';

/**
 * Compared with the password typed when the username does not exist, is inactive or has no password
 * yet, so that answering takes the same bcrypt work for every username: a quicker "no" would tell
 * which usernames exist. Its cost is the one every password is hashed with (`PASSWORD_COST`).
 * Nobody knows the password behind it, and a match is never accepted anyway.
 */
export const DUMMY_HASH = '$2b$12$BlEXUP63AKOINILuP1HKJeExSvrCE1.G0IoEvQ/rT9X/eOX9z6cmi';

/** The same hash with another cost: as much work as one of that cost, and as good for nothing. */
export const dummyHash = (cost: number): string => DUMMY_HASH.replace(/^\$2b\$\d\d/, `$2b$${String(cost).padStart(2, '0')}`);

/** What every login from an address answers while it is over its failed logins (`LOGIN_RATE_LIMIT`). */
export const ADDRESS_LIMIT_MESSAGE = 'Demasiados intentos de ingreso desde este equipo. Espera un minuto y vuelve a intentarlo.';

/** What a login, or a change of the own password, answers while the username is locked. */
export const LOCKED_MESSAGE = 'Demasiados intentos fallidos con este usuario. Espera un minuto y vuelve a intentarlo.';

/** The 400 of who has to change the password the console gave them, and writes the same one again. */
const SAME_PASSWORD_MESSAGE = 'La contraseña nueva debe ser distinta de la que te dieron.';

/** The columns of a user the login looks at before it knows that the password is theirs. */
const ACCOUNT = { id: true, active: true, passwordHash: true, tokenVersion: true };

type Account = { id: number; active: boolean; passwordHash: string | null; tokenVersion: number };

/**
 * Why a login was refused, for the audit: the answer never says it. `account` is the one of the username,
 * and `matches` whether its password was the one typed.
 */
function failureReason(account: Account | null, matches: boolean): LoginFailureReason {
  if (!account) return 'unknown_user';
  if (!account.active) return 'inactive';
  if (!account.passwordHash) return 'no_password';
  return matches ? 'no_space' : 'wrong_password';
}

/** What somebody logs in with. `space` is the slug of the one they want to go in to, for a client that cannot show them to choose. */
export interface Credentials {
  username: string;
  password: string;
  space?: string;
}

/** A session open: what the routes that open one answer, and the session, which the web gets in a cookie and the others in the answer. */
export interface OpenSession {
  session: RequestSession;
  answer: Omit<SessionAnswer, 'token'>;
}

/**
 * The login, the space each session works in, and the change of the own password. Each 429 they throw
 * says how long is left (`TooManyAttemptsException`). The users are a global table: none of them needs
 * a space. The login, a public route, looks for its user by the name (`allSpaces`, docs/multi-tenant.md
 * 3.5), and then reads them as any request of their session will (`sessionUser`).
 *
 * They leave what happened in the audit. The login never waits for it (`recordDetached`), and does the
 * same for every username until it answers.
 */
@Injectable()
export class AuthService implements OnApplicationShutdown {
  private readonly logger = new Logger(AuthService.name);

  /** Shared by the login and the change of the own password: both lock the same username. */
  private readonly failures = new LoginFailures();
  private readonly addresses: AddressFailures;
  private readonly loginAudit: LoginAudit;
  /** Seconds a session lasts. */
  private readonly lifetime: number;

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly jwt: JwtService,
    private readonly events: EventsService,
    private readonly audit: AuditService,
  ) {
    // Read once ConfigModule has loaded the .env files, which it does before any provider is created.
    const limit = failedLoginLimit(process.env);
    this.addresses = new AddressFailures(limit);
    this.loginAudit = new LoginAudit(audit, (userId) => this.spacesOf(userId), limit);
    this.lifetime = tokenLifetime(process.env);
  }

  /** The failed logins only counted so far get their row, before `AuditService` stops. */
  onApplicationShutdown(): void {
    this.loginAudit.flush();
  }

  /**
   * `ip` is the address of the client that `trust proxy` gives (see `configureApp`). Both limits
   * answer before the database or bcrypt is reached: the failed logins of the address, then the
   * lock of the username. The general limit of the API counts this route too (`throttle.ts`).
   *
   * Who has only one space to go in to goes in (`spaceAccess`); who has several gets them, to choose one
   * (`enter`), unless the login names it. One that is not there for them is a 404, once the password is
   * the right one, and opens no session.
   */
  async login({ username: sentUsername, password, space }: Credentials, ip: string | undefined): Promise<OpenSession> {
    const address = clientAddress(ip);
    const blocked = this.addresses.blockedFor(address);
    if (blocked) throw new TooManyAttemptsException(ADDRESS_LIMIT_MESSAGE, blocked);
    // As it is stored, which is also how `LoginFailures` counts it.
    const username = loginName(sentUsername);
    this.refuseLocked(username, address);

    // Counted as failed before anything is awaited: logins sent all at once cannot pass the checks
    // above together and compare more passwords than the limits allow. A right one takes it back.
    const attempt = this.addresses.fail(address);
    const failure = this.failures.fail(username, address);
    const { account, matches, user, noSuchSpace } = await this.identify(username, password, space, address).catch((error: unknown) => {
      if (error instanceof TooManyAttemptsException) {
        // Too many at once (`passwordWork`): no password was compared.
        attempt.takeBack();
        failure.undo();
        throw error;
      }
      // It stays counted as failed, as it was before it broke, and a limit it reached is told like any other.
      this.loginAudit.broken({ username, locked: failure.locked, blocked: attempt.failed() === 'blocked' });
      throw error;
    });
    if (noSuchSpace) {
      // Nobody guessed anything: they know the password. It is in the audit, and counts for no limit.
      attempt.takeBack();
      failure.takeBack();
      this.loginAudit.failed({ username, userId: account?.id ?? null, reason: 'no_space', locked: null, blocked: false });
      throw noSuchSpace;
    }
    if (!account || !user) {
      this.loginAudit.failed({
        username,
        userId: account?.id ?? null,
        reason: failureReason(account, matches),
        locked: failure.locked,
        blocked: attempt.failed() === 'blocked',
      });
      throw new UnauthorizedException('Usuario o contraseña incorrectos');
    }

    attempt.takeBack();
    failure.takeBack();
    const opened = await this.opened(user, await signedSession(this.jwt, tokenPayload(account), this.lifetime));
    // From here on, the request is of who logged in.
    fillStore(requestSpace(user));
    this.audit.recordDetached({ action: 'auth.login_succeeded', actor: { id: user.id, username: user.username, asSuperadmin: user.viaSuperadmin } });
    if (inASpace(user)) this.audit.recordDetached(spaceEntered(user, opened.session));
    await this.renewHash(account, password, address);
    return opened;
  }

  /** Who has `username`, and whether `password` is theirs: with both right, the user of their session, in `space` if it is given, or the 404 of it. */
  private async identify(username: string, password: string, space: string | undefined, address: string) {
    // Until the password is the right one, the same work for every username: one SELECT of the account
    // and one bcrypt. Their memberships are read after it, never in that query: Prisma runs more SELECTs
    // for who has some than for who has none, and the time of the answer would tell which names exist.
    const account: Account | null = await allSpaces(() => this.prisma.user.findUnique({ where: { username }, select: ACCOUNT }));
    const usable = account?.active ? account.passwordHash : null;
    // In one turn: a second one, only for a hash of a lower cost, would wait behind the other logins.
    const matches = await passwordWork(address, async () => {
      const same = await compare(password, usable ?? DUMMY_HASH);
      if (!same && usable) await this.restOfTheWork(password, usable);
      return same;
    });
    let user: AuthUser | null = null;
    let noSuchSpace: SpaceNotFoundException | null = null;
    if (account && usable && matches) {
      try {
        // Null for who has no space to work in, as `JwtGuard` would find them: the same 401.
        user = await sessionUser(this.prisma, tokenPayload(account), space);
      } catch (error) {
        if (!(error instanceof SpaceNotFoundException)) throw error;
        noSuchSpace = error;
      }
    }
    // Without a place for it, the answer is the 401 all the same: a 429 would tell that the password is the right one.
    if (matches && !user && usable) await passwordWork(address, () => this.restOfTheWork(password, usable)).catch(() => undefined);
    return { account, matches, user, noSuchSpace };
  }

  /**
   * The bcrypt work that a hash of a lower cost leaves undone. Each cost is twice the work of the one
   * before, so one more of each, up to the cost of `DUMMY_HASH`, adds up to one of that cost: without it, a
   * quicker "no" would tell the usernames that exist and have not logged in since the cost went up.
   */
  private async restOfTheWork(password: string, passwordHash: string): Promise<void> {
    for (let cost = getRounds(passwordHash); cost < PASSWORD_COST; cost++) await compare(password, dummyHash(cost));
  }

  /**
   * Stores again, with the cost of now, the password of who has just logged in with one of a lower cost.
   * Only if it is still the same one, and their sessions go on: the password is the same. When it cannot
   * be written, the one they have goes on working.
   */
  private async renewHash({ id, passwordHash }: Account, password: string, address: string): Promise<void> {
    if (!passwordHash || !hasOldCost(passwordHash)) return;
    try {
      const renewed = await hashPassword(password, address);
      await this.prisma.user.updateMany({ where: { id, passwordHash }, data: { passwordHash: renewed } });
    } catch (error) {
      this.logger.warn(
        `No se pudo guardar con el costo actual la contraseña del usuario ${id}, que sigue sirviendo: ${error instanceof Error ? error.name : 'error desconocido'}.`,
      );
    }
  }

  /** What opening `session` answers to `user`. */
  async opened(user: AuthUser, session: RequestSession): Promise<OpenSession> {
    const multiSpace = await hasSeveralSpaces(this.prisma);
    const choice = user.space ? {} : { spaces: await this.spaces(user) };
    const defaultSpace = user.space !== null && user.space.id === (await readDefaultSpaceId(this.prisma));
    return { session, answer: { user, space: user.space, ...choice, multiSpace, defaultSpace } };
  }

  /** The user of the session, as the web asks for it to know what to show. */
  async describe(user: AuthUser): Promise<SessionUserAnswer> {
    return { ...user, multiSpace: await hasSeveralSpaces(this.prisma) };
  }

  /** The spaces the user may choose from. */
  spaces(user: AuthUser): Promise<SpaceSummary[]> {
    return userSpaces(this.prisma, user.id);
  }

  /** The user of `session` in the space `slug`, or its 404. The session is the same: each request says its space (`X-Space`). */
  async enter(session: RequestSession, slug: string): Promise<SessionUserAnswer> {
    const user = await sessionUser(this.prisma, session, slug);
    if (!user || !inASpace(user)) throw sessionOver();
    // The row is of the space they go in to, and not of the one of the request, if it had one.
    fillStore(requestSpace(user));
    this.audit.recordDetached(spaceEntered(user, session));
    return this.describe(user);
  }

  /**
   * Changes the password of `user`, the one of `session`. Every session they had open ends, this one too
   * (`END_SESSIONS`), and so do their open streams of events: whoever knew the old password is out.
   * The answer is a new token for this session, in place of the one it had, so the person stays logged
   * in. From then on the password is theirs, and no longer one the console gave them
   * (`AuthUser.mustChangePassword`): for that, it cannot be the same one.
   *
   * Nothing changes, and the answer is the 401 of a session that is over, when somebody else gave them
   * another password (or took them out) while this one was compared and hashed: what they did stays, or
   * whoever knows the old password would undo it.
   *
   * A wrong current password counts as a failed login of the username from that address, so that a
   * session left open cannot be used to guess it: five in a row, here or in the login, lock both routes
   * for a minute. Counted before the comparison, as in the login; a right one starts the count again.
   */
  async changePassword(user: AuthUser, session: RequestSession, current: string, next: string, ip: string | undefined): Promise<RequestSession> {
    const username = loginName(user.username);
    const address = clientAddress(ip);
    refuseWeakPassword(next, username);
    this.refuseLocked(username, address);
    const failure = this.failures.fail(username, address);

    const row = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    const { passwordHash: kept } = row;
    const right =
      kept !== null &&
      (await passwordWork(user.id, () => compare(current, kept)).catch((error: unknown) => {
        // As in the login: none was compared.
        if (error instanceof TooManyAttemptsException) failure.undo();
        throw error;
      }));
    if (!right) {
      this.loginAudit.passwordChangeFailed({ id: user.id, username }, failure.locked);
      throw new BadRequestException('La contraseña actual no es correcta');
    }

    failure.takeBack();
    if (row.mustChangePassword && next === current) throw new BadRequestException(SAME_PASSWORD_MESSAGE);
    // Before the transaction, which would hold its connection meanwhile.
    const passwordHash = await hashPassword(next, user.id);
    const updated = await this.prisma.tenantTransaction(async (tx) => {
      // The lock that every other change of an account takes: what is read here is so until the commit.
      await lockEdit(tx, 'user', user.id);
      if (!sessionStands(await tx.user.findUnique({ where: { id: user.id }, select: { active: true, tokenVersion: true } }), session)) throw sessionOver();
      const stored = await tx.user.update({ where: { id: user.id }, data: { passwordHash, mustChangePassword: false, ...END_SESSIONS } });
      await this.audit.record(tx, { action: 'auth.password_changed' });
      return stored;
    });
    this.events.sessionsEnded(user.id);
    return signedSession(this.jwt, tokenPayload(updated), this.lifetime);
  }

  /** The spaces user `userId` is in, active there or not: the ones whose administrators manage them. */
  private async spacesOf(userId: number): Promise<number[]> {
    const memberships = await forUser(userId, () => this.prisma.membership.findMany({ where: { removedAt: null }, select: { spaceId: true } }));
    return memberships.map(({ spaceId }) => spaceId);
  }

  /** The 429 of a username locked for who comes from `address`, with the time left of its lock. */
  private refuseLocked(username: string, address: string): void {
    const locked = this.failures.lockedFor(username, address);
    if (locked) throw new TooManyAttemptsException(LOCKED_MESSAGE, locked);
  }
}
