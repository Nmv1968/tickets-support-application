import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuditService } from '../audit/audit.service';
import { PermissionsGuard } from '../common/auth';
import { ADMIN_USER, NO_SPACE, fakeAudit, fakeTenantPrisma, said, spaceGuard, sqlText, startedApp, testUser, uniqueViolation } from '../common/testing';
import { EventsService } from '../events/events.service';
import { TenantPrisma } from '../spaces/tenant-prisma';
import * as credentials from '../users/credentials';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService, parseUsersQuery } from './admin-users.service';
import { MAX_PASSWORDS, PASSWORD_WINDOW_MS, PasswordLimit, TOO_MANY_PASSWORDS_MESSAGE } from './password-limit';

// What the routes take and answer, over fake tables. What is written, who may be read and what two
// requests at once leave, on a real PostgreSQL: database/admin-accounts.db-spec.ts.

const SUPERADMIN = testUser({ superadmin: true, ...NO_SPACE });
const PASSWORD = 'temporal-de-prueba';

describe('the routes of the users of the installation', () => {
  let app: INestApplication<App> | undefined;
  const env = { ...process.env };
  beforeEach(() => {
    // No test is about bcrypt, and one of them sets many passwords.
    jest.spyOn(credentials, 'hashPassword').mockImplementation((password) => Promise.resolve(`hash de ${password}`));
    delete process.env.ADMIN_USERNAME;
    delete process.env.MCP_USERNAME;
  });
  afterEach(async () => {
    process.env = { ...env };
    jest.restoreAllMocks();
    await app?.close();
  });

  /** Ana, the user 5, agent of the space 2, and the superadmin who asks, the user 1. */
  async function start({ user = SUPERADMIN, ana: overrides = {}, superadmins = 2 }: { user?: typeof SUPERADMIN; ana?: object; superadmins?: number } = {}) {
    const ana = {
      id: 5,
      username: 'ana',
      name: 'Ana',
      active: true,
      passwordHash: 'secreto',
      isSuperadmin: false,
      isAssistant: false,
      mustChangePassword: false,
      createdAt: new Date(0),
      memberships: [{ active: true, role: { id: 4, name: 'Agente', systemKey: 'AGENT' }, space: { id: 2, slug: 'equipo-norte', name: 'Equipo Norte', status: 'ACTIVE' } }],
      ...overrides,
    };
    const db = fakeTenantPrisma({
      user: {
        findMany: jest.fn().mockImplementation(() => Promise.resolve([structuredClone(ana)])),
        // The user 1 is who asks, as `lockSuperadmins` reads them again.
        findUnique: jest.fn(({ where }: { where: { id: number } }) =>
          Promise.resolve(where.id === 5 ? structuredClone(ana) : where.id === 1 ? structuredClone({ ...ana, id: 1, isSuperadmin: true, tokenVersion: 0 }) : null),
        ),
        // How many others can log in.
        count: jest.fn().mockResolvedValue(superadmins - 1),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      space: { findUnique: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve(where.id === 2 ? { id: 2 } : null)) },
      spaceRole: { findUnique: jest.fn().mockResolvedValue({ id: 4, name: 'Agente', systemKey: 'AGENT' }) },
      membership: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([{ spaceId: 2 }]) },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn((strings: TemplateStringsArray) => Promise.resolve(sqlText(strings).includes('nextval') ? [{ id: 5 }] : [])),
    });
    const audit = fakeAudit();
    const moduleRef = await Test.createTestingModule({
      controllers: [AdminUsersController],
      providers: [
        AdminUsersService,
        PasswordLimit,
        EventsService,
        { provide: TenantPrisma, useValue: db.client },
        { provide: AuditService, useValue: audit.service },
        { provide: APP_GUARD, useValue: spaceGuard(1, user) },
        { provide: APP_GUARD, useClass: PermissionsGuard },
      ],
    }).compile();
    app = await startedApp(moduleRef);
    return { http: request(app.getHttpServer()), db, audit };
  }

  const NEW_USER = { username: 'ana', name: 'Ana', password: PASSWORD };

  it('are closed to the administrator of a space', async () => {
    const { http, db } = await start({ user: ADMIN_USER });

    const answers = [
      await http.get('/api/admin/users'),
      await http.post('/api/admin/users').send(NEW_USER),
      await http.patch('/api/admin/users/5').send({ superadmin: true }),
      await http.post('/api/admin/users/5/password').send({ password: PASSWORD }),
    ];

    expect(answers.map((answer) => [answer.status, said(answer)])).toEqual(answers.map(() => [403, 'Solo un superadministrador puede hacer esto.']));
    expect([db.user.findMany.mock.calls, db.tenantTransaction.mock.calls]).toEqual([[], []]);
  });

  it('answer each user with the spaces they are in, and never with a password', async () => {
    const { http } = await start();
    const ana = {
      id: 5,
      username: 'ana',
      name: 'Ana',
      active: true,
      canLogin: true,
      superadmin: false,
      assistant: false,
      mustChangePassword: false,
      createdAt: '1970-01-01T00:00:00.000Z',
      memberships: [{ active: true, role: { id: 4, name: 'Agente', systemKey: 'AGENT' }, space: { id: 2, slug: 'equipo-norte', name: 'Equipo Norte', status: 'ACTIVE' } }],
    };

    expect((await http.get('/api/admin/users?q=AN%C3%81&page=1&pageSize=10')).body).toEqual({ items: [ana], total: 1, page: 1, pageSize: 10 });
    const made = await http.post('/api/admin/users').send({ ...NEW_USER, membership: { spaceId: 2, roleId: 4 } });
    const edited = await http.patch('/api/admin/users/5').send({ name: 'Ana' });
    const reset = await http.post('/api/admin/users/5/password').send({ password: PASSWORD });

    expect([made, edited, reset].map(({ status, body }) => [status, body as unknown])).toEqual([
      [201, ana],
      [200, ana],
      [200, ana],
    ]);
  });

  it('read the page and the text of the search, and take what is not valid as not sent', () => {
    expect(parseUsersQuery({})).toEqual({ q: '', page: 1, pageSize: 50 });
    expect(parseUsersQuery({ q: ' ana ', page: '3', pageSize: '20' })).toEqual({ q: 'ana', page: 3, pageSize: 20 });
    expect(parseUsersQuery({ q: ['ana', 'beto'], page: '0', pageSize: '9999' })).toEqual({ q: 'ana', page: 1, pageSize: 200 });
    expect(parseUsersQuery({ q: { name: 'ana' }, page: '-1', pageSize: 'todos' })).toEqual({ q: '', page: 1, pageSize: 50 });
  });

  it('make a user with a password to change, whatever flags come', async () => {
    const { http, db } = await start();

    expect((await http.post('/api/admin/users').send({ ...NEW_USER, username: ' Ana ', superadmin: null, membership: null })).status).toBe(400);
    expect((await http.post('/api/admin/users').send({ ...NEW_USER, username: 'Ana', superadmin: null, membership: null })).status).toBe(201);

    expect(db.user.createMany.mock.calls).toEqual([
      [{ data: [{ id: 5, username: 'ana', name: 'Ana', passwordHash: `hash de ${PASSWORD}`, isSuperadmin: false, mustChangePassword: true }] }],
    ]);
    expect(db.membership.create).not.toHaveBeenCalled();
    for (const flag of ['assistant', 'isAssistant', 'mustChangePassword']) {
      expect(said(await http.post('/api/admin/users').send({ ...NEW_USER, [flag]: true }))).toEqual([`El campo «${flag}» no se admite`]);
    }
  });

  it('refuse a user with what no user may have', async () => {
    const { http, db } = await start();
    const refusal = async (body: object): Promise<unknown> => {
      const answer = await http.post('/api/admin/users').send({ ...NEW_USER, ...body });
      expect(answer.status).toBe(400);
      return said(answer);
    };

    expect(await refusal({ username: 'a b' })).toEqual(['Usuario: 3 a 40 caracteres, solo letras, números, punto, guion']);
    expect(await refusal({ name: '   ' })).toBe('El nombre es obligatorio');
    expect(await refusal({ password: 'corta' })).toEqual(['La contraseña debe tener al menos 10 caracteres']);
    expect(await refusal({ username: 'persona.larga', password: 'Persona.Larga' })).toEqual(expect.any(String));
    // PostgreSQL holds neither, and the query would end in a 500.
    for (const name of ['Ana\0', 'Ana \ud83d']) expect(await refusal({ name })).toEqual(['El nombre tiene caracteres que no se admiten']);
    for (const membership of [[], [{ spaceId: 2, roleId: 4 }], 7]) {
      expect(await refusal({ membership })).toEqual(expect.arrayContaining(['El campo «membership» debe ser un objeto']));
    }
    expect(await refusal({ membership: { spaceId: 0, roleId: 4 } })).toEqual(['El espacio no existe']);
    expect(await refusal({ membership: { spaceId: 2 } })).toEqual(['El campo «membership.roleId» es obligatorio']);
    expect((await http.post('/api/admin/users').send({ ...NEW_USER, membership: { spaceId: 99, roleId: 4 } })).status).toBe(404);
    expect(db.user.createMany).not.toHaveBeenCalled();
  });

  // Made here, whoever wrote its password would have the one of an account the start takes as its own.
  it('refuse the usernames of the .env, and one somebody has, with a 409', async () => {
    const { http, db } = await start();
    process.env.MCP_USERNAME = 'robot';

    for (const username of ['admin', 'Robot']) {
      const answer = await http.post('/api/admin/users').send({ ...NEW_USER, username });
      expect([answer.status, said(answer)]).toEqual([
        409,
        `El nombre de usuario «${username.toLowerCase()}» es de una cuenta que prepara el arranque (ADMIN_USERNAME o MCP_USERNAME del .env). Elige otro.`,
      ]);
    }
    // As the role of the API gets it, without the columns of the index.
    db.user.createMany.mockRejectedValueOnce(uniqueViolation('User'));
    const taken = await http.post('/api/admin/users').send(NEW_USER);
    expect([taken.status, said(taken)]).toEqual([409, 'Ya existe un usuario con ese nombre de usuario']);
  });

  it('change only what is sent, and take a null as not sent', async () => {
    const { http, db, audit } = await start();

    for (const body of [{}, { name: null, active: null, superadmin: null }, { name: ' Ana ', active: true, superadmin: false }]) {
      expect((await http.patch('/api/admin/users/5').send(body)).status).toBe(200);
    }
    expect([db.user.update.mock.calls, audit.events]).toEqual([[], []]);

    for (const body of [{ name: '' }, { name: '  ' }, { name: 'Ana\0' }, { active: 'no' }, { superadmin: 1 }, { username: 'otra' }, { password: PASSWORD }]) {
      expect((await http.patch('/api/admin/users/5').send(body)).status).toBe(400);
    }
    expect((await http.patch('/api/admin/users/99').send({ active: false })).status).toBe(404);
    expect((await http.patch('/api/admin/users/ana').send({ active: false })).status).toBe(400);
  });

  it('do not let a superadmin shut themselves out', async () => {
    const { http, db } = await start({ ana: { isSuperadmin: true } });

    const deactivated = await http.patch('/api/admin/users/1').send({ active: false });
    const password = await http.post('/api/admin/users/1/password').send({ password: PASSWORD });

    expect([deactivated.status, said(deactivated)]).toEqual([400, 'No puedes desactivar tu propio usuario']);
    expect([password.status, said(password)]).toEqual([400, 'Tu propia contraseña se cambia en Configuración > Mi cuenta, con la contraseña actual.']);
    // With another one left, they may stop being it.
    expect([(await http.patch('/api/admin/users/1').send({ superadmin: false })).status, db.user.update.mock.calls.length]).toEqual([200, 1]);
    await app?.close();

    const last = await start({ ana: { isSuperadmin: true }, superadmins: 1 });
    for (const body of [{ active: false }, { superadmin: false }]) {
      for (const id of [1, 5]) {
        const refused = await last.http.patch(`/api/admin/users/${id}`).send(body);
        expect([refused.status, said(refused)]).toEqual([
          409,
          'Debe quedar al menos un superadministrador que pueda iniciar sesión. Haz superadministrador a otra persona antes.',
        ]);
      }
    }
    expect(last.db.user.update).not.toHaveBeenCalled();
  });

  it('leave the password of an assistant to its own screen', async () => {
    const { http, db } = await start({ ana: { isAssistant: true } });

    const answer = await http.post('/api/admin/users/5/password').send({ password: PASSWORD });

    expect([answer.status, said(answer)]).toEqual([409, 'La contraseña del usuario del asistente se cambia en Asistentes o, si es el de MCP_USERNAME, en el .env.']);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('set so many passwords in a minute, and then answer 429 with how long to wait', async () => {
    const { http, db } = await start();
    for (let count = 0; count < MAX_PASSWORDS; count++) {
      const sent = count % 2 === 0 ? http.post('/api/admin/users').send({ ...NEW_USER, username: `nuevo-${count}` }) : http.post('/api/admin/users/5/password').send({ password: PASSWORD });
      expect((await sent).status).toBeLessThan(300);
    }
    db.user.update.mockClear();

    const refused = [await http.post('/api/admin/users').send(NEW_USER), await http.post('/api/admin/users/5/password').send({ password: PASSWORD })];

    for (const answer of refused) {
      expect([answer.status, answer.body]).toEqual([429, { statusCode: 429, message: TOO_MANY_PASSWORDS_MESSAGE }]);
      expect(Number(answer.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(answer.headers['retry-after'])).toBeLessThanOrEqual(PASSWORD_WINDOW_MS / 1000);
    }
    expect(db.user.update).not.toHaveBeenCalled();
    // Everything else goes on.
    expect((await http.patch('/api/admin/users/5').send({ active: false })).status).toBe(200);
  });
});

describe('PasswordLimit', () => {
  it('counts each superadmin apart, and starts again when the minute is over', () => {
    const limit = new PasswordLimit();
    for (let count = 0; count < MAX_PASSWORDS; count++) limit.take(1, count);

    expect(() => limit.take(1, 100)).toThrow(TOO_MANY_PASSWORDS_MESSAGE);
    expect(() => limit.take(2, 100)).not.toThrow();
    expect(() => limit.take(1, PASSWORD_WINDOW_MS - 1)).toThrow(TOO_MANY_PASSWORDS_MESSAGE);
    expect(() => limit.take(1, PASSWORD_WINDOW_MS)).not.toThrow();
  });
});
