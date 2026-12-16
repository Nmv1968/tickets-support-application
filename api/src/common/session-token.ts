import type { JwtModuleOptions, JwtService } from '@nestjs/jwt';
import { isId } from '../spaces/space-context';

/**
 * What a login token says. Nothing of what the user may do: the API reads it from the database
 * (`sessionUser`). The tokens of v1 carry a `role` too, which nothing reads, and are still accepted.
 */
export interface TokenPayload {
  sub: number;
  /** `User.tokenVersion` when the token was signed: a token with any other is refused. */
  ver: number;
  /** When it was signed, in seconds since 1970: with the user, what tells one session from another (`spaceEntered`). */
  iat?: number;
  /**
   * When the token stops being accepted, in seconds since 1970. The signature adds it, from the
   * lifetime of `jwtOptions`: it is in every token this API reads, and never in one it signs.
   */
  exp?: number;
}

/** The session of a request: what its token says, and the token itself as it came. */
export interface RequestSession extends TokenPayload {
  token: string;
}

/** How every login token is signed, and the only way one is read: the header of a token never chooses it. */
const ALGORITHM = 'HS256';

/**
 * What the login token of a request (`credentialOf`) says, when this API signed it, it has not expired
 * and it names a user and a version of the sessions; null for anything else. It reads no database:
 * whether that user is still active and that version still theirs is for `JwtGuard`. The limit per
 * user of the API (`throttle.ts`) reads it the same way.
 */
export async function verifiedPayload(jwt: JwtService, token: string): Promise<TokenPayload | null> {
  let payload: Partial<TokenPayload>;
  try {
    payload = await jwt.verifyAsync<Partial<TokenPayload>>(token, { algorithms: [ALGORITHM] });
  } catch {
    return null;
  }
  const { sub, ver, iat, exp } = payload;
  return isId(sub) && typeof ver === 'number' && Number.isInteger(ver) ? { sub, ver, iat, exp } : null;
}

/**
 * Whether the session of `token` still stands for `user`, as the user is stored now: there is
 * one, it is active, and the version of its sessions is still the one of the token. `JwtGuard`
 * asks it of every request, and an open stream of events at each heartbeat.
 */
export function sessionStands<User extends { active: boolean; tokenVersion: number }>(user: User | null, token: TokenPayload): user is User {
  return !!user?.active && user.tokenVersion === token.ver;
}

/** What the token of a session of this user says, as the user is stored now. */
export function tokenPayload(user: { id: number; tokenVersion: number }): TokenPayload {
  return { sub: user.id, ver: user.tokenVersion };
}

/**
 * Signs a token for a session that starts now and lasts `lifetime` seconds (`tokenLifetime`). With what
 * it says: when it was signed, and when it expires, as the cookie of the browser (`session-cookie.ts`).
 */
export async function signedSession(jwt: JwtService, payload: TokenPayload, lifetime: number): Promise<Required<RequestSession>> {
  const iat = Math.floor(Date.now() / 1000);
  const token = await jwt.signAsync({ ...payload, iat }, { expiresIn: lifetime });
  return { sub: payload.sub, ver: payload.ver, iat, exp: iat + lifetime, token };
}

/**
 * Written with a change of the password of a user, and by the seed when it takes an account over: every token of
 * that user signed before is refused from then on, so the sessions open anywhere end (`JwtGuard`).
 */
export const END_SESSIONS = { tokenVersion: { increment: 1 } };

/** How long a login token lasts when JWT_EXPIRES_IN is not set: a working day, then a new login. */
export const DEFAULT_TOKEN_LIFETIME = '12h';

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };

/** A whole number and its unit, as in `30m`, `12h` or `7d`, in seconds; null for anything else. */
function seconds(text: string): number | null {
  const match = /^(\d+)([smhd])$/.exec(text);
  if (!match) return null;
  const value = Number(match[1]) * UNIT_SECONDS[match[2]];
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The seconds a login token lasts, from JWT_EXPIRES_IN: its default when it is not set, null when
 * it cannot be read (`checkEnv` refuses such a value before the API starts). A number without a
 * unit is refused on purpose: the library that signs the tokens would read the text "3600" as
 * milliseconds.
 */
export function tokenLifetimeSeconds(env: NodeJS.ProcessEnv): number | null {
  return seconds(env.JWT_EXPIRES_IN?.trim() || DEFAULT_TOKEN_LIFETIME);
}

/** The same, never null: checkEnv stops the API before this with a lifetime it cannot read, and the default is only a fallback. */
export const tokenLifetime = (env: NodeJS.ProcessEnv): number => tokenLifetimeSeconds(env) ?? (seconds(DEFAULT_TOKEN_LIFETIME) as number);

/** What JwtModule signs and checks the login tokens with: HS256 and no other algorithm (docs/multi-tenant.md 10.3). */
export function jwtOptions(env: NodeJS.ProcessEnv) {
  const secret = env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not set');
  return {
    secret,
    signOptions: { algorithm: ALGORITHM, expiresIn: tokenLifetime(env) },
    verifyOptions: { algorithms: [ALGORITHM] },
  } satisfies JwtModuleOptions;
}
