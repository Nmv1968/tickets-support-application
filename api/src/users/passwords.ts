import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { loginName } from './credentials';

// What a new password has to be (docs/multi-tenant.md 10.4). The ones people already have go on working:
// it is asked of a password when somebody writes it, in Configuración or in the users of a space. The two
// of the .env only get a warning as the API starts (`checkEnv`).

/** Characters a new password needs at least. */
export const MIN_PASSWORD_LENGTH = 10;

export const SHORT_PASSWORD = { message: `La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres` };
export const COMMON_PASSWORD_MESSAGE = 'Esa contraseña es de las más usadas y se adivina enseguida. Elige otra.';
export const USERNAME_PASSWORD_MESSAGE = 'La contraseña no puede ser igual al nombre de usuario. Elige otra.';

/**
 * The passwords everybody tries first, in lowercase, one per line: the ones of `MIN_PASSWORD_LENGTH`
 * characters or more, as a shorter one is refused anyway. It comes with the API, next to its code or its
 * build, and nothing is asked of any other server.
 */
const COMMON_PASSWORDS_FILE = join(__dirname, '..', '..', 'assets', 'common-passwords.txt');

let common: ReadonlySet<string> | undefined;

/** Whether `password` is one of the most used ones, in any case. The list is read once, the first time. */
export function isCommonPassword(password: string): boolean {
  common ??= new Set(readFileSync(COMMON_PASSWORDS_FILE, 'utf8').split(/\r?\n/).filter(Boolean));
  return common.has(password.toLowerCase());
}

/**
 * Why `password` cannot be the new password of `username`, or null when it can. Without the username,
 * when it is not known yet, only what does not depend on it. Its length is for who calls: in a request,
 * the DTO says it (`SHORT_PASSWORD`).
 */
export function weakPassword(password: string, username?: string): string | null {
  // As the usernames are stored and compared: a capital letter or a space more does not make it another one.
  if (username !== undefined && loginName(password) === loginName(username)) return USERNAME_PASSWORD_MESSAGE;
  return isCommonPassword(password) ? COMMON_PASSWORD_MESSAGE : null;
}

/** The 400 of a new password that is easy to guess (`weakPassword`). */
export function refuseWeakPassword(password: string, username?: string): void {
  const reason = weakPassword(password, username);
  if (reason) throw new BadRequestException(reason);
}
