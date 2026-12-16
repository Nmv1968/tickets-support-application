import { ForbiddenException, Logger } from '@nestjs/common';
import type { Request } from 'express';

// A browser sends the cookie of a session by itself, also in a request that another site made it send
// (CSRF). What says that a request is of the web of this API, for the ones a cookie lets in and change
// something (docs/multi-tenant.md 10.2).

/** What the web says in `X-Soporte-Client`. Who says it gets the session in a cookie, and never in the body. */
export const WEB_CLIENT = 'web';

/** Whether the web sent the request, and not the MCP server or another program. */
export const isWebClient = (req: Pick<Request, 'headers'>): boolean => req.headers['x-soporte-client'] === WEB_CLIENT;

/** The 403 of a request with the cookie of a session that did not come from the web. */
export const OTHER_SITE_MESSAGE = 'Esta petición no viene de la página de la aplicación. Recarga la página y vuelve a intentarlo.';

/** Methods that change nothing. */
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export const changesSomething = (method: string): boolean => !SAFE_METHODS.has(method);

/** The values of a header that a proxy may have added to, from the client to here. */
const listed = (value: string | string[] | undefined): string[] =>
  [value ?? []]
    .flat()
    .join(',')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** The host and port `text` names in an address of `protocol`, in lowercase and without the port when it is the one of the protocol; null for what is not one. */
const hostOf = (protocol: string, text: string): string | null => (URL.canParse(`${protocol}//${text}`) ? new URL(`${protocol}//${text}`).host : null);

/** Where a request says it comes from, and why that is or is not the site of this API. */
type Verdict = 'own' | 'notTheWeb' | 'otherSite' | 'otherHost';

/**
 * Whether a request comes from the web of this API, for one that only the cookie of the session lets in:
 * 1. `X-Soporte-Client: web`, always. A form of another site cannot send a header, and a script of one
 *    needs a permission the API never gives (it has no CORS).
 * 2. `Sec-Fetch-Site`, when the browser sends it (over HTTPS and to localhost): it says by itself
 *    whether the page is of this site, whatever the proxies did to the host, and no page can write it.
 * 3. If not (plain HTTP in a local network), `Origin`, when there is one: its host and port are the ones
 *    of `Host`, which the nginx of the web passes as the browser sent it, or the ones of the
 *    `X-Forwarded-Host` of a proxy in front of it. A proxy that says neither hides the host from the
 *    API, and there is nothing to compare with: then 1 alone protects. It shows that it is there by
 *    the addresses of `X-Forwarded-For`, more than the one nginx writes, or by TRUST_PROXY_HOPS
 *    (`proxies`). A wrong answer here would leave everybody out.
 */
export function siteVerdict({ headers }: Pick<Request, 'headers'>, proxies: number): Verdict {
  if (!isWebClient({ headers })) return 'notTheWeb';
  const site = headers['sec-fetch-site'];
  if (site !== undefined) return site === 'same-origin' ? 'own' : 'otherSite';
  if (headers.origin === undefined) return 'own';
  // A page without an origin of its own (`null`: a sandbox, a local file) is none of this site.
  if (!URL.canParse(headers.origin)) return 'otherSite';
  const { protocol, host } = new URL(headers.origin);
  const forwarded = listed(headers['x-forwarded-host']);
  if ([headers.host ?? '', ...forwarded].some((own) => hostOf(protocol, own) === host)) return 'own';
  const hidden = forwarded.length === 0 && (proxies > 1 || listed(headers['x-forwarded-for']).length > 1);
  return hidden ? 'own' : 'otherHost';
}

const logger = new Logger('OwnSite');

/** How often the log may say why requests of the web are refused, at most. */
export const WARN_EVERY_MS = 60_000;
let warnedAt = -Infinity;

/** At most this much of a header goes to the log. */
const shown = (value: string | undefined): string => JSON.stringify((value ?? '').slice(0, 200));

/**
 * Refuses with a 403 a request that does not come from the web of this API (`siteVerdict`). When it is
 * the host that does not match, the log says how to fix a proxy that changes it: nobody can use the web
 * until it is.
 */
export function requireOwnSite(req: Pick<Request, 'headers'>, proxies: number): void {
  const verdict = siteVerdict(req, proxies);
  if (verdict === 'own') return;
  const now = Date.now();
  if (verdict === 'otherHost' && now - warnedAt >= WARN_EVERY_MS) {
    warnedAt = now;
    logger.warn(
      `Se rechazó una petición cuyo Origin (${shown(req.headers.origin)}) no es la dirección de la web (Host ${shown(req.headers.host)}). ` +
        'Si la aplicación está detrás de otro proxy, ese proxy debe pasar el Host que usó el navegador, con su puerto, o decirlo en X-Forwarded-Host (README, «Acceso desde otras máquinas»).',
    );
  }
  throw new ForbiddenException(OTHER_SITE_MESSAGE);
}
