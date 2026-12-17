import { getRounds, hash } from 'bcryptjs';
import { Turns } from '../common/turns';
import type { TurnOwner } from '../common/turns';

// What a person logs in with, as the API keeps it: the username, written one way, and the
// password, as a bcrypt hash of one cost. The login, the users of Configuración and the seed all
// write them through here.

/** A username as it is stored and looked up: without the spaces around it, in lowercase. */
export function loginName(username: string): string {
  return username.trim().toLowerCase();
}

/**
 * The usernames of the two users the start-up makes (`SeedService`), as stored: the assistant's
 * (`MCP_USERNAME`) and the first administrator's (`ADMIN_USERNAME`). `checkEnv` refuses a .env
 * where both are one user, so it has to read them exactly as the seed does.
 */
export function seededUsernames(env: NodeJS.ProcessEnv): { assistant: string; admin: string } {
  return { assistant: loginName(env.MCP_USERNAME ?? 'claude'), admin: loginName(env.ADMIN_USERNAME ?? 'admin') };
}

/**
 * The bcrypt cost of every password the API stores. The login compares with a hash of the same
 * cost when the username has none (`DUMMY_HASH`), so that no answer comes sooner than another. The
 * hashes of before, of cost 10, are made again as their users log in (`hasOldCost`).
 */
export const PASSWORD_COST = 12;

/** What a login, or a change of a password, answers when too many others wait to be compared. */
export const BUSY_MESSAGE = 'Hay demasiados ingresos a la vez. Espera unos segundos y vuelve a intentarlo.';

/**
 * bcryptjs works in the only thread of the API, in pieces of up to 100 ms, so it goes one password at a time:
 * twenty at once, the logins of one address in a minute, made every other request wait 4 s, as each of its steps
 * waited for a piece of every one. They take the same time one after another, and the other requests go in
 * between. Some 0.2 s each on a development machine: the 50 an owner may have here take 10 s.
 */
const passwords = new Turns({ total: 1, places: 50, wait: 30_000, full: BUSY_MESSAGE, late: BUSY_MESSAGE, retry: 5_000 });

/**
 * Does `work`, all the bcrypt work of a login or of a change of a password, when its turn comes. `owner` is who
 * asks, for their share of the turns: the address of a login, the user of a session. Every bcrypt of a request
 * goes through here, and never inside its transaction, which would hold a connection meanwhile.
 */
export const passwordWork = <T>(owner: TurnOwner, work: () => Promise<T>): Promise<T> => passwords.run(owner, work);

/** What a password is stored as, for who writes it (`owner`, as in `passwordWork`). */
export function hashPassword(password: string, owner: TurnOwner): Promise<string> {
  return passwordWork(owner, () => hash(password, PASSWORD_COST));
}

/** Whether a stored hash is of a lower cost than the ones made now. */
export const hasOldCost = (passwordHash: string): boolean => getRounds(passwordHash) < PASSWORD_COST;
