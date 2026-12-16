import type { SpaceSummary } from '../core/api';
import { SPACES } from './users';

/*
 * For specs: what the API says of the space of a request (api/src/spaces/space-errors.ts), and the
 * list of spaces to choose from.
 */

export const CONFLICT = { status: 409, statusText: 'Conflict' };
export const NOT_FOUND = { status: 404, statusText: 'Not Found' };

/** The request has to name a space. */
export const REQUIRED = { statusCode: 409, error: 'Conflict', code: 'SPACE_REQUIRED', message: 'Elige un espacio para continuar.' };
/** The space it names does not exist, or not for this user. */
export const GONE = { statusCode: 404, error: 'Not Found', code: 'SPACE_NOT_FOUND', message: 'Ese espacio no existe o no tienes acceso a él.' };

/** One of the two spaces, as `GET /auth/spaces` lists it. */
export function listedSpace(slug: string, overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return { ...SPACES[slug], status: 'ACTIVE', role: 'Agente', enter: true, ...overrides };
}
