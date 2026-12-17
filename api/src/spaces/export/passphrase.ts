import { BadRequestException } from '@nestjs/common';
import { MIN_PASSWORD_LENGTH, weakPassword } from '../../users/passwords';

/** The longest passphrase there may be: what is derived from it costs the same for any, but nobody writes more. */
export const MAX_PASSPHRASE_LENGTH = 200;

/**
 * The 400 of a passphrase somebody could guess: the rules of a new password (`users/passwords.ts`), for the
 * package may end up anywhere, and who has it may try as many as they want. Only for a new package: one that
 * exists is opened with the one it has.
 */
export function refuseWeakPassphrase(passphrase: string): void {
  if (passphrase.trim().length < MIN_PASSWORD_LENGTH) throw new BadRequestException(`La frase de paso debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
  if (passphrase.length > MAX_PASSPHRASE_LENGTH) throw new BadRequestException(`La frase de paso puede tener hasta ${MAX_PASSPHRASE_LENGTH} caracteres.`);
  if (weakPassword(passphrase)) throw new BadRequestException('Esa frase de paso es de las contraseñas más usadas y se adivina enseguida. Elige otra.');
}
