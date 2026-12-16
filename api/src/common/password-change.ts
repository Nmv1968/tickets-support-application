import { ForbiddenException, HttpStatus } from '@nestjs/common';

/** The code of the 403 of who has to change their password first: the web takes them to the screen that does it. */
export const PASSWORD_CHANGE_REQUIRED = 'PASSWORD_CHANGE_REQUIRED';
export const PASSWORD_CHANGE_REQUIRED_MESSAGE = 'Cambia tu contraseña para continuar.';

/**
 * The 403 of every route but the ones a change of password takes, for who has the password the console
 * gave them (`AuthUser.mustChangePassword`). With a code in its body, as the errors of the spaces
 * (spaces/space-errors.ts): the web tells it from the 403 of a permission.
 */
export class PasswordChangeRequiredException extends ForbiddenException {
  constructor() {
    super({ message: PASSWORD_CHANGE_REQUIRED_MESSAGE, error: 'Forbidden', statusCode: HttpStatus.FORBIDDEN, code: PASSWORD_CHANGE_REQUIRED });
  }
}
