import { BadRequestException, Injectable, OnApplicationShutdown, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { compare } from 'bcryptjs';
import type { LoginFailureReason } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { sessionUser } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { TooManyAttemptsException } from '../common/retry-after';
import { END_SESSIONS, tokenPayload } from '../common/session-token';
import { clientAddress, failedLoginLimit } from '../common/throttle';
import { EventsService } from '../events/events.service';
import { allSpaces, forUser } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { hashPassword, loginName } from '../users/credentials';
import { AddressFailures } from './address-failures';
import { LoginAudit } from './login-audit';
import { LoginFailures } from './login-failures';

/**
 * Compared with the password typed when the username does not exist, is inactive or has no password
 * yet, so that answering takes the same bcrypt work for every username: a quicker "no" would tell
 * which usernames exist. Its cost is the one every password is hashed with (`PASSWORD_COST`).
 * Nobody knows the password behind it, and a match is never accepted anyway.
 */
export const DUMMY_HASH = '$2b$10$yEXNO5tcyjmO3K0kXnq3z.4XHGRGQh5BnO5knHOuItQE3E50KS5oi';

/** What every login from an address answers while it is over its failed logins (`LOGIN_RATE_LIMIT`). */
export const ADDRESS_LIMIT_MESSAGE = 'Demasiados intentos de ingreso desde este equipo. Espera un minuto y vuelve a intentarlo.';

/** What a login, or a change of the own password, answers while the username is locked. */
export const LOCKED_MESSAGE = 'Demasiados intentos fallidos con este usuario. Espera un minuto y vuelve a intentarlo.';

/**
 * Why a login was refused, for the audit: the answer never says it. `account` is the one of the username,
 * and `matches` whether its password was the one typed.
 */
function failureReason(account: { active: boolean; passwordHash: string | null } | null, matches: boolean): LoginFailureReason {
  if (!account) return 'unknown_user';
  if (!account.active) return 'inactive';
  if (!account.passwordHash) return 'no_password';
  return matches ? 'no_space' : 'wrong_password';
}

/**
 * The login, and the change of the own password. Each 429 they throw says how long is left (`TooManyAttemptsException`).
 * The users are a global table: neither needs a space. The login, a public route, looks for its user
 * by the name (`allSpaces`, docs/multi-tenant.md 3.5), and then reads them as any request of their
 * session will (`sessionUser`).
 *
 * Both leave what happened in the audit. The login never waits for it (`recordDetached`), and does the
 * same for every username until it answers.
 */
@Injectable()
export class AuthService implements OnApplicationShutdown {
  /** Shared by the login and the change of the own password: both lock the same username. */
  private readonly failures = new LoginFailures();
  private readonly addresses: AddressFailures;
  private readonly loginAudit: LoginAudit;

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
  }

  /** The failed logins only counted so far get their row, before `AuditService` stops. */
  onApplicationShutdown(): void {
    this.loginAudit.flush();
  }

  /**
   * `ip` is the address of the client that `trust proxy` gives (see `configureApp`). Both limits
   * answer before the database or bcrypt is reached: the failed logins of the address, then the
   * lock of the username. The general limit of the API counts this route too (`throttle.ts`).
   */
  async login(sentUsername: string, password: string, ip: string | undefined): Promise<{ token: string; user: AuthUser }> {
    const address = clientAddress(ip);
    const blocked = this.addresses.blockedFor(address);
    if (blocked) throw new TooManyAttemptsException(ADDRESS_LIMIT_MESSAGE, blocked);
    // As it is stored, which is also how `LoginFailures` counts it.
    const username = loginName(sentUsername);
    this.refuseLocked(username);

    // Counted as failed before anything is awaited: logins sent all at once cannot pass the checks
    // above together and compare more passwords than the limits allow. A right one takes it back.
    const attempt = this.addresses.fail(address);
    const lock = this.failures.fail(username);
    const { account, matches, session, user } = await this.identify(username, password).catch((error: unknown) => {
      // It stays counted as failed, as it was before it broke, and a limit it reached is told like any other.
      this.loginAudit.broken({ username, locked: lock === 'locked', blocked: attempt.failed() === 'blocked' });
      throw error;
    });
    if (!session || !user) {
      this.loginAudit.failed({
        username,
        userId: account?.id ?? null,
        reason: failureReason(account, matches),
        locked: lock === 'locked',
        blocked: attempt.failed() === 'blocked',
      });
      throw new UnauthorizedException('Usuario o contraseña incorrectos');
    }

    attempt.takeBack();
    this.failures.clear(username);
    const token = await this.jwt.signAsync(session);
    this.audit.recordDetached({ action: 'auth.login_succeeded', actor: { id: user.id, username: user.username, asSuperadmin: user.viaSuperadmin } });
    return { token, user };
  }

  /** Who has `username`, and whether `password` is theirs: with both right, the payload of their session and the user of it. */
  private async identify(username: string, password: string) {
    // Until the password is the right one, the same work for every username: one SELECT of the account
    // and one bcrypt. Their memberships are read after it, never in that query: Prisma runs more SELECTs
    // for who has some than for who has none, and the time of the answer would tell which names exist.
    const select = { id: true, active: true, passwordHash: true, tokenVersion: true };
    const account = await allSpaces(() => this.prisma.user.findUnique({ where: { username }, select }));
    const usable = account?.active ? account.passwordHash : null;
    const matches = await compare(password, usable ?? DUMMY_HASH);
    const session = account && usable && matches ? tokenPayload(account) : null;
    // Null for who has no space to work in, as `JwtGuard` would find them: the same 401.
    const user = session && (await sessionUser(this.prisma, session));
    return { account, matches, session, user };
  }

  /**
   * Changes the password of the session's user. Every session they had open ends, this one too
   * (`END_SESSIONS`), and so do their open streams of events: whoever knew the old password is out.
   * The answer is a new token for this session, which the web keeps in place of the one it sent, so
   * the person stays logged in.
   *
   * A wrong current password counts as a failed login of the username, so that a session left open
   * cannot be used to guess it: five in a row, here or in the login, lock both routes for a minute.
   * Counted before the comparison, as in the login; a right one starts the count again.
   */
  async changePassword(user: AuthUser, current: string, next: string): Promise<{ token: string }> {
    const username = loginName(user.username);
    this.refuseLocked(username);
    const lock = this.failures.fail(username);

    const row = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!row.passwordHash || !(await compare(current, row.passwordHash))) {
      this.loginAudit.passwordChangeFailed({ id: user.id, username }, lock === 'locked');
      throw new BadRequestException('La contraseña actual no es correcta');
    }

    this.failures.clear(username);
    // Before the transaction, which would hold its connection meanwhile.
    const passwordHash = await hashPassword(next);
    const updated = await this.prisma.tenantTransaction(async (tx) => {
      const stored = await tx.user.update({ where: { id: user.id }, data: { passwordHash, ...END_SESSIONS } });
      await this.audit.record(tx, { action: 'auth.password_changed' });
      return stored;
    });
    this.events.sessionsEnded(user.id);
    return { token: await this.jwt.signAsync(tokenPayload(updated)) };
  }

  /** The spaces user `userId` is in, active there or not: the ones whose administrators manage them. */
  private async spacesOf(userId: number): Promise<number[]> {
    const memberships = await forUser(userId, () => this.prisma.membership.findMany({ where: { removedAt: null }, select: { spaceId: true } }));
    return memberships.map(({ spaceId }) => spaceId);
  }

  /** The 429 of a locked username, with the time left of its lock. */
  private refuseLocked(username: string): void {
    const locked = this.failures.lockedFor(username);
    if (locked) throw new TooManyAttemptsException(LOCKED_MESSAGE, locked);
  }
}
