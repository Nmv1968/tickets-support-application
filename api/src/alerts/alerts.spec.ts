import { ALERT_SCOPES, SPACE_KINDS, alertText } from './alerts';
import type { AlertDetails, AlertKind } from './alerts';

const SPACE = { id: 2, slug: 'equipo-norte', name: 'Equipo Norte' };
const say = <Kind extends AlertKind>(kind: Kind, details: AlertDetails[Kind], actor: string | null = 'ana') =>
  alertText({ kind, details, actorUserId: actor === null ? null : 7, actorUsername: actor, space: SPACE });

describe('alertText', () => {
  it('says each kind in Spanish', () => {
    expect(say('login.user_failures', { failures: 10, minutes: 15, username: 'beto' }, null)).toBe('10 ingresos fallidos en 15 minutos con el usuario «beto».');
    expect(say('login.address_failures', { failures: 20, minutes: 15, address: '203.0.113.9' }, null)).toBe(
      '20 ingresos fallidos en 15 minutos desde la dirección 203.0.113.9.',
    );
    const many = { failures: 10, minutes: 15, count: 22 };
    expect(say('login.many_failures', { ...many, of: 'addresses' }, null)).toBe(
      '22 direcciones con al menos 10 ingresos fallidos en 15 minutos cada una: puede ser un ataque. Solo las primeras tienen su propia alerta.',
    );
    expect(say('login.many_failures', { ...many, of: 'users' }, null)).toBe(
      '22 usuarios con al menos 10 ingresos fallidos en 15 minutos cada uno: puede ser un ataque. Solo los primeros tienen su propia alerta.',
    );
    expect(say('login.many_failures', { ...many, of: 'unknownUsers' }, null)).toContain('22 nombres de usuario que no existen con al menos');
    expect(say('space.entered', {})).toBe('«ana» entró como superadmin al espacio «Equipo Norte», del que no es miembro.');
    expect(say('superadmin.granted', { username: 'beto' })).toBe('«ana» hizo superadmin a «beto».');
    expect(say('superadmin.granted', { username: 'beto' }, null)).toBe('El servidor hizo superadmin a «beto».');
    expect(say('superadmin.revoked', { username: 'beto' })).toBe('«ana» le quitó el superadmin a «beto».');
    expect(say('space.suspended', SPACE)).toBe('«ana» suspendió el espacio «Equipo Norte».');
    expect(say('space.deleted', { ...SPACE, members: 4, cases: 1 })).toBe('«ana» eliminó el espacio «Equipo Norte», con 4 miembros y 1 caso.');
    expect(say('space.exported', { ...SPACE, cases: 12, passwords: false })).toBe('«ana» exportó una copia completa de los datos de «Equipo Norte», con 12 casos.');
    expect(say('space.exported', { ...SPACE, cases: 1, passwords: true }, null)).toBe(
      'El servidor exportó una copia completa de los datos de «Equipo Norte», con 1 caso y las contraseñas de sus usuarios.',
    );
  });

  it('says one of a thing as one', () => {
    expect(say('login.user_failures', { failures: 1, minutes: 1, username: 'beto' }, null)).toBe('1 ingreso fallido en 1 minuto con el usuario «beto».');
  });

  it('never says a name nobody has, only how long it was', () => {
    expect(say('login.user_failures', { failures: 10, minutes: 15, usernameLength: 8 }, null)).toBe(
      '10 ingresos fallidos en 15 minutos con un usuario que no existe (de 8 caracteres).',
    );
  });

  it('names one of a later version by its kind', () => {
    for (const kind of ['space.teleported', 'toString']) {
      expect(alertText({ kind, details: null, actorUserId: null, actorUsername: null, space: null })).toBe(`Aviso «${kind}».`);
    }
  });
});

describe('ALERT_SCOPES', () => {
  it('leaves in the space alone only the entries of a superadmin: the rest have one for the installation', () => {
    expect(SPACE_KINDS).toEqual(['space.entered']);
    expect(ALERT_SCOPES['space.deleted']).toBe('global');
  });
});
