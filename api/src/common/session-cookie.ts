import { createHmac } from 'node:crypto';
import type { CookieOptions, Request, Response } from 'express';
import type { RequestSession } from './session-token';

// The session of a browser, in a cookie its pages cannot read (docs/multi-tenant.md 10.2). The MCP server
// and any other client send the same token in `Authorization: Bearer …`.

/** What the name of the cookie is derived for, from JWT_SECRET: the same secret signs the sessions with another one. */
const NAME_LABEL = 'support-tickets-session-cookie';

/**
 * The name of the cookie of this installation: `st_session_` and 8 hex that come from its JWT_SECRET. A
 * browser sends the cookies of a host to every port of it: with one name for all, two installations on
 * the same machine (the one in use on :4300 and one to try things on another port) would overwrite
 * each other's session, and each login would end the other one.
 */
export function sessionCookieName(env: NodeJS.ProcessEnv): string {
  const suffix = createHmac('sha256', env.JWT_SECRET ?? '')
    .update(NAME_LABEL)
    .digest('hex')
    .slice(0, 8);
  return `st_session_${suffix}`;
}

/** The value of the first cookie called `name` in a `Cookie` header, undefined when there is none. */
function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const pair of header?.split(';') ?? []) {
    const at = pair.indexOf('=');
    if (at > 0 && pair.slice(0, at).trim() === name) return pair.slice(at + 1).trim() || undefined;
  }
  return undefined;
}

/** The token a request comes with, and how: a browser sends its cookie by itself, whoever makes it send the request (`requireOwnSite`). */
export interface Credential {
  token: string;
  from: 'bearer' | 'cookie';
}

/**
 * The token of a request, not checked yet (`verifiedPayload`), null when it has none. With both, the
 * `Authorization: Bearer` header wins, a wrong one too, and the cookie is not looked at. A header of
 * another scheme is not a session: a proxy in front of the web that asks for a password of its own
 * makes the browser send `Authorization: Basic …` with every request, next to the cookie.
 */
export function credentialOf(req: Pick<Request, 'headers'>, cookieName: string): Credential | null {
  const bearer = /^bearer(?: +(.*))?$/i.exec(req.headers.authorization ?? '');
  if (bearer) return { token: bearer[1] ?? '', from: 'bearer' };
  const token = cookieValue(req.headers.cookie, cookieName);
  return token === undefined ? null : { token, from: 'cookie' };
}

/**
 * What every cookie of a session has: no script reads it, no other site makes the browser send it, and
 * it goes only to the API. `Secure` when the request came over HTTPS (`trust proxy` of `configureApp`
 * believes the proxy that says so): over HTTP the browser would refuse the cookie.
 */
const cookieOptions = (req: Pick<Request, 'secure'>): CookieOptions => ({ httpOnly: true, sameSite: 'strict', path: '/api', secure: req.secure });

/** Gives the browser the session in its cookie, which lasts what is left of the token. */
export function setSessionCookie(req: Pick<Request, 'secure'>, res: Pick<Response, 'cookie'>, name: string, session: RequestSession): void {
  // Every token the API reads says when it expires: without it, the cookie would end with the browser.
  const maxAge = session.exp === undefined ? undefined : Math.max(0, session.exp * 1000 - Date.now());
  res.cookie(name, session.token, { ...cookieOptions(req), maxAge });
}

/** Takes the session out of the browser. */
export function clearSessionCookie(req: Pick<Request, 'secure'>, res: Pick<Response, 'clearCookie'>, name: string): void {
  res.clearCookie(name, cookieOptions(req));
}
