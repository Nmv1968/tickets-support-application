import { Injectable } from '@nestjs/common';
import { TooManyAttemptsException } from '../common/retry-after';

/** How many passwords a superadmin may set from the console in `PASSWORD_WINDOW_MS`. */
export const MAX_PASSWORDS = 20;
export const PASSWORD_WINDOW_MS = 60_000;

export const TOO_MANY_PASSWORDS_MESSAGE = 'Pusiste demasiadas contraseñas seguidas. Espera un minuto y vuelve a intentarlo.';

/**
 * The limit of the routes of the console that set a password, all of them together: making a user or an
 * assistant, and giving either another password. Each one costs a bcrypt hash, and whoever got hold of the
 * session of a superadmin could take every account with them. In memory, enough for one instance of the
 * API, as `CreateConflicts`. As many entries as superadmins: there is no need to bound it.
 */
@Injectable()
export class PasswordLimit {
  private readonly windows = new Map<number, { count: number; endsAt: number }>();

  /** Counts one more password of the superadmin `userId`, or answers 429 with how long is left. Right before the hash. */
  take(userId: number, now = Date.now()): void {
    const window = this.windows.get(userId);
    if (!window || window.endsAt <= now) this.windows.set(userId, { count: 1, endsAt: now + PASSWORD_WINDOW_MS });
    else if (window.count >= MAX_PASSWORDS) throw new TooManyAttemptsException(TOO_MANY_PASSWORDS_MESSAGE, window.endsAt - now);
    else window.count++;
  }
}
