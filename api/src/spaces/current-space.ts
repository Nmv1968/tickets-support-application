import { requireStore, storedId } from './space-context';

/**
 * The space of the work in progress: the `spaceId` every read and write of a team's data goes with
 * (the compound keys `spaceId_key`, `spaceId_priority`..., the `spaceId` of raw SQL, the caches by
 * space). It is the one of the context (docs/multi-tenant.md 3.1): in a request, the one `JwtGuard`
 * gave it; outside one, the one of `withSpace`.
 *
 * Throws, never answers a space it is not sure of: without a context, with one that has no space
 * (a public route, a route without a space, `allSpaces`, `forUser`, `asConsole`), and with one whose
 * space is not an id (`storedId`). The request then fails with a 500 and the log says why.
 */
export function currentSpaceId(): number {
  const spaceId = storedId(requireStore('currentSpaceId()'), 'spaceId', 'currentSpaceId()');
  if (spaceId === null) {
    throw new Error(
      'El contexto no tiene un espacio: la ruta es pública o no es de un espacio, o el trabajo corre con allSpaces, forUser o asConsole. ' +
        'Usa withSpace(id, …).',
    );
  }
  return spaceId;
}
