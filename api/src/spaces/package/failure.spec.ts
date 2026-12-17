import { ConflictException } from '@nestjs/common';
import { failureText, isTold } from './failure';
import { PackageError } from './package-format';

describe('what is told of a failure', () => {
  it('is the text of what was written for who asked', () => {
    for (const error of [new PackageError('El paquete está dañado.'), new ConflictException('Ya hay otra.')]) {
      expect([failureText(error, 'otro'), isTold(error)]).toEqual([error.message, true]);
    }
  });

  it('is what to do with a refusal of the system, which goes to the log too', () => {
    const refused = (code: string) => Object.assign(new Error(`${code}: /data/uploads/algo`), { code });
    expect(failureText(refused('EACCES'), 'otro')).toContain('no tiene permiso');
    expect(failureText(refused('ENOSPC'), 'otro')).toContain('El disco del servidor se llenó');
    expect(isTold(refused('EACCES'))).toBe(false);
  });

  it('is nothing of any other', () => {
    for (const error of [new Error('relation "Ticket"'), Object.assign(new Error('x'), { code: 'P2002' }), undefined, 'texto']) expect(failureText(error, 'No se pudo.')).toBe('No se pudo.');
  });
});
