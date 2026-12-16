import { createHmac, randomBytes } from 'node:crypto';
import type { AttemptedName, AuditEventOf, AuditTarget, LoginFailureReason } from '../audit/actions';
import { ANONYMOUS_ACTOR, SYSTEM_ACTOR } from '../audit/actions';
import type { AuditService } from '../audit/audit.service';
import { detached } from '../spaces/space-context';

/** The rows of each kind (`Counted`) written in a minute at most: the rest of that minute are only counted, in one row for them all. */
export const ROWS_PER_MINUTE = 30;

const MINUTE_MS = 60_000;

/** What the key of the HMAC is derived for, from JWT_SECRET: the same secret signs the sessions with another one. */
const KEY_LABEL = 'support-tickets-audit-username';

/** What a login that failed leaves in the audit. */
export interface FailedLogin {
  /** The name typed, as the users have theirs (`loginName`). */
  username: string;
  /** The user who has it, null when nobody does. */
  userId: number | null;
  reason: LoginFailureReason;
  /** How many failures locked the username, when this was the one that did (`LoginFailures`); null when it locked nothing. */
  locked: number | null;
  /** It was the one that reached the limit of its address (`AddressFailures`). */
  blocked: boolean;
}

/**
 * Each kind of row has a limit of its own: a flood of made-up names does not hide the failures of the
 * users who exist.
 */
type Counted = 'knownUsers' | 'unknownUsers' | 'usernamesLocked' | 'addressesBlocked';

const none = (): Record<Counted, number> => ({ knownUsers: 0, unknownUsers: 0, usernamesLocked: 0, addressesBlocked: 0 });

/** A minute, from the first event in it: what was written, and what was only counted. */
interface Minute {
  startsAt: number;
  written: Record<Counted, number>;
  over: Record<Counted, number>;
  /** Writes the summary once the minute is over. Only there when something was left out. */
  timer?: NodeJS.Timeout;
}

/**
 * What the failed logins leave in the audit (docs/multi-tenant.md 5), for `AuthService`. Nothing here is
 * waited for, and it does the same work whether the user exists or not: the time of the answer of a
 * login must not tell which (`DUMMY_HASH`).
 */
export class LoginAudit {
  private readonly key: Buffer;
  private minute: Minute | null = null;

  /**
   * `spacesOf` answers the spaces a user belongs to: each one gets a copy of their failed logins, for its
   * administrators (docs/multi-tenant.md, Q4). `secret` is JWT_SECRET. Without it (a test) no hash
   * would be worth more than the name it hides, so the key is one nobody knows.
   */
  constructor(
    private readonly audit: AuditService,
    private readonly spacesOf: (userId: number) => Promise<number[]>,
    private readonly addressLimit: number,
    secret: string | undefined = process.env.JWT_SECRET,
  ) {
    this.key = createHmac('sha256', secret || randomBytes(32))
      .update(KEY_LABEL)
      .digest();
  }

  failed({ username, userId, reason, locked, blocked }: FailedLogin): void {
    // For every name, used or not: it is the work that would tell an unknown one from the rest.
    const hidden = this.hidden(username);
    const name = userId === null ? hidden : { username };
    const target: AuditTarget | undefined = userId === null ? undefined : { type: 'user', id: userId };

    const copies = userId === null ? undefined : () => this.spacesOf(userId);
    const event: AuditEventOf<'auth.login_failed'> = { action: 'auth.login_failed', actor: ANONYMOUS_ACTOR, target, details: { ...name, reason } };
    if (this.allows(userId === null ? 'unknownUsers' : 'knownUsers')) this.audit.recordDetached(event, copies);
    // The alerts count every one: in a flood, the ones without a row are most of them.
    else this.audit.withoutRow(event, copies);
    this.reached({ locked, blocked }, name, target);
  }

  /**
   * A login that an error ended (the database does not answer): the limits it reached, if any. No
   * row says that it failed, as nobody knows whether its password was the right one, nor whose the name is.
   */
  broken({ username, ...limits }: Pick<FailedLogin, 'username' | 'locked' | 'blocked'>): void {
    this.reached(limits, this.hidden(username));
  }

  private reached({ locked, blocked }: Pick<FailedLogin, 'locked' | 'blocked'>, name: AttemptedName, target?: AuditTarget): void {
    if (locked !== null && this.allows('usernamesLocked')) {
      this.audit.recordDetached({ action: 'auth.username_locked', actor: ANONYMOUS_ACTOR, target, details: { ...name, failures: locked } });
    }
    if (blocked && this.allows('addressesBlocked')) {
      this.audit.recordDetached({ action: 'auth.address_blocked', actor: ANONYMOUS_ACTOR, details: { failures: this.addressLimit } });
    }
  }

  /**
   * A change of the own password with a wrong current one: whoever has the session open did it. The lock of the
   * username keeps them few, so without a limit here. For the alerts it is one more failed login of the user,
   * as it is for that lock: somebody may be guessing the password.
   */
  passwordChangeFailed(user: { id: number; username: string }, locked: number | null): void {
    this.audit.recordDetached({ action: 'auth.password_change_failed' });
    const guessed: AuditEventOf<'auth.login_failed'> = {
      action: 'auth.login_failed',
      target: { type: 'user', id: user.id },
      details: { username: user.username, reason: 'wrong_password' },
    };
    this.audit.withoutRow(guessed, () => this.spacesOf(user.id));
    if (locked !== null && this.allows('usernamesLocked')) {
      this.audit.recordDetached({ action: 'auth.username_locked', target: { type: 'user', id: user.id }, details: { username: user.username, failures: locked } });
    }
  }

  /** Writes the summary of what the last minute left out, if it left anything: at the end of it, and as the API stops. */
  flush(now = Date.now()): void {
    const minute = this.minute;
    this.minute = null;
    if (!minute?.timer) return;
    clearTimeout(minute.timer);
    const to = Math.min(now, minute.startsAt + MINUTE_MS);
    const details = { from: new Date(minute.startsAt).toISOString(), to: new Date(to).toISOString(), ...minute.over };
    // Apart from the login that started the timer, or that comes after it: it is of none of them.
    void detached(null, () => this.audit.recordDetached({ action: 'auth.login_failed_summary', actor: SYSTEM_ACTOR, details }));
  }

  /** The name as the audit keeps one that nobody has: the same for the same name, and nothing to read it back from without the secret. */
  private hidden(username: string): AttemptedName {
    return { usernameHash: createHmac('sha256', this.key).update(username).digest('hex'), usernameLength: username.length };
  }

  /** Whether one more row of `kind` is written this minute. When it is not, it is counted for the summary. */
  private allows(kind: Counted, now = Date.now()): boolean {
    if (this.minute && now >= this.minute.startsAt + MINUTE_MS) this.flush(now);
    const minute = (this.minute ??= { startsAt: now, written: none(), over: none() });
    if (minute.written[kind] < ROWS_PER_MINUTE) {
      minute.written[kind]++;
      return true;
    }
    minute.over[kind]++;
    // Does not keep the API running.
    minute.timer ??= setTimeout(() => this.flush(), minute.startsAt + MINUTE_MS - now).unref();
    return false;
  }
}
