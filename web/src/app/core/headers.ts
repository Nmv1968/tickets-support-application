import { CLIENT_ID } from './client-id';

/** The space a request is for, by its slug. Each tab names its own (see `SpaceSession.slug`). */
export const SPACE_HEADER = 'X-Space';

/**
 * What every request to the API carries. `X-Soporte-Client` says it is of this page, which no other
 * site can make a browser say: with it the API gives the session in a cookie, and takes it from one.
 * `X-Client-Id` lets this tab ignore the live-update echo of its own writes (see Live).
 */
export const WEB_HEADERS: Readonly<Record<string, string>> = { 'X-Soporte-Client': 'web', 'X-Client-Id': CLIENT_ID };
