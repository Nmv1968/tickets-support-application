import { signal } from '@angular/core';
import type { AdminSpace } from '../../core/admin-api';
import { adminSpace } from '../../testing/admin';
import { newSpace, slugOf } from './new-space';

describe('slugOf', () => {
  it('proposes what the API takes: lower case, no accents, dashes between the words, 40 characters at most', () => {
    const cases: [string, string][] = [
      ['Equipo Norte', 'equipo-norte'],
      ['  Equipo Ñandú (Sur) ', 'equipo-nandu-sur'],
      ['Taller 2 / Guayaquil', 'taller-2-guayaquil'],
      ['', ''],
      ['¿?', ''],
      [`${'a'.repeat(39)} b`, 'a'.repeat(39)],
      ['a'.repeat(60), 'a'.repeat(40)],
    ];
    for (const [name, slug] of cases) expect(slugOf(name)).withContext(name).toBe(slug);
  });
});

// What a person sees of it is in the specs of the pages that have its fields.
describe('newSpace', () => {
  const spaces = signal<AdminSpace[] | undefined>([adminSpace('norte'), adminSpace('sur', { deleting: true })]);

  it('starts with what is proposed, whose slug goes with that name and no other', () => {
    const space = newSpace(spaces, { name: 'Equipo Centro', slug: 'centro-2' });
    expect([space.name(), space.slug()]).toEqual(['Equipo Centro', 'centro-2']);
    space.name.set('Equipo Oeste');
    expect(space.slug()).toBe('equipo-oeste');
    space.typedSlug.set('oeste');
    space.name.set('Equipo Centro');
    expect(space.slug()).toBe('oeste');
    expect(space.check()).toBeNull();
  });

  it('says nothing until it is checked, then what is wrong, the name first, and forgets it once it is cleared', () => {
    const space = newSpace(spaces);
    expect(space.problems()).toEqual({});
    expect(space.check()).toEqual({ field: 'space-name', message: 'Escribe el nombre del espacio.' });

    // The name of a space being deleted is free already, and its slug is not.
    space.name.set(adminSpace('sur').name);
    space.typedSlug.set('sur');
    expect(space.check()).toEqual({ field: 'space-slug', message: 'Ya existe un espacio con ese identificador.' });

    space.clear();
    expect([space.name(), space.slug(), space.problems()]).toEqual(['', '', {}]);
  });
});
