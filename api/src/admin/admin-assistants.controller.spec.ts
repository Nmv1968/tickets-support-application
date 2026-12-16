import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuditService } from '../audit/audit.service';
import { PermissionsGuard } from '../common/auth';
import { ADMIN_USER, NO_SPACE, fakeAudit, fakeTenantPrisma, said, spaceGuard, sqlText, startedApp, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import { TenantPrisma } from '../spaces/tenant-prisma';
import * as credentials from '../users/credentials';
import { AdminAssistantsController } from './admin-assistants.controller';
import { AdminAssistantsService, ENV_ASSISTANT_MESSAGE } from './admin-assistants.service';
import type { AssistantCredentialsDto } from './admin.dto';
import { MAX_PASSWORDS, PasswordLimit } from './password-limit';

// What the routes take and answer, over fake tables. What each change writes, one assistant for each
// space and the one of the .env, on a real PostgreSQL: database/admin-accounts.db-spec.ts.

const SUPERADMIN = testUser({ superadmin: true, ...NO_SPACE });
const ROLE = { id: 4, name: 'Agente', systemKey: 'AGENT' };

describe('the routes of the assistants', () => {
  let app: INestApplication<App> | undefined;
  const env = { ...process.env };
  beforeEach(() => {
    jest.spyOn(credentials, 'hashPassword').mockImplementation((password) => Promise.resolve(`hash de ${password}`));
    for (const name of ['ADMIN_USERNAME', 'MCP_USERNAME', 'MCP_PASSWORD']) delete process.env[name];
  });
  afterEach(async () => {
    process.env = { ...env };
    jest.restoreAllMocks();
    await app?.close();
  });

  /** The spaces 1, the default one, and 2, whose slug is `slug`, with the assistants of `inSpaces`; the usernames of `taken` are somebody's. */
  async function start({ user = SUPERADMIN, slug = 'equipo-norte', inSpaces = [] as number[], taken = [] as string[] } = {}) {
    const spaces = [
      { id: 1, slug: 'espacio-1', name: 'Espacio 1', status: 'ACTIVE' },
      { id: 2, slug, name: 'Equipo Norte', status: 'ACTIVE' },
    ];
    const members = inSpaces.map((spaceId) => ({ spaceId, active: true, user: { id: spaceId * 10, username: `robot-${spaceId}`, name: 'Robot', active: true }, role: ROLE }));
    const db = fakeTenantPrisma({
      space: {
        findMany: jest.fn().mockResolvedValue(spaces),
        findFirst: jest.fn().mockResolvedValue({ id: 1 }),
        findUnique: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve(spaces.find(({ id }) => id === where.id) ?? null)),
      },
      instanceSetting: { findUnique: jest.fn().mockResolvedValue({ value: 1 }) },
      spaceRole: { findUniqueOrThrow: jest.fn().mockResolvedValue(ROLE) },
      membership: {
        findMany: jest.fn(({ where }: { where: { spaceId?: number } }) => Promise.resolve(where.spaceId === undefined ? members : [])),
        findFirst: jest.fn(({ where }: { where: { spaceId: number } }) => Promise.resolve(members.find(({ spaceId }) => spaceId === where.spaceId) ?? null)),
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({ user: { username: 'robot-2' }, role: ROLE }),
      },
      user: {
        findMany: jest.fn().mockResolvedValue(taken.map((username) => ({ username }))),
        findUnique: jest.fn().mockResolvedValue({ active: true, isSuperadmin: true, tokenVersion: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn((strings: TemplateStringsArray) => Promise.resolve(sqlText(strings).includes('nextval') ? [{ id: 7 }] : [])),
    });
    const audit = fakeAudit();
    const moduleRef = await Test.createTestingModule({
      controllers: [AdminAssistantsController],
      providers: [
        AdminAssistantsService,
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

  it('are closed to the administrator of a space', async () => {
    const { http, db } = await start({ user: ADMIN_USER, inSpaces: [2] });

    const answers = [
      await http.get('/api/admin/assistants'),
      await http.post('/api/admin/spaces/2/assistant').send({}),
      await http.post('/api/admin/spaces/2/assistant/password'),
      await http.delete('/api/admin/spaces/2/assistant'),
    ];

    expect(answers.map((answer) => [answer.status, said(answer)])).toEqual(answers.map(() => [403, 'Solo un superadministrador puede hacer esto.']));
    expect([db.space.findMany.mock.calls, db.tenantTransaction.mock.calls]).toEqual([[], []]);
  });

  it('say which spaces have one, and which is the one of the .env', async () => {
    process.env.MCP_PASSWORD = 'solo-de-prueba';
    const { http } = await start({ inSpaces: [2] });

    expect((await http.get('/api/admin/assistants')).body).toEqual([
      {
        space: { id: 1, slug: 'espacio-1', name: 'Espacio 1', status: 'ACTIVE', isDefault: true },
        fromEnv: true,
        assistant: null,
        suggestedUsername: 'asistente-espacio-1',
      },
      {
        space: { id: 2, slug: 'equipo-norte', name: 'Equipo Norte', status: 'ACTIVE', isDefault: false },
        fromEnv: false,
        assistant: { id: 20, username: 'robot-2', name: 'Robot' },
        suggestedUsername: 'asistente-equipo-norte',
      },
    ]);
  });

  // The space it was in is gone, and the default one has one made here: the start leaves it.
  it('say that the one of the default space is of the console while the .env one is in no space', async () => {
    process.env.MCP_PASSWORD = 'solo-de-prueba';
    const { http } = await start({ inSpaces: [1] });

    expect((await http.get('/api/admin/assistants')).body).toMatchObject([{ space: { id: 1 }, fromEnv: false, assistant: { username: 'robot-1' } }, { space: { id: 2 }, fromEnv: false }]);
    expect((await http.post('/api/admin/spaces/1/assistant/password')).status).toBe(200);
    expect((await http.delete('/api/admin/spaces/1/assistant')).status).toBe(200);
  });

  it('answer the password of a new one, which nothing keeps', async () => {
    const { http, db, audit } = await start();

    // With no body: everything is proposed.
    const answer = await http.post('/api/admin/spaces/2/assistant');

    expect(answer.status).toBe(201);
    const { credentials: given, assistant } = answer.body as AssistantCredentialsDto;
    expect(given).toEqual({ username: 'asistente-equipo-norte', password: expect.stringMatching(/^[\w-]{32}$/) as unknown, space: 'equipo-norte' });
    expect(assistant.space.id).toBe(2);
    expect(db.user.createMany.mock.calls).toEqual([
      [{ data: [{ id: 7, username: 'asistente-equipo-norte', name: 'Asistente de Equipo Norte', passwordHash: `hash de ${given.password}`, isAssistant: true }] }],
    ]);
    expect(db.membership.create.mock.calls).toEqual([[{ data: { userId: 7, spaceId: 2, roleId: 4 } }]]);
    expect(JSON.stringify(audit.events)).not.toContain(given.password);

    // Another one each time.
    const again = (await http.post('/api/admin/spaces/2/assistant').send({ username: 'Robot.Norte', name: ' Robot  Norte ' })).body as AssistantCredentialsDto;
    expect(again.credentials).toMatchObject({ username: 'robot.norte' });
    expect(again.credentials.password).not.toBe(given.password);
    expect(db.user.createMany).toHaveBeenLastCalledWith({ data: [expect.objectContaining({ username: 'robot.norte', name: 'Robot Norte' })] });
  });

  it('propose a username that nobody has, as long as one may be', async () => {
    const proposed = async (options: Parameters<typeof start>[0]): Promise<string> => {
      const { http } = await start(options);
      const [, second] = (await http.get('/api/admin/assistants')).body as { suggestedUsername: string }[];
      await app?.close();
      return second.suggestedUsername;
    };

    expect(await proposed({ taken: ['asistente-equipo-norte', 'asistente-equipo-norte-2'] })).toBe('asistente-equipo-norte-3');
    const long = `${'a'.repeat(29)}-bcdefghij`;
    expect(await proposed({ slug: long })).toBe(`asistente-${'a'.repeat(29)}`);
    expect(await proposed({ slug: long, taken: [`asistente-${'a'.repeat(29)}`] })).toBe(`asistente-${'a'.repeat(28)}-2`);
    process.env.MCP_USERNAME = 'asistente-equipo-norte';
    expect(await proposed({})).toBe('asistente-equipo-norte-2');
  });

  it('refuse a second one, a username of the .env and what no user may have', async () => {
    const { http, db } = await start({ inSpaces: [2] });

    const second = await http.post('/api/admin/spaces/2/assistant').send({});
    expect([second.status, said(second)]).toEqual([409, 'El espacio ya tiene un usuario asistente: robot-2. Quítalo antes de crear otro.']);
    expect((await http.post('/api/admin/spaces/99/assistant').send({})).status).toBe(404);
    // Without MCP_PASSWORD, the default space may have one of the console; not with the name the .env gives.
    expect((await http.post('/api/admin/spaces/1/assistant').send({ username: 'claude' })).status).toBe(409);
    for (const body of [{ username: 'a b' }, { name: '  ' }, { name: 'Robot\0' }, { password: 'elegida-a-mano' }, { superadmin: true }]) {
      expect((await http.post('/api/admin/spaces/1/assistant').send(body)).status).toBe(400);
    }
    expect(db.user.createMany).not.toHaveBeenCalled();
  });

  it('change nothing of the one of the .env', async () => {
    process.env.MCP_PASSWORD = 'solo-de-prueba';
    process.env.MCP_USERNAME = 'robot-2';
    const { http, db } = await start({ inSpaces: [2] });

    const answers = [
      await http.post('/api/admin/spaces/2/assistant').send({}),
      await http.post('/api/admin/spaces/2/assistant/password'),
      await http.delete('/api/admin/spaces/2/assistant'),
    ];

    expect(answers.map((answer) => [answer.status, said(answer)])).toEqual(answers.map(() => [409, ENV_ASSISTANT_MESSAGE]));
    expect(db.tenantTransaction).not.toHaveBeenCalled();
    // The default space is then like any other one.
    expect((await http.post('/api/admin/spaces/1/assistant').send({})).status).toBe(201);
  });

  it('answer another password and the space without it, and 404 where there is none', async () => {
    const { http, db } = await start({ inSpaces: [2] });

    const reset = await http.post('/api/admin/spaces/2/assistant/password');
    expect([reset.status, reset.body]).toEqual([
      200,
      expect.objectContaining({ credentials: { username: 'robot-2', password: expect.stringMatching(/^[\w-]{32}$/) as unknown, space: 'equipo-norte' } }),
    ]);
    const removed = await http.delete('/api/admin/spaces/2/assistant');
    expect([removed.status, removed.body]).toEqual([200, expect.objectContaining({ fromEnv: false })]);
    db.user.update.mockClear();

    for (const none of [await http.post('/api/admin/spaces/1/assistant/password'), await http.delete('/api/admin/spaces/1/assistant')]) {
      expect([none.status, said(none)]).toEqual([404, 'El espacio no tiene un usuario asistente']);
    }
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it('share the limit of the passwords a superadmin sets', async () => {
    const { http } = await start({ inSpaces: [2] });
    for (let count = 0; count < MAX_PASSWORDS; count++) expect((await http.post('/api/admin/spaces/2/assistant/password')).status).toBe(200);

    const refused = [await http.post('/api/admin/spaces/2/assistant/password'), await http.post('/api/admin/spaces/1/assistant').send({})];

    expect(refused.map(({ status }) => status)).toEqual([429, 429]);
    expect(Number(refused[0].headers['retry-after'])).toBeGreaterThan(0);
  });
});
