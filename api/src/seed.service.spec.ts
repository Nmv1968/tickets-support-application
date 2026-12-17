import { Logger } from '@nestjs/common';
import { compareSync, hashSync } from 'bcryptjs';
import { fakeAudit } from './common/testing';
import { ENV_ASSISTANT_SETTING, IN_USE_SETTING, SeedService } from './seed.service';
import { WORKING_SUPERADMIN } from './users/admins';
import { DEFAULT_SPACE_SETTING } from './spaces/default-space';
import { spaceContext } from './spaces/space-context';
import type { SpaceProvisioner } from './spaces/space-provisioner';
import { ADMINS_LOCK } from './users/admins';
import { fakeAccounts } from './users/testing';
import type { AccountRow } from './users/testing';

/** The default space of the installation: space 3, which is not the first one. */
const DEFAULT_SPACE = 3;

/** A responsible of the default space, and the user it is linked to. */
interface Responsible {
  id: number;
  name: string;
  userId: number | null;
}

/** A notice of the bell of `userId` in the default space, read or not. */
interface HeldNotice {
  id: number;
  userId: number;
  readAt: Date | null;
}

/**
 * The seed over the accounts `rows`, whose memberships are of the default space. `spaces` records what
 * it asks of the spaces, which have tests of their own (space-provisioner.spec.ts). The space has the
 * responsibles and the notices a test puts in `responsibles` and `notices`, none unless it does; a step
 * that fails puts them back as they were, and its writes go to `calls` too.
 */
function setup(rows: AccountRow[], defaultSpace: number | null = DEFAULT_SPACE) {
  const accounts = fakeAccounts(rows, DEFAULT_SPACE);
  /** The settings of the installation. Read them after a start: what it keeps of the assistant is one. */
  const settings = new Map<string, number>(defaultSpace === null ? [] : [[DEFAULT_SPACE_SETTING, defaultSpace]]);
  const writes: string[] = [];
  const responsibles: Responsible[] = [];
  const notices: HeldNotice[] = [];
  const say = (call: string): void => void accounts.calls.push(spaceContext.getStore()?.tx ? call : `${call} (outside a transaction)`);
  const username = (id: number | null): string | undefined => accounts.stored().users.find((user) => user.id === id)?.username;
  const run = accounts.db.tenantTransaction.getMockImplementation()!;
  accounts.db.tenantTransaction.mockImplementation(async (work, options) => {
    const before = { responsibles: responsibles.map((row) => ({ ...row })), notices: [...notices] };
    try {
      return await run(work, options);
    } catch (error) {
      responsibles.splice(0, responsibles.length, ...before.responsibles);
      notices.splice(0, notices.length, ...before.notices);
      throw error;
    }
  });
  // The one of a user: one at most, as the index of the space keeps it.
  const assignee = {
    findFirst: jest.fn(({ where }: { where: { userId: number } }) => Promise.resolve(responsibles.find(({ userId }) => userId === where.userId) ?? null)),
    update: jest.fn(({ where, data }: { where: { id: number; spaceId: number }; data: { userId: null } }) => {
      const row = responsibles.find(({ id }) => id === where.id && where.spaceId === DEFAULT_SPACE);
      if (!row) return Promise.reject(new Error(`No responsible ${where.id} in the space ${where.spaceId}`));
      say(`unlink responsible ${row.name} from ${username(row.userId)}`);
      Object.assign(row, data);
      return Promise.resolve({ ...row });
    }),
  };
  const prisma = Object.assign(accounts.db.client, {
    assignee,
    // The unread ones of a user.
    notice: {
      deleteMany: jest.fn(({ where }: { where: { userId: number; readAt: null } }) => {
        expect(where.readAt).toBeNull();
        const kept = notices.filter(({ userId, readAt }) => userId !== where.userId || readAt !== null);
        say(`delete the unread notices of ${username(where.userId)}`);
        const count = notices.length - kept.length;
        notices.splice(0, notices.length, ...kept);
        return Promise.resolve({ count });
      }),
    },
    instanceSetting: {
      findUnique: ({ where: { key } }: { where: { key: string } }) => Promise.resolve(settings.has(key) ? { value: settings.get(key) } : null),
      upsert: ({ where: { key }, update }: { where: { key: string }; update: { value: number } }) => {
        writes.push(key);
        return Promise.resolve(settings.set(key, update.value));
      },
    },
    space: {
      findFirst: ({ where }: { where: { id: number } }) => Promise.resolve(where.id === defaultSpace ? { id: defaultSpace } : null),
      // The only one: where the assistant stays when there are more is in database/space-purge.db-spec.ts.
      findMany: () => Promise.resolve([]),
    },
  });
  const spaces = { provisionAll: jest.fn().mockResolvedValue(undefined), provision: jest.fn().mockResolvedValue(undefined) };
  const audit = fakeAudit();
  const seed = new SeedService(prisma, accounts.events, spaces as unknown as SpaceProvisioner, audit.service);
  return { ...accounts, spaces, audit, settings, writes, responsibles, notices, assignee, start: () => seed.onApplicationBootstrap() };
}

const saved = { ...process.env };
let log: jest.SpyInstance;
let warn: jest.SpyInstance;
let error: jest.SpyInstance;
beforeEach(() => {
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = 'clave-admin';
  process.env.ADMIN_NAME = 'Administradora';
  process.env.MCP_USERNAME = 'claude';
  process.env.MCP_PASSWORD = 'clave-asistente';
  delete process.env.MCP_NAME;
  log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  process.env = { ...saved };
  jest.restoreAllMocks();
});

/** The row the audit keeps of what the start-up does with the user `id`: of the whole installation, by the API itself. */
const byTheSystem = (action: string, id: number, details: object) => ({
  action,
  actor: { id: null, username: 'system' },
  target: { type: 'user', id },
  details,
  spaceId: null,
});

/** The superadmin of an installation that needs nothing. */
const JEFA: AccountRow = { username: 'jefa', passwordHash: 'x', role: 'ADMIN', isSuperadmin: true };
/** Its assistant, as the seed leaves it. */
const CLAUDE: AccountRow = { username: 'claude', name: 'Claude', passwordHash: hashSync('clave-asistente', 4), isAssistant: true, tokenVersion: 3 };

describe('the first start', () => {
  it('makes the first user a superadmin and administrator, and the assistant an agent', async () => {
    const { user, member, ended, audit, start } = setup([]);

    await start();

    expect(user('admin')).toMatchObject({ name: 'Administradora', active: true, isSuperadmin: true, isAssistant: false, tokenVersion: 0 });
    expect(compareSync('clave-admin', user('admin')!.passwordHash!)).toBe(true);
    expect(member('admin')).toEqual({ role: 'Administrador', active: true, removedAt: null });
    expect(user('claude')).toMatchObject({ name: 'Claude', active: true, isSuperadmin: false, isAssistant: true, tokenVersion: 0 });
    expect(compareSync('clave-asistente', user('claude')!.passwordHash!)).toBe(true);
    expect(member('claude')).toEqual({ role: 'Agente', active: true, removedAt: null });
    expect(log).toHaveBeenCalledWith('Usuario inicial "admin" creado como superadministrador, con la contraseña de ADMIN_PASSWORD.');
    // Nobody had a session.
    expect(ended).toEqual([]);
    expect(audit.events).toEqual([byTheSystem('seed.superadmin_restored', user('admin')!.id, { username: 'admin', how: 'created' })]);
  });

  // Outside any request: each user and their membership in a transaction of the default space, under
  // the lock of its administrators (docs/multi-tenant.md 3.1 and 3.3).
  it('writes each user with their membership in one transaction of the default space', async () => {
    const { db, calls, start } = setup([]);
    const spacesOf: (number | null | undefined)[] = [];
    const run = db.tenantTransaction.getMockImplementation()!;
    db.tenantTransaction.mockImplementation((work, options) => {
      spacesOf.push(spaceContext.getStore()?.spaceId);
      return run(work, options);
    });

    await start();

    const lock = `lock ${ADMINS_LOCK} ${DEFAULT_SPACE}`;
    expect(calls).toEqual([lock, 'create user claude', 'create membership of claude', lock, 'create user admin', 'create membership of admin']);
    expect(spacesOf).toEqual([DEFAULT_SPACE, DEFAULT_SPACE]);
  });

  it('makes no assistant without MCP_PASSWORD, and names the rest by default', async () => {
    delete process.env.MCP_PASSWORD;
    delete process.env.ADMIN_NAME;
    delete process.env.ADMIN_USERNAME;
    const { user, start } = setup([]);

    await start();

    expect(user('claude')).toBeUndefined();
    expect(user('admin')?.name).toBe('Administrador');
  });

  it('leaves a later start nothing to write', async () => {
    const { stored, ended, audit, user, settings, writes, start } = setup([]);
    await start();
    expect(settings.get(ENV_ASSISTANT_SETTING)).toBe(user('claude')!.id);
    const before = stored();
    const rows = audit.events.length;
    writes.length = 0;

    await start();

    expect([stored(), writes]).toEqual([before, []]);
    expect(ended).toEqual([]);
    expect(audit.events).toHaveLength(rows);
    expect(warn).not.toHaveBeenCalled();
  });
});

// The table of docs/multi-tenant.md 6.1. The first start after the update from v1 finds no superadmin:
// the migration marks nobody.
describe('the superadmin', () => {
  it('is not looked for while one can log in, whatever the user of ADMIN_USERNAME is', async () => {
    const { stored, start } = setup([JEFA, { username: 'admin', passwordHash: 'y' }, CLAUDE]);
    const before = stored();

    await start();

    expect(stored()).toEqual(before);
    expect(warn).not.toHaveBeenCalled();
  });

  // The console is of who installs: a superadmin needs no membership.
  it('counts as one without a membership of the default space', async () => {
    const { stored, start } = setup([{ ...JEFA, role: null, otherSpaces: 1 }, CLAUDE]);
    const before = stored();

    await start();

    expect(stored()).toEqual(before);
  });

  it('is the administrator of ADMIN_USERNAME after the update from v1: marked, with the sessions open, and without ADMIN_PASSWORD', async () => {
    delete process.env.ADMIN_PASSWORD;
    const { user, member, ended, audit, start } = setup([
      { username: 'admin', name: 'Ana', passwordHash: 'la-suya', role: 'ADMIN', tokenVersion: 4 },
      { username: 'jefa', passwordHash: 'x', role: 'ADMIN' },
      CLAUDE,
    ]);

    await start();

    expect(user('admin')).toMatchObject({ name: 'Ana', passwordHash: 'la-suya', isSuperadmin: true, tokenVersion: 4 });
    expect(member('admin')?.role).toBe('Administrador');
    expect(user('jefa')?.isSuperadmin).toBe(false);
    expect(ended).toEqual([]);
    expect(log).toHaveBeenCalledWith('El usuario "admin" de ADMIN_USERNAME es ahora superadministrador.');
    expect(audit.events).toEqual([byTheSystem('seed.superadmin_restored', user('admin')!.id, { username: 'admin', how: 'marked' })]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('is found by the name the login finds it by', async () => {
    process.env.ADMIN_USERNAME = ' Admin ';
    const { user, start } = setup([{ username: 'admin', passwordHash: 'x', role: 'ADMIN' }]);

    await start();

    expect(user('admin')?.isSuperadmin).toBe(true);
  });

  it('is made when nobody has the username, although the team has other administrators', async () => {
    const { user, member, start } = setup([{ username: 'jefa', passwordHash: 'x', role: 'ADMIN' }, CLAUDE]);

    await start();

    expect(user('admin')).toMatchObject({ isSuperadmin: true, active: true });
    expect(member('admin')?.role).toBe('Administrador');
    expect(user('jefa')?.isSuperadmin).toBe(false);
  });

  // While there is none, whoever administers the team may take the account of ADMIN_USERNAME, and the next start
  // makes it a superadmin: the superadmins are told (AlertService). Of the first start there is nothing to tell.
  describe('is told of when another start than the first one makes it', () => {
    const jefa: AccountRow = { username: 'jefa', passwordHash: 'x', role: 'ADMIN' };
    const agent: AccountRow = { username: 'admin', passwordHash: 'y', role: 'AGENT' };

    it.each([
      ['marked', 'jefa'],
      ['created', 'nueva'],
    ])('as %s, after an update that found nobody', async (how, username) => {
      const { user, audit, settings, start } = setup([jefa, agent, CLAUDE]);
      await start();
      expect([audit.events, settings.has(IN_USE_SETTING)]).toEqual([[], true]);

      // As the log asks for: another ADMIN_USERNAME.
      process.env.ADMIN_USERNAME = username;
      await start();

      expect(audit.events).toEqual([byTheSystem('seed.superadmin_restored', user(username)!.id, { username, how, inUse: true })]);
    });

    it('as one opened again, which lost the access it had', async () => {
      const { audit, settings, start } = setup([{ ...agent, role: 'ADMIN', active: false, isSuperadmin: true }, CLAUDE]);
      settings.set(IN_USE_SETTING, 1);

      await start();

      expect(audit.events).toMatchObject([{ details: { username: 'admin', how: 'restored', inUse: true } }]);
    });

    it('and not while the installation has nobody yet: without ADMIN_PASSWORD, the start that has it is the first one', async () => {
      delete process.env.ADMIN_PASSWORD;
      const { user, audit, settings, start } = setup([]);
      await start();
      expect(settings.has(IN_USE_SETTING)).toBe(false);

      process.env.ADMIN_PASSWORD = 'clave-admin';
      await start();

      expect(audit.events).toEqual([byTheSystem('seed.superadmin_restored', user('admin')!.id, { username: 'admin', how: 'created' })]);
      expect(settings.has(IN_USE_SETTING)).toBe(true);
    });
  });

  // Nobody opens again an account that an administrator closed.
  it.each([
    ['deactivated by the team', { role: 'ADMIN', passwordHash: 'x', member: { active: false } }],
    ['deactivated in v1', { role: 'ADMIN', passwordHash: 'x', active: false, member: { active: false } }],
    ['an agent', { role: 'AGENT', passwordHash: 'x' }],
    ['an administrator without a password', { role: 'ADMIN', passwordHash: null }],
    ['out of the space', { role: 'ADMIN', passwordHash: 'x', member: { removedAt: new Date('2026-12-01T10:00:00Z') } }],
    ['in no space', { role: null, passwordHash: 'x' }],
    ['a superadmin who was deactivated', { role: 'ADMIN', passwordHash: 'x', active: false, isSuperadmin: true }],
  ] as [string, Partial<AccountRow>][])(
    'is nobody while ADMIN_USERNAME is %s and another administrator can log in: a warning, and the team goes on',
    async (_case, admin) => {
      const { stored, ended, audit, start } = setup([{ username: 'jefa', passwordHash: 'x', role: 'ADMIN' }, { username: 'admin', ...admin }, CLAUDE]);
      const before = stored();

      await start();

      expect(stored()).toEqual(before);
      expect(ended).toEqual([]);
      expect(audit.events).toEqual([]);
      expect(warn.mock.calls).toEqual([
        [
          'Ningún superadministrador puede iniciar sesión. El usuario "admin" de ADMIN_USERNAME no es un administrador activo con contraseña, ' +
            'y no se toca porque queda otro que sí lo es: el equipo sigue igual, pero la instalación queda sin superadministrador. ' +
            'Pon en ADMIN_USERNAME un administrador activo y reinicia el API.',
        ],
      ]);
    },
  );

  // As v1 did: somebody has to be able to administer.
  it.each([
    ['deactivated', { role: 'ADMIN', active: false, member: { active: false } }],
    ['an agent', { role: 'AGENT' }],
    ['out of the space', { role: 'AGENT', member: { active: false, removedAt: new Date('2026-12-01T10:00:00Z') } }],
    ['in no space', { role: null }],
    ['a superadmin who was deactivated', { role: 'ADMIN', active: false, isSuperadmin: true }],
    ['a superadmin of other spaces who was deactivated', { role: 'AGENT', active: false, isSuperadmin: true, otherSpaces: 1 }],
  ] as [string, Partial<AccountRow>][])('is ADMIN_USERNAME, with the password it has, when it is %s and no administrator is left', async (_case, admin) => {
    const { user, member, ended, audit, start } = setup([
      { username: 'jefa', passwordHash: 'x', role: 'ADMIN', member: { active: false } },
      { username: 'admin', name: 'Ana', passwordHash: 'la-suya', tokenVersion: 2, ...admin },
      CLAUDE,
    ]);

    await start();

    expect(user('admin')).toMatchObject({ name: 'Ana', passwordHash: 'la-suya', active: true, isSuperadmin: true, tokenVersion: 3 });
    expect(member('admin')).toEqual({ role: 'Administrador', active: true, removedAt: null });
    expect(member('jefa')).toMatchObject({ active: false });
    expect(ended).toEqual(['admin 3']);
    expect(log).toHaveBeenCalledWith('No quedaba ningún administrador: el usuario "admin" vuelve a serlo, como superadministrador y con su contraseña de siempre.');
    expect(audit.events).toEqual([byTheSystem('seed.superadmin_restored', user('admin')!.id, { username: 'admin', how: 'restored' })]);
  });

  it('gets the password of ADMIN_PASSWORD when it had none', async () => {
    const { user, ended, start } = setup([{ username: 'admin', passwordHash: null, active: false, tokenVersion: 1 }, CLAUDE]);

    await start();

    expect(user('admin')).toMatchObject({ name: 'Administradora', active: true, isSuperadmin: true, tokenVersion: 2 });
    expect(compareSync('clave-admin', user('admin')!.passwordHash!)).toBe(true);
    expect(ended).toEqual(['admin 2']);
    expect(log).toHaveBeenCalledWith(
      'No quedaba ningún administrador: el usuario "admin" vuelve a serlo, como superadministrador y con la contraseña de ADMIN_PASSWORD.',
    );
  });

  // Whoever manages the other space could have made the user with that name, and knows its password.
  it.each([
    ['an administrator of the default space', { role: 'ADMIN', passwordHash: 'x' }],
    ['an agent, with no administrator left', { role: 'AGENT', passwordHash: 'x' }],
    ['not in the default space', { role: null, passwordHash: 'x' }],
  ] as [string, Partial<AccountRow>][])('is never somebody with a membership in another space: %s', async (_case, admin) => {
    const { stored, ended, start } = setup([{ username: 'admin', otherSpaces: 1, ...admin }, CLAUDE]);
    const before = stored();

    await start();

    expect(stored()).toEqual(before);
    expect(ended).toEqual([]);
    expect(error.mock.calls).toEqual([
      [
        'El usuario "admin" de ADMIN_USERNAME pertenece a otro espacio y no se toca: la instalación queda sin superadministrador. ' +
          'Pon en ADMIN_USERNAME un administrador que solo esté en el espacio por defecto, o un nombre que no use nadie, y reinicia el API.',
      ],
    ]);
  });

  describe('without ADMIN_PASSWORD', () => {
    beforeEach(() => delete process.env.ADMIN_PASSWORD);

    it.each([
      ['nobody has the username', []],
      ['its user has no password either', [{ username: 'admin', passwordHash: null, role: 'ADMIN' }]],
    ] as [string, AccountRow[]][])('is not made when %s, and nobody can administer: a warning', async (_case, rows) => {
      const { stored, start } = setup([...rows, CLAUDE]);
      const before = stored();

      await start();

      expect(stored()).toEqual(before);
      expect(warn.mock.calls).toEqual([['No hay ningún administrador que pueda iniciar sesión y ADMIN_PASSWORD no está definido: nadie puede administrar el sistema.']]);
    });

    it('is not made either for a team that has its administrator: the warning says so', async () => {
      const { stored, start } = setup([{ username: 'jefa', passwordHash: 'x', role: 'ADMIN' }, CLAUDE]);
      const before = stored();

      await start();

      expect(stored()).toEqual(before);
      expect(warn.mock.calls).toEqual([
        [
          'Ningún superadministrador puede iniciar sesión, y ADMIN_PASSWORD no está definido para crear el usuario "admin" de ADMIN_USERNAME: ' +
            'el equipo sigue igual, pero la instalación queda sin superadministrador.',
        ],
      ]);
    });
  });
});

describe('the assistant', () => {
  // The migration marks nobody as the assistant, and v1 already kept its role and its password.
  it('is marked on the first start after the update, and its sessions go on', async () => {
    const { user, member, ended, audit, start } = setup([JEFA, { ...CLAUDE, isAssistant: false }]);

    await start();

    expect(user('claude')).toMatchObject({ isAssistant: true, isSuperadmin: false, tokenVersion: 3 });
    expect(member('claude')?.role).toBe('Agente');
    expect(ended).toEqual([]);
    expect(audit.events).toEqual([]);
  });

  it('is an agent again on every start, whatever it was made in the app, and never a superadmin', async () => {
    for (const made of [{ role: 'ADMIN' }, { role: 'CUSTOM' }, { isSuperadmin: true }] as Partial<AccountRow>[]) {
      const { user, member, ended, audit, start } = setup([JEFA, { ...CLAUDE, name: 'Asistente', ...made }]);

      await start();

      expect(user('claude')).toMatchObject({ name: 'Asistente', isSuperadmin: false, isAssistant: true, tokenVersion: 4 });
      expect(member('claude')?.role).toBe('Agente');
      expect(ended).toEqual(['claude 4']);
      const details = { username: 'claude', passwordReset: false, madeAgent: true, adopted: false };
      expect(audit.events).toEqual([
        byTheSystem('seed.assistant_reset', user('claude')!.id, details),
        // With the event of who loses it, as from the console: the superadmins are told of it.
        ...(made.isSuperadmin ? [byTheSystem('superadmin.revoked', user('claude')!.id, { username: 'claude' })] : []),
      ]);
    }
  });

  // Name and active state are the team's; the password is the one of the .env.
  it('takes the password of MCP_PASSWORD, and keeps its name and its state', async () => {
    const { user, member, ended, audit, start } = setup([JEFA, { ...CLAUDE, name: 'Asistente', passwordHash: hashSync('la-de-antes', 4), member: { active: false } }]);

    await start();

    expect(user('claude')).toMatchObject({ name: 'Asistente', tokenVersion: 4 });
    expect(compareSync('clave-asistente', user('claude')!.passwordHash!)).toBe(true);
    expect(member('claude')).toEqual({ role: 'Agente', active: false, removedAt: null });
    expect(ended).toEqual(['claude 4']);
    expect(audit.events).toMatchObject([{ action: 'seed.assistant_reset', details: { passwordReset: true, madeAgent: false, adopted: false } }]);
  });

  // The MCP server would log in again after every restart of the API, for nothing.
  it('is not written when its password and its role are already the ones', async () => {
    const { calls, stored, start } = setup([JEFA, CLAUDE]);
    const before = stored();

    await start();

    expect(calls.filter((call) => !call.startsWith('lock'))).toEqual([]);
    expect(stored()).toEqual(before);
  });

  it('gets its membership of the default space when it has none, with its sessions open', async () => {
    const { user, member, ended, start } = setup([JEFA, { ...CLAUDE, role: null }]);

    await start();

    expect(member('claude')).toEqual({ role: 'Agente', active: true, removedAt: null });
    expect(user('claude')?.tokenVersion).toBe(3);
    expect(ended).toEqual([]);
  });

  // The .env still asks for one. Deactivated is another thing: that an administrator does, and it stays.
  it('is back in the default space when it was taken out of it, and of no other', async () => {
    const { user, member, ended, start } = setup([JEFA, { ...CLAUDE, member: { active: false, removedAt: new Date(0) } }]);

    await start();

    expect(member('claude')).toEqual({ role: 'Agente', active: true, removedAt: null });
    expect(user('claude')?.tokenVersion).toBe(3);
    expect(ended).toEqual([]);
  });

  // Nobody is there to change it: its sessions would do nothing, on every start.
  it('never has a password to change, also when it was a person the console gave one', async () => {
    for (const given of [{}, { isAssistant: false }]) {
      const { user, start } = setup([JEFA, { ...CLAUDE, ...given, mustChangePassword: true }]);

      await start();

      expect(user('claude')).toMatchObject({ isAssistant: true, mustChangePassword: false });
    }
  });

  it('is never made of somebody with a membership in another space, unless it was it already', async () => {
    const { stored, start } = setup([JEFA, { ...CLAUDE, isAssistant: false, passwordHash: 'la-suya', otherSpaces: 1 }]);
    const before = stored();

    await start();

    expect(stored()).toEqual(before);
    expect(error.mock.calls).toEqual([
      [
        'El usuario "claude" de MCP_USERNAME pertenece a otro espacio y no se toca: no será el del asistente. ' +
          'Pon en MCP_USERNAME un nombre que no use nadie y reinicia el API.',
      ],
    ]);

    const other = setup([JEFA, { ...CLAUDE, role: 'ADMIN', otherSpaces: 1 }]);
    await other.start();
    expect(other.member('claude')?.role).toBe('Agente');
  });

  // MCP_USERNAME may name the account of a person by mistake: whoever reads the log finds out.
  it('says in the log what it took from a user who was not it', async () => {
    const { user, member, ended, audit, start } = setup([JEFA, { ...CLAUDE, name: 'Persona', isAssistant: false, role: 'ADMIN', passwordHash: 'la-suya' }]);

    await start();

    expect(user('claude')).toMatchObject({ name: 'Persona', isAssistant: true, tokenVersion: 4 });
    expect(compareSync('clave-asistente', user('claude')!.passwordHash!)).toBe(true);
    expect(member('claude')?.role).toBe('Agente');
    expect(ended).toEqual(['claude 4']);
    expect(warn.mock.calls).toEqual([
      [
        'El usuario "claude" de MCP_USERNAME ya existía y ahora es el del asistente: quedó con la contraseña de MCP_PASSWORD, con el rol Agente y sin sus sesiones. ' +
          'Si es la cuenta de una persona, pon en MCP_USERNAME un nombre que no use nadie y reinicia el API; después, devuélvele su contraseña y su rol en Configuración > Usuarios.',
      ],
    ]);

    expect(audit.events).toMatchObject([{ action: 'seed.assistant_reset', details: { passwordReset: true, madeAgent: true, adopted: true } }]);

    // Once it is the assistant, there is nothing to tell apart.
    warn.mockClear();
    await start();
    expect(warn).not.toHaveBeenCalled();
    expect(audit.events).toHaveLength(1);
  });

  // The assistant attends no case, and the API never links a responsible to it (`ASSISTANT_REFUSED`): "Mis casos",
  // `mios` of the MCP server and the bell would be of the responsible of that person.
  it('takes from a user of the team it adopts the responsible they are, and their unread notices, as an edit of that responsible', async () => {
    const { assignee, user, responsibles, notices, audit, calls, start } = setup([JEFA, { ...CLAUDE, name: 'Persona', isAssistant: false, role: 'ADMIN', passwordHash: 'la-suya' }]);
    const [jefa, claude] = [user('jefa')!.id, user('claude')!.id];
    responsibles.push({ id: 9, name: 'Soporte Persona', userId: claude }, { id: 4, name: 'Jefa', userId: jefa });
    notices.push({ id: 1, userId: claude, readAt: null }, { id: 2, userId: claude, readAt: new Date(0) }, { id: 3, userId: jefa, readAt: null });

    await start();

    expect(responsibles).toEqual([
      { id: 9, name: 'Soporte Persona', userId: null },
      { id: 4, name: 'Jefa', userId: jefa },
    ]);
    // The read one stays, as when an edit takes a responsible from its user.
    expect(notices.map(({ id }) => id)).toEqual([2, 3]);
    // In the space, where its administrators read it; and even when nothing else of the account changes (below).
    expect(audit.events).toEqual([
      {
        action: 'catalog.assignee.updated',
        actor: { id: null, username: 'system' },
        target: { type: 'assignee', id: 9 },
        details: { before: { userId: claude, userName: 'Persona' }, after: { userId: null, userName: null } },
        spaceId: DEFAULT_SPACE,
      },
      byTheSystem('seed.assistant_reset', claude, { username: 'claude', passwordReset: true, madeAgent: true, adopted: true }),
    ]);
    // In the transaction of the step, in the order of the locks of every edit: the responsible, then its user, whom
    // nobody links again meanwhile.
    expect(calls.slice(0, 5)).toEqual([
      `lock ${ADMINS_LOCK} ${DEFAULT_SPACE}`,
      `lock 7313 assignee:${DEFAULT_SPACE}:9`,
      `lock 7313 user:${claude}`,
      'delete the unread notices of claude',
      'unlink responsible Soporte Persona from claude',
    ]);
    expect(warn.mock.calls).toEqual([
      [
        'El usuario "claude" de MCP_USERNAME ya existía y ahora es el del asistente: quedó con la contraseña de MCP_PASSWORD, con el rol Agente y sin sus sesiones, ' +
          'y dejó de ser el usuario del responsable «Soporte Persona». Si es la cuenta de una persona, pon en MCP_USERNAME un nombre que no use nadie y reinicia el API; ' +
          'después, devuélvele su contraseña y su rol en Configuración > Usuarios, y su responsable en Configuración > Responsables.',
      ],
    ]);

    // Once it is the assistant, nobody looks for its responsible: the API links none to it.
    assignee.findFirst.mockClear();
    await start();
    expect(assignee.findFirst).not.toHaveBeenCalled();
    expect(audit.events).toHaveLength(2);
  });

  // As the assistant of v1, whose password and role were the ones of the .env: its sessions go on, and only the link goes.
  it('takes the responsible from an account it adopts also when nothing else of it changes, and says only that', async () => {
    const { user, responsibles, notices, ended, audit, start } = setup([JEFA, { ...CLAUDE, isAssistant: false }]);
    const claude = user('claude')!.id;
    responsibles.push({ id: 9, name: 'Claude', userId: claude });
    notices.push({ id: 1, userId: claude, readAt: null });

    await start();

    expect(responsibles).toEqual([{ id: 9, name: 'Claude', userId: null }]);
    expect(notices).toEqual([]);
    expect(user('claude')).toMatchObject({ isAssistant: true, tokenVersion: 3 });
    expect(ended).toEqual([]);
    expect(audit.events).toMatchObject([{ action: 'catalog.assignee.updated', target: { type: 'assignee', id: 9 }, spaceId: DEFAULT_SPACE }]);
    expect(warn.mock.calls).toEqual([
      [
        'El usuario "claude" de MCP_USERNAME ya existía y ahora es el del asistente: dejó de ser el usuario del responsable «Claude». ' +
          'Si es la cuenta de una persona, pon en MCP_USERNAME un nombre que no use nadie y reinicia el API; después, devuélvele su responsable en Configuración > Responsables.',
      ],
    ]);
  });

  // Their unread notices go without a responsible too: the bell of the assistant tells nothing.
  it('takes the unread notices from an account it adopts that is no responsible, and warns of nothing else', async () => {
    const { responsibles, notices, audit, start } = setup([JEFA, { ...CLAUDE, isAssistant: false }]);
    responsibles.push({ id: 4, name: 'Jefa', userId: 1 });
    notices.push({ id: 1, userId: 2, readAt: null }, { id: 2, userId: 1, readAt: null });

    await start();

    expect(responsibles).toEqual([{ id: 4, name: 'Jefa', userId: 1 }]);
    expect(notices.map(({ id }) => id)).toEqual([2]);
    expect(audit.events).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves the responsible its user and the notices their state when the step fails', async () => {
    const { user, responsibles, notices, audit, start } = setup([JEFA, { ...CLAUDE, isAssistant: false, role: 'ADMIN' }]);
    responsibles.push({ id: 9, name: 'Claude', userId: user('claude')!.id });
    notices.push({ id: 1, userId: user('claude')!.id, readAt: null });
    const before = { user: { ...user('claude') }, responsibles: responsibles.map((row) => ({ ...row })), notices: [...notices] };
    audit.record.mockRejectedValueOnce(new Error('the database went away'));

    await start();

    expect({ user: user('claude'), responsibles, notices }).toEqual(before);
    expect(audit.events).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  // Otherwise nobody could give that person their role back: the API refuses another one to the assistant.
  it('is only the user of MCP_USERNAME: whoever was it before is an agent like any other', async () => {
    const persona: AccountRow = { username: 'persona', passwordHash: 'la-suya', isAssistant: true, tokenVersion: 5 };
    const { user, member, ended, settings, start } = setup([JEFA, persona, { ...persona, username: 'ajena', otherSpaces: 1, member: { active: false } }]);
    // As the start before the change left it.
    settings.set(ENV_ASSISTANT_SETTING, user('persona')!.id);

    await start();

    expect(settings.get(ENV_ASSISTANT_SETTING)).toBe(user('claude')!.id);
    expect(user('claude')).toMatchObject({ isAssistant: true });
    expect(user('persona')).toMatchObject({ isAssistant: false, passwordHash: 'la-suya', active: true, tokenVersion: 5 });
    expect(member('persona')).toEqual({ role: 'Agente', active: true, removedAt: null });
    // The assistant of another space is of that space.
    expect(user('ajena')?.isAssistant).toBe(true);
    expect(ended).toEqual([]);
    expect(log.mock.calls).toEqual([
      [
        'El usuario "persona" ya no es el del asistente, que ahora es "claude" (MCP_USERNAME): sigue como Agente, y su rol se puede cambiar en Configuración > Usuarios.',
      ],
    ]);
  });

  // The MCP server of the space works with it, and the console answered its password only once.
  it('takes the place of no assistant made in the console, whatever it was before, and says what to do', async () => {
    const robot: AccountRow = { username: 'asistente-equipo', passwordHash: 'x', isAssistant: true, tokenVersion: 2 };
    for (const claude of [[], [{ ...CLAUDE, role: null }], [{ ...CLAUDE, isAssistant: false }], [{ ...CLAUDE, member: { active: false, removedAt: new Date(0) } }]] as AccountRow[][]) {
      warn.mockClear();
      const { stored, ended, audit, settings, start } = setup([JEFA, robot, ...claude]);
      const before = stored();

      for (let i = 0; i < 2; i++) await start();

      expect([stored(), ended, audit.events, settings.has(ENV_ASSISTANT_SETTING)]).toEqual([before, [], [], false]);
      expect(warn.mock.calls).toEqual(
        Array(2).fill([
          'El espacio «Espacio 3» ya tiene un usuario asistente creado en la consola, "asistente-equipo", y se queda con él: el arranque no prepara ahí el de MCP_USERNAME ("claude"), ' +
            'y un servidor MCP que use el .env de la instalación no puede ingresar. Para que el de MCP_USERNAME tome su lugar, quita el otro en Consola > Asistentes y reinicia el API.',
        ]),
      );
    }

    // Once it cannot log in, its place is free.
    for (const out of [{ active: false }, { member: { active: false } }] as Partial<AccountRow>[]) {
      const { user, start } = setup([JEFA, { ...robot, ...out }]);
      await start();
      expect([user('claude')?.isAssistant, user('asistente-equipo')?.isAssistant]).toEqual([true, false]);
    }
  });

  // Without MCP_PASSWORD the .env names no assistant, and there is nobody to put in its place.
  it('stays the one it was when MCP_PASSWORD is empty, or when the user of MCP_USERNAME cannot be it', async () => {
    const before: AccountRow = { ...CLAUDE, username: 'robot' };
    const taken = setup([JEFA, before, { username: 'claude', passwordHash: 'x', otherSpaces: 1 }]);
    await taken.start();
    expect(taken.user('robot')?.isAssistant).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);

    process.env.MCP_PASSWORD = '';
    const none = setup([JEFA, before]);
    await none.start();
    expect(none.user('robot')?.isAssistant).toBe(true);
    expect(none.user('claude')).toBeUndefined();
  });

  // It was the only administrator: once it is an agent, the first user takes over.
  it('goes before the superadmin: making it an agent may leave nobody who administers', async () => {
    const { user, member, ended, start } = setup([
      { ...CLAUDE, isAssistant: false, role: 'ADMIN' },
      { username: 'admin', passwordHash: 'la-suya', active: false, tokenVersion: 2 },
    ]);

    await start();

    expect(member('claude')?.role).toBe('Agente');
    expect(user('admin')).toMatchObject({ passwordHash: 'la-suya', active: true, isSuperadmin: true });
    expect(member('admin')?.role).toBe('Administrador');
    expect(ended).toEqual(['claude 4', 'admin 3']);
  });
});

// A team that updates has to find its cases, whatever state its users are in.
describe('a step that fails', () => {
  it('is undone and logged, and neither the other step nor the start stops', async () => {
    const { db, user, ended, start } = setup([JEFA, { ...CLAUDE, role: 'ADMIN' }]);
    const before = { ...user('claude') };
    db.user.update.mockRejectedValueOnce(new Error('the database went away'));

    await expect(start()).resolves.toBeUndefined();

    expect(user('claude')).toEqual(before);
    // The streams hear only of what was written.
    expect(ended).toEqual([]);
    expect(error.mock.calls).toEqual([
      [
        'No se pudo preparar el usuario del asistente (MCP_USERNAME) y no se cambió nada: el API arranca igual y lo intenta de nuevo en el próximo arranque.',
        expect.stringContaining('the database went away'),
      ],
    ]);
    // The step of the superadmin looks for one, as on any start.
    expect(db.user.count).toHaveBeenCalledWith({ where: WORKING_SUPERADMIN });
  });

  it('is undone as well when its row of the audit cannot be written, and leaves none', async () => {
    const { audit, user, ended, start } = setup([JEFA, { ...CLAUDE, role: 'ADMIN' }]);
    const before = { ...user('claude') };
    audit.record.mockRejectedValueOnce(new Error('the database went away'));

    await start();

    expect(user('claude')).toEqual(before);
    expect(ended).toEqual([]);
    expect(audit.events).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('leaves the next start to make the user', async () => {
    delete process.env.MCP_PASSWORD;
    const { db, user, start } = setup([]);
    db.membership.create.mockRejectedValueOnce(new Error('the database went away'));

    await start();
    expect(user('admin')).toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      'No se pudo preparar el superadministrador (ADMIN_USERNAME) y no se cambió nada: el API arranca igual y lo intenta de nuevo en el próximo arranque.',
      expect.any(String),
    );

    await start();
    expect(user('admin')?.isSuperadmin).toBe(true);
  });
});

// What a space needs besides its data: its system roles and the hours of the SLA, in every space on
// every start, and the initial modules, in the default space of a new installation only
// (docs/multi-tenant.md 6.1).
describe('SeedService and the spaces', () => {
  beforeEach(() => delete process.env.MCP_PASSWORD);

  // Each user gets a role of the space: one that lacks its roles has them by then.
  it('completes every space on every start, before the users', async () => {
    const { spaces, calls, start } = setup([]);
    spaces.provisionAll.mockImplementation(() => Promise.resolve(void calls.push('every space')));

    await start();
    await start();

    expect(spaces.provisionAll).toHaveBeenCalledTimes(2);
    expect(calls.filter((call) => !call.startsWith('lock'))).toEqual(['every space', 'create user admin', 'create membership of admin', 'every space']);
  });

  // A new installation is one without users when the API starts: its first start. The modules go to
  // the default space, whatever its id.
  it('gives the default space of a new installation the initial modules', async () => {
    const { spaces, user, start } = setup([]);

    await start();

    expect(user('admin')).toBeDefined();
    expect(spaces.provision.mock.calls).toEqual([[DEFAULT_SPACE, { modules: true }]]);
  });

  // Once a user is made, no later start is a new installation: a first start cut short after that
  // must have given the modules already.
  it('gives the modules before it makes any user', async () => {
    const { spaces, calls, start } = setup([]);
    spaces.provision.mockImplementation(() => Promise.resolve(void calls.push('modules')));

    await start();

    expect(calls[0]).toBe('modules');

    // The next start finds a user: it gives no modules again, and the space has them.
    await start();
    expect(spaces.provision.mock.calls).toEqual([[DEFAULT_SPACE, { modules: true }]]);
  });

  // Cut short before any user, the next start is still a new installation: it gives the modules again.
  it.each(['provision', 'provisionAll'] as const)('gives the modules on the next start when the first one failed before making any user (%s)', async (step) => {
    const { spaces, user, start } = setup([]);
    spaces[step].mockRejectedValueOnce(new Error('the database went away'));

    await expect(start()).rejects.toThrow('the database went away');
    expect(user('admin')).toBeUndefined();

    await start();
    expect(user('admin')).toBeDefined();
    expect(spaces.provision.mock.calls).toEqual([
      [DEFAULT_SPACE, { modules: true }],
      [DEFAULT_SPACE, { modules: true }],
    ]);
  });

  // An installation that is updated already has its modules, or chose to have none: they stay as they are.
  it('gives no modules to any space of an installation that already has users', async () => {
    const { spaces, start } = setup([{ username: 'jefa', passwordHash: 'x', role: 'ADMIN', active: false }]);

    await start();

    expect(spaces.provisionAll).toHaveBeenCalledTimes(1);
    expect(spaces.provision).not.toHaveBeenCalled();
  });

  // Without a space there is no role to give: the start goes on, and says what it left undone.
  it('only warns when the installation has no default space', async () => {
    process.env.MCP_PASSWORD = 'clave-asistente';
    const { spaces, calls, start } = setup([], null);

    await start();

    expect(spaces.provisionAll).toHaveBeenCalledTimes(1);
    expect(spaces.provision).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(warn.mock.calls).toEqual([
      ['No hay espacio por defecto: la instalación nueva arranca sin los módulos iniciales.'],
      ['No hay espacio por defecto: el arranque no prepara el usuario de ADMIN_USERNAME ni el del asistente (MCP_USERNAME).'],
    ]);
  });
});
