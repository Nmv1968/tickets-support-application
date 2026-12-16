import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { COMMON_PASSWORD_MESSAGE, MIN_PASSWORD_LENGTH, SHORT_PASSWORD, USERNAME_PASSWORD_MESSAGE, isCommonPassword, refuseWeakPassword, weakPassword } from './passwords';

describe('what a new password has to be', () => {
  it('has ten characters or more', () => {
    expect(MIN_PASSWORD_LENGTH).toBe(10);
    expect(SHORT_PASSWORD.message).toBe('La contraseña debe tener al menos 10 caracteres');
  });

  it.each(['password123', 'Password123', 'CONTRASEÑA123', 'contraseña2026', '1234567890', 'qwertyuiop', 'bienvenido1', 'administrador'])(
    'is none of the most used ones: %s',
    (password) => {
      expect(isCommonPassword(password)).toBe(true);
      expect(weakPassword(password, 'ana')).toBe(COMMON_PASSWORD_MESSAGE);
    },
  );

  it.each(['tres-patos-cruzan', 'mi gato se llama Óscar 7', 'xk29-QpTz-81', ''])('is any other: %s', (password) => {
    expect(weakPassword(password, 'ana')).toBeNull();
  });

  it('is not the username, however it is typed, and may have it inside', () => {
    expect(weakPassword(' Ana.Torres.G ', 'ana.torres.g')).toBe(USERNAME_PASSWORD_MESSAGE);
    expect(weakPassword('ana.torres.g y su perro', 'ana.torres.g')).toBeNull();
    // Whoever does not know the username yet asks only for the rest.
    expect(weakPassword('ana.torres.g')).toBeNull();
  });

  it('is refused with a 400 that says why', () => {
    expect(() => refuseWeakPassword('password123', 'ana')).toThrow(new BadRequestException(COMMON_PASSWORD_MESSAGE));
    expect(() => refuseWeakPassword('tres-patos-cruzan', 'ana')).not.toThrow();
  });
});

// Compared in lowercase: an entry that is not, or too short to be accepted at all, would be there for nothing.
describe('the list of the most used passwords', () => {
  const entries = readFileSync(join(__dirname, '..', '..', 'assets', 'common-passwords.txt'), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean);

  it('has a few thousand, each one once, in lowercase, in order and as long as a password has to be', () => {
    expect(entries.length).toBeGreaterThan(3000);
    expect(entries.filter((entry) => entry !== entry.toLowerCase().trim() || entry.length < MIN_PASSWORD_LENGTH)).toEqual([]);
    expect(entries).toEqual([...new Set(entries)].sort());
  });
});
