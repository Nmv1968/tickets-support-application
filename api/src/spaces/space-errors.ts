import { ConflictException, HttpStatus, NotFoundException } from '@nestjs/common';

// The two answers about the space of a request that a client has to tell from any other 404 or 409: each
// has a `code` in its body, besides what every error of the API has.

/** The 409 of a route of a space when the request chose none: the web takes the person to choose one. */
export const SPACE_REQUIRED = 'SPACE_REQUIRED';
export const SPACE_REQUIRED_MESSAGE = 'Elige un espacio para continuar.';

/** The 404 of a space that is not there for who asks. */
export const SPACE_NOT_FOUND = 'SPACE_NOT_FOUND';
export const SPACE_NOT_FOUND_MESSAGE = 'Ese espacio no existe o no tienes acceso a él.';

/** The body of every error of the API, with the code after it. */
const body = (statusCode: HttpStatus, error: string, message: string, code: string) => ({ message, error, statusCode, code });

export class SpaceRequiredException extends ConflictException {
  constructor() {
    super(body(HttpStatus.CONFLICT, 'Conflict', SPACE_REQUIRED_MESSAGE, SPACE_REQUIRED));
  }
}

/**
 * The same for a slug nobody has, a deleted space, one the user is not in (or no longer is) and, for who
 * is not a superadmin, a suspended one: the answer never tells which spaces exist.
 */
export class SpaceNotFoundException extends NotFoundException {
  constructor() {
    super(body(HttpStatus.NOT_FOUND, 'Not Found', SPACE_NOT_FOUND_MESSAGE, SPACE_NOT_FOUND));
  }
}
