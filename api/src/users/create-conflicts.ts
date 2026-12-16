/** The taken usernames an administrator may run into in `CONFLICT_WINDOW_MS`, before they create no user until it is over. */
export const MAX_CREATE_CONFLICTS = 10;
export const CONFLICT_WINDOW_MS = 15 * 60_000;

/**
 * The 409 of a username somebody has already tells that the name exists, also when its user is only in
 * another space: an administrator trying names would find out who is in the rest of the installation
 * (docs/multi-tenant.md, Q5). This counts them for each one who creates users, in memory, enough for one
 * instance of the API. As many entries as administrators ran into one: there is no need to bound it.
 */
export class CreateConflicts {
  private readonly windows = new Map<number, { count: number; endsAt: number }>();

  /** Milliseconds until the user `userId` may create users again; 0 while they are under the limit. */
  blockedFor(userId: number, now = Date.now()): number {
    const window = this.windows.get(userId);
    return window && window.endsAt > now && window.count >= MAX_CREATE_CONFLICTS ? window.endsAt - now : 0;
  }

  /** Counts one more conflict of the user, in their window or in a new one. */
  add(userId: number, now = Date.now()): void {
    const window = this.windows.get(userId);
    if (window && window.endsAt > now) window.count++;
    else this.windows.set(userId, { count: 1, endsAt: now + CONFLICT_WINDOW_MS });
  }
}
