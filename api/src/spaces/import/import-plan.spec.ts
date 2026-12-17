import { ConflictException } from '@nestjs/common';
import { fakeTenantPrisma, inSpace } from '../../common/testing';
import { PACKAGE_LIMITS } from '../package/package-format';
import type { RowOf } from '../package/package-format';
import { FileSource } from '../package/byte-source';
import { CheckedZip } from '../package/zip-file';
import { TEST_ROWS, packageEntries, testFolder, zipOf } from '../package/testing';
import type { TestPackage } from '../package/testing';
import type { ScopedTx, TenantPrisma } from '../tenant-prisma';
import { inspect } from './import-inspection';
import { ImportPlanner, customRoles } from './import-plan';
import type { ImportAnswers, UserAnswer } from './import-plan';
import { PackageSource } from './package-source';

const [ANA, ASISTENTE] = TEST_ROWS.User;
const [ADMIN_MEMBERSHIP, AGENT_MEMBERSHIP] = TEST_ROWS.Membership;
const AT = ANA.createdAt;

const account = (id: number, username: string, more: object = {}) => ({ id, username, name: `Cuenta ${id}`, active: true, isSuperadmin: false, isAssistant: false, ...more });

describe('ImportPlanner', () => {
  let temp: Awaited<ReturnType<typeof testFolder>>;
  let accounts: ReturnType<typeof account>[];
  let spaces: { slug: string; name: string; deletedAt: Date | null }[];
  beforeAll(async () => (temp = await testFolder()));
  afterAll(() => temp.remove());
  beforeEach(() => {
    accounts = [];
    spaces = [];
  });

  const planner = (): ImportPlanner => {
    const prisma = fakeTenantPrisma({ user: { findMany: () => Promise.resolve(accounts) }, space: { findMany: () => Promise.resolve(spaces) } });
    return new ImportPlanner(prisma as unknown as TenantPrisma);
  };
  const read = async (what?: TestPackage) => {
    const file = await FileSource.open(await temp.file(await zipOf(packageEntries(what))));
    try {
      const source = await PackageSource.open(await CheckedZip.open(file, PACKAGE_LIMITS), false);
      return { facts: source.facts, inspection: await inspect(source) };
    } finally {
      await file.close();
    }
  };
  const preview = async (what?: TestPackage) => {
    const { facts, inspection } = await read(what);
    return inSpace(null, () => planner().preview(facts, inspection));
  };

  describe('the preview', () => {
    it('says what the package has, and suggests what can be done at once', async () => {
      expect(await preview()).toEqual({
        kind: 'package',
        app: '2.0.0',
        madeAt: '2026-03-01T10:00:00.000Z',
        space: { slug: 'soporte', name: 'Soporte Ficticio' },
        suggestedSlug: 'soporte',
        suggestedName: 'Soporte Ficticio',
        counts: { cases: 1, notes: 1, history: 1, companies: 1, assignees: 0, supportTypes: 0, modules: 2, users: 2, preferences: 0 },
        attachments: { found: 1, bytes: 8, missing: 0, damaged: 0 },
        // The counter of the space, and not its last case: the 13 to the 15 were there and are not any more.
        nextCode: 'SOP-00016',
        users: [
          { sourceId: 10, username: 'ana', name: 'Ana Prueba', state: 'active', role: 'Administrador', assistant: false, taken: null, suggestion: { action: 'create', username: 'ana' } },
          { sourceId: 20, username: 'asistente', name: 'Asistente', state: 'active', role: 'Agente', assistant: true, taken: null, suggestion: { action: 'create', username: 'asistente-soporte' } },
        ],
        roles: [],
        aiProviders: [],
        passwords: false,
      });
    });

    it('suggests an identifier, a name and usernames that are free', async () => {
      spaces = [
        { slug: 'soporte', name: 'SOPORTE FICTICIO', deletedAt: null },
        // The identifier of a deleted space is never used again; its name is.
        { slug: 'soporte-2', name: 'Soporte Ficticio 2', deletedAt: new Date() },
      ];
      accounts = [account(1, 'ana', { active: false, isSuperadmin: true }), account(2, 'ana-2')];
      const { suggestedSlug, suggestedName, users } = await preview();
      expect([suggestedSlug, suggestedName]).toEqual(['soporte-3', 'Soporte Ficticio 2']);
      // Their username is taken: nobody but who imports can say whether it is the same person.
      expect(users[0]).toMatchObject({
        taken: { id: 1, username: 'ana', name: 'Cuenta 1', active: false, superadmin: true, assistant: false },
        suggestion: { action: null, username: 'ana-3' },
      });
      expect(users[1].suggestion).toEqual({ action: 'create', username: 'asistente-soporte-3' });
    });

    it('never suggests the same username twice', async () => {
      const twice = [ANA, { ...ANA, id: 11, username: 'ANA' }, ASISTENTE];
      const { users } = await preview({ rows: { User: twice } });
      expect(users.map(({ suggestion }) => suggestion.username)).toEqual(['ana', 'ana-2', 'asistente-soporte']);
    });

    it('gives thousands of users who want the same username one each in no time', async () => {
      // None of them has one that could be used here, so all of them want «usuario».
      const many = Array.from({ length: 4_998 }, (_, index) => ({ ...ANA, id: 100 + index, username: `con espacio ${index}` }));
      const { facts, inspection } = await read({ rows: { User: [ANA, ASISTENTE, ...many] } });
      const start = Date.now();
      const { users } = await inSpace(null, () => planner().preview(facts, inspection));
      // Trying every number again for each one took some twelve million names.
      expect(Date.now() - start).toBeLessThan(1_000);
      expect([users[2], users[3], users.at(-1)!].map(({ suggestion }) => suggestion.username)).toEqual(['usuario', 'usuario-2', 'usuario-4998']);
      expect(new Set(users.map(({ suggestion }) => suggestion.username)).size).toBe(5_000);
    });

    it('tells who could use the space from who could not, and gives no access to these', async () => {
      const user = (id: number, more: object = {}) => ({ ...ANA, id, username: `usuario${id}`, ...more });
      const rows = {
        User: [ANA, ASISTENTE, user(30), user(31), user(32, { active: false }), user(33)],
        Membership: [ADMIN_MEMBERSHIP, AGENT_MEMBERSHIP, { ...AGENT_MEMBERSHIP, userId: 30, active: false }, { ...AGENT_MEMBERSHIP, userId: 31, removedAt: AT }, { ...AGENT_MEMBERSHIP, userId: 32 }],
      };
      const { users } = await preview({ rows });
      expect(users.slice(2).map(({ state, role, suggestion }) => [state, role, suggestion.action])).toEqual([
        ['inactive', 'Agente', 'createInactive'],
        ['removed', 'Agente', 'createInactive'],
        ['inactive', 'Agente', 'createInactive'],
        ['author', null, 'createInactive'],
      ]);
    });
  });

  describe('the plan', () => {
    const create = (sourceId: number, username: string): UserAnswer => ({ sourceId, action: 'create', username });
    const BOTH = [create(10, 'ana'), create(20, 'asistente-nuevo')];
    const plan = async (answers: Partial<ImportAnswers>, what?: TestPackage) => {
      const { inspection } = await read(what);
      const tx = {
        user: {
          findMany: ({ where }: { where: { OR: [{ username: { in: string[] } }, { id: { in: number[] } }] } }) =>
            Promise.resolve(accounts.filter(({ id, username }) => where.OR[0].username.in.includes(username) || where.OR[1].id.in.includes(id))),
        },
      } as unknown as ScopedTx;
      return planner().plan(tx, inspection, { slug: 'nuevo', name: 'Nuevo', users: BOTH, assistantSourceId: 20, ...answers });
    };

    it('is the answers, with the accounts as they are', async () => {
      accounts = [account(7, 'ana.real', { isSuperadmin: true }), account(8, 'otra')];
      const done = await plan({ name: '  Equipo   nuevo ', users: [{ sourceId: 10, action: 'link', userId: 7 }, create(20, ' Asistente-Nuevo ')] });
      expect(done).toMatchObject({
        slug: 'nuevo',
        name: 'Equipo nuevo',
        users: [
          { source: { id: 10 }, action: 'link', username: null, linked: { id: 7, username: 'ana.real', superadmin: true }, assistant: false },
          { source: { id: 20 }, action: 'create', username: 'asistente-nuevo', linked: null, assistant: true },
        ],
        roles: [],
      });
      expect((await plan({ assistantSourceId: null })).users.some(({ assistant }) => assistant)).toBe(false);
    });

    it.each<[string, Partial<ImportAnswers>, string]>([
      ['an identifier that is not one', { slug: 'Con Espacios' }, 'identificador'],
      ['no name', { name: '   ' }, 'nombre'],
      ['a user left out', { users: [create(10, 'ana')] }, 'cada usuario del archivo, una sola vez'],
      ['a user twice', { users: [create(10, 'ana'), create(10, 'ana2')] }, 'cada usuario del archivo, una sola vez'],
      ['a user who is not there', { users: [create(10, 'ana'), create(99, 'otra')] }, 'cada usuario del archivo, una sola vez'],
      ['a username that is not one', { users: [create(10, 'a b'), BOTH[1]] }, 'El nombre de usuario de «ana»'],
      ['no username', { users: [{ sourceId: 10, action: 'create' }, BOTH[1]] }, 'El nombre de usuario de «ana»'],
      ['the same username twice', { users: [create(10, 'igual'), create(20, 'IGUAL')] }, '«igual» está dos veces'],
      ['a username the start of the API gives', { users: [create(10, 'claude'), BOTH[1]] }, 'claude'],
      ['nobody to link to', { users: [{ sourceId: 10, action: 'link' }, BOTH[1]] }, 'a qué usuario se vincula «ana»'],
      ['somebody who does not exist to link to', { users: [{ sourceId: 10, action: 'link', userId: 999 }, BOTH[1]] }, 'no existe'],
      ['an assistant who is not in the file', { assistantSourceId: 99 }, 'asistente no está en el archivo'],
    ])('refuses %s', async (_, answers, text) => {
      await expect(plan(answers)).rejects.toThrow(text);
    });

    it('refuses a username that is taken, the assistant of another space, and two users in one account', async () => {
      accounts = [account(7, 'ana'), account(8, 'asistente-otro', { isAssistant: true })];
      await expect(plan({})).rejects.toThrow('Ya hay usuarios con estos nombres: «ana»');
      await expect(plan({})).rejects.toBeInstanceOf(ConflictException);
      await expect(plan({ users: [{ sourceId: 10, action: 'link', userId: 8 }, BOTH[1]] })).rejects.toThrow('es el asistente de otro espacio');
      const linked = (sourceId: number): UserAnswer => ({ sourceId, action: 'link', userId: 7 });
      await expect(plan({ users: [linked(10), linked(20)], assistantSourceId: null })).rejects.toThrow('no se pueden vincular a la misma cuenta');
      await expect(plan({ users: [create(10, 'libre'), linked(20)] })).rejects.toThrow('no se puede vincular a una cuenta que ya existe');
    });
  });

  describe('the roles of a package', () => {
    const role = (id: number, name: string, more: Partial<RowOf<'SpaceRole'>> = {}): RowOf<'SpaceRole'> => ({ id, name, nameKey: 'lo que diga', systemKey: null, permissions: ['casos.ver'], ...more });

    it('are the ones the team made, with their key as it is here', () => {
      expect(customRoles([...TEST_ROWS.SpaceRole, role(9, '  Supervisión   de turno ')])).toEqual([{ sourceId: 9, name: 'Supervisión de turno', nameKey: 'supervision de turno', permissions: ['casos.ver'] }]);
    });

    it.each<[string, RowOf<'SpaceRole'>[], string]>([
      ['two with the same name, capitals and accents aside', [role(1, 'Técnico'), role(2, 'TECNICO')], 'dos roles con el nombre «TECNICO»'],
      ['one called as one of the system', [role(1, 'administrador')], 'dos roles con el nombre'],
      ['one without a name', [role(1, '  ')], 'un nombre que no vale'],
      ['one with a name that does not fit', [role(1, 'x'.repeat(200))], 'un nombre que no vale'],
      ['one without permissions', [role(1, 'Nada', { permissions: [] })], 'permisos que no van juntos'],
      ['one without the permission that another needs', [role(1, 'Solo editar', { permissions: ['casos.editar'] })], 'permisos que no van juntos'],
      ['more than a space may have', Array.from({ length: 49 }, (_, index) => role(index, `Rol ${index}`)), 'más de los 50 roles'],
    ])('refuse %s', (_, roles, text) => {
      expect(() => customRoles(roles)).toThrow(expect.objectContaining({ name: 'PackageError', message: expect.stringContaining(text) as string }) as Error);
    });
  });
});
