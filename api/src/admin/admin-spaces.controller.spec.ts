import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuditService } from '../audit/audit.service';
import { PermissionsGuard } from '../common/auth';
import { ADMIN_USER, fakeAudit, fakeTenantPrisma, said, spaceGuard, sqlText, startedApp, testUser } from '../common/testing';
import { EventsService } from '../events/events.service';
import { SpaceProvisioner } from '../spaces/space-provisioner';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { AdminSpacesController, DefaultSpaceController } from './admin-spaces.controller';
import { AdminSpacesService, NO_ROW_SECURITY_MESSAGE } from './admin-spaces.service';
import { SpacePurge } from './space-purge.service';

// What the routes take and answer, over fake tables. What is written, on a real PostgreSQL:
// database/admin-spaces.db-spec.ts, and what a deletion leaves, database/space-purge.db-spec.ts.

const SUPERADMIN = testUser({ superadmin: true, space: null, role: null, spaceRole: null });
const ROLE = { id: 4, name: 'Agente', systemKey: 'AGENT' as const };

describe('the routes of the spaces, for a superadmin', () => {
  let app: INestApplication<App> | undefined;
  afterEach(() => app?.close());

  /** Space 2 on its own, with 3 members and 7 cases, and which one is the default. */
  async function start({ user = SUPERADMIN, bypass = false, defaultSpace = 1, name = 'Equipo Norte', status = 'ACTIVE', revoked = false, over = false } = {}) {
    const space = { id: 2, slug: 'equipo-norte', name, status, createdAt: new Date(0), suspendedAt: null, deletedAt: null };
    const ana = { username: 'ana', name: 'Ana', passwordHash: null, isSuperadmin: false, isAssistant: false };
    const member = { userId: 5, active: false, removedAt: null, role: ROLE, user: { id: 5, ...ana } };
    const db = fakeTenantPrisma({
      space: {
        create: jest.fn().mockResolvedValue(space),
        // All of them for the list, and without `where.id.not` nor the deleted one for the names that are taken.
        findMany: jest.fn(({ where }: { where?: { id: { not: number } } }) => {
          const others = [space, { ...space, id: 1, slug: 'espacio-1', name: 'Espacio Único' }];
          return Promise.resolve(where ? others.filter(({ id }) => id !== where.id.not) : [space, { ...space, id: 3, slug: 'equipo-viejo', name: 'Equipo Viejo', deletedAt: new Date(0) }]);
        }),
        findFirst: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve({ id: where.id })),
        findUnique: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve(where.id === 2 ? space : null)),
        update: jest.fn(({ data }: { data: object }) => Promise.resolve({ ...space, ...data })),
      },
      instanceSetting: { findUnique: jest.fn().mockResolvedValue({ value: defaultSpace }), upsert: jest.fn().mockResolvedValue({}) },
      ticket: { count: jest.fn().mockResolvedValue(7), groupBy: jest.fn().mockResolvedValue([{ spaceId: 2, _count: { _all: 7 } }]) },
      user: {
        // Who asks, as `lockSuperadmins` reads them again, or else ana.
        findUnique: jest.fn(({ where }: { where: { id: number } }) =>
          Promise.resolve(where.id === SUPERADMIN.id ? { active: true, isSuperadmin: !revoked, tokenVersion: over ? 1 : 0 } : ana),
        ),
      },
      spaceRole: { findUnique: jest.fn().mockResolvedValue(ROLE), findFirst: jest.fn().mockResolvedValue(ROLE), findMany: jest.fn().mockResolvedValue([ROLE]) },
      membership: {
        findUnique: jest.fn().mockResolvedValue(member),
        findUniqueOrThrow: jest.fn().mockResolvedValue(member),
        findFirst: jest.fn().mockResolvedValue(member),
        findFirstOrThrow: jest.fn().mockResolvedValue(member),
        update: jest.fn().mockResolvedValue(member),
        create: jest.fn().mockResolvedValue(member),
        count: jest.fn().mockResolvedValue(3),
        groupBy: jest.fn().mockResolvedValue([{ spaceId: 2, _count: { _all: 3 } }]),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn((strings: TemplateStringsArray) =>
        Promise.resolve(sqlText(strings).includes('nextval') ? [{ id: 2 }] : sqlText(strings).includes('pg_roles') ? [{ user: 'soporte', superuser: bypass, bypassrls: bypass }] : []),
      ),
    });
    const events = new EventsService();
    const told: string[] = [];
    events.membershipChanged$.subscribe(({ userId }) => told.push(`${userId} changed`));
    events.membershipEnded$.subscribe(({ userId }) => told.push(`${userId} out`));
    events.spaceClosed$.subscribe((id) => told.push(`${id} closed`));
    const audit = fakeAudit();
    const provisioner = { fill: jest.fn().mockResolvedValue(undefined) };
    const purge = { start: jest.fn((id: number) => told.push(`${id} purged`)) };
    const moduleRef = await Test.createTestingModule({
      controllers: [AdminSpacesController, DefaultSpaceController],
      providers: [
        AdminSpacesService,
        { provide: TenantPrisma, useValue: db.client },
        { provide: SpaceProvisioner, useValue: provisioner },
        { provide: EventsService, useValue: events },
        { provide: AuditService, useValue: audit.service },
        { provide: SpacePurge, useValue: purge },
        { provide: APP_GUARD, useValue: spaceGuard(1, user) },
        { provide: APP_GUARD, useClass: PermissionsGuard },
      ],
    }).compile();
    app = await startedApp(moduleRef);
    return { http: request(app.getHttpServer()), db, told, audit, provisioner };
  }

  it('are closed to the administrator of a space', async () => {
    const { http, db } = await start({ user: ADMIN_USER });

    const answers = [
      await http.get('/api/admin/spaces'),
      await http.post('/api/admin/spaces').send({ slug: 'equipo-sur', name: 'Equipo Sur' }),
      await http.patch('/api/admin/spaces/2').send({ status: 'SUSPENDED' }),
      await http.delete('/api/admin/spaces/2').send({ name: 'Equipo Norte' }),
      await http.put('/api/admin/default-space').send({ spaceId: 2 }),
      await http.get('/api/admin/spaces/2/roles'),
      await http.put('/api/admin/spaces/2/members/5').send({ roleId: 4 }),
      await http.delete('/api/admin/spaces/2/members/5'),
    ];

    expect(answers.map((answer) => [answer.status, said(answer)])).toEqual(answers.map(() => [403, 'Solo un superadministrador puede hacer esto.']));
    expect(db.tenantTransaction).not.toHaveBeenCalled();
  });

  // Another superadmin revoked them, or ended their sessions, once the guard had let the request in.
  it.each([
    ['is no longer a superadmin', { revoked: true }, 403, 'Solo un superadministrador puede hacer esto.'],
    ['has no session any more', { over: true }, 401, 'La sesión terminó o no es válida. Vuelve a ingresar.'],
  ])('change nothing for who %s when their turn comes', async (_case, options, status, message) => {
    const { http, db, told, audit, provisioner } = await start(options);

    const answers = [
      await http.post('/api/admin/spaces').send({ slug: 'equipo-sur', name: 'Equipo Sur' }),
      await http.patch('/api/admin/spaces/2').send({ status: 'SUSPENDED' }),
      await http.delete('/api/admin/spaces/2').send({ name: 'Equipo Norte' }),
      await http.put('/api/admin/default-space').send({ spaceId: 2 }),
      await http.put('/api/admin/spaces/2/members/5').send({ roleId: 4 }),
      await http.delete('/api/admin/spaces/2/members/5'),
    ];

    expect(answers.map((answer) => [answer.status, said(answer)])).toEqual(answers.map(() => [status, message]));
    for (const write of [db.space.create, db.space.update, db.instanceSetting.upsert, db.membership.update, provisioner.fill]) expect(write).not.toHaveBeenCalled();
    expect([told, audit.events]).toEqual([[], []]);
  });

  // An import fills it: nobody is in it yet, and a change would meet a half-made space.
  it('change nothing of a space that is being imported, nor let anybody make one look so', async () => {
    const { http, db, told, audit } = await start({ status: 'IMPORTING' });

    const answers = [
      await http.patch('/api/admin/spaces/2').send({ name: 'Otro nombre' }),
      await http.delete('/api/admin/spaces/2').send({ name: 'Equipo Norte' }),
      await http.put('/api/admin/default-space').send({ spaceId: 2 }),
      await http.get('/api/admin/spaces/2/roles'),
      await http.put('/api/admin/spaces/2/members/5').send({ roleId: 4 }),
      await http.delete('/api/admin/spaces/2/members/5'),
    ];

    const message = 'El espacio «Equipo Norte» se está importando. Espera a que termine, o cancela la importación.';
    expect(answers.map((answer) => [answer.status, said(answer)])).toEqual(answers.map(() => [409, message]));
    const asked = await http.patch('/api/admin/spaces/2').send({ status: 'IMPORTING' });
    expect([asked.status, asked.body]).toMatchObject([400, { message: ['El estado del espacio debe ser ACTIVE (activo) o SUSPENDED (suspendido)'] }]);
    for (const write of [db.space.update, db.instanceSetting.upsert, db.membership.update]) expect(write).not.toHaveBeenCalled();
    expect([told, audit.events]).toEqual([[], []]);
  });

  it('make a space with a plain identifier, and list them', async () => {
    const { http, db, provisioner } = await start();

    for (const slug of ['ab', 'equipo-norte', '2026', 'a1-b2-c3', 'x'.repeat(40)]) {
      expect((await http.post('/api/admin/spaces').send({ slug, name: 'Equipo Norte' })).status).toBe(201);
      expect(db.space.create).toHaveBeenLastCalledWith(expect.objectContaining({ data: { id: 2, slug, name: 'Equipo Norte', lastTicketNumber: 0 } }));
    }
    expect(provisioner.fill).toHaveBeenLastCalledWith(2);
    const space = { id: 2, slug: 'equipo-norte', name: 'Equipo Norte', status: 'ACTIVE', createdAt: '1970-01-01T00:00:00.000Z', suspendedAt: null };
    expect((await http.post('/api/admin/spaces').send({ slug: 'equipo-norte', name: 'Equipo Norte' })).body).toEqual({
      ...space,
      isDefault: false,
      deleting: false,
      members: 0,
      cases: 0,
    });
    // The one being deleted too: the console says so, and its slug is still taken.
    expect((await http.get('/api/admin/spaces')).body).toEqual([
      { ...space, isDefault: false, deleting: false, members: 3, cases: 7 },
      { ...space, id: 3, slug: 'equipo-viejo', name: 'Equipo Viejo', isDefault: false, deleting: true, members: 0, cases: 0 },
    ]);
  });

  it.each(['a', 'x'.repeat(41), 'Equipo', 'equipo norte', 'equipo_norte', 'ñandú', '-norte', 'norte-', 'a--b', 'a/b', '../a', 'norte\n'])(
    'refuse %j as the identifier of a space',
    async (slug) => {
      const { http, db } = await start();

      const answer = await http.post('/api/admin/spaces').send({ slug, name: 'Equipo Norte' });

      expect([answer.status, said(answer)]).toEqual([
        400,
        ['El identificador del espacio debe tener de 2 a 40 caracteres: letras minúsculas sin tildes, números y guiones entre ellos, como «equipo-norte»'],
      ]);
      expect(db.space.create).not.toHaveBeenCalled();
    },
  );

  it('answer 409 for the name of another space, capitals and accents aside', async () => {
    const { http, db } = await start();

    const answers = [
      await http.post('/api/admin/spaces').send({ slug: 'equipo-sur', name: ' espacio  unico ' }),
      await http.patch('/api/admin/spaces/2').send({ name: 'ESPACIO ÚNICO', status: 'SUSPENDED' }),
    ];

    expect(answers.map((answer) => [answer.status, said(answer)])).toEqual([1, 2].map(() => [409, 'Ya existe un espacio con ese nombre.']));
    expect([db.space.create.mock.calls, db.space.update.mock.calls]).toEqual([[], []]);
    // Its own, written another way.
    expect((await http.patch('/api/admin/spaces/2').send({ name: 'EQUIPO NORTE' })).status).toBe(200);
  });

  it('answer 409 for an identifier in use, and where the policies of the database hold nobody', async () => {
    const { http, db } = await start();
    const taken = { slug: 'equipo-norte', name: 'Equipo Norte' };
    db.space.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('repetido', { code: 'P2002', clientVersion: '6', meta: { modelName: 'Space', target: ['slug'] } }));
    const answer = await http.post('/api/admin/spaces').send(taken);
    expect([answer.status, said(answer)]).toEqual([409, 'Ya existe un espacio con ese identificador.']);
    await app?.close();

    const unheld = await start({ bypass: true });
    const refused = await unheld.http.post('/api/admin/spaces').send(taken);
    expect([refused.status, said(refused)]).toEqual([409, NO_ROW_SECURITY_MESSAGE]);
    expect(unheld.db.space.create).not.toHaveBeenCalled();
  });

  it('suspend a space, which closes its streams, and nothing more when it already was', async () => {
    const { http, told, audit, db } = await start();

    const answer = await http.patch('/api/admin/spaces/2').send({ status: 'SUSPENDED' });
    expect([answer.status, answer.body]).toEqual([200, expect.objectContaining({ status: 'SUSPENDED', suspendedAt: expect.any(String) as unknown })]);
    expect((await http.patch('/api/admin/spaces/2').send({ status: 'ACTIVE' })).status).toBe(200);

    expect(told).toEqual(['2 closed']);
    expect(db.space.update).toHaveBeenCalledTimes(1);
    expect(new Set(audit.events.map(({ action }) => action))).toEqual(new Set(['space.suspended']));
    expect(said(await http.patch('/api/admin/spaces/2').send({ status: 'CERRADO' }))).toEqual(['El estado del espacio debe ser ACTIVE (activo) o SUSPENDED (suspendido)']);
    expect((await http.patch('/api/admin/spaces/99').send({ status: 'ACTIVE' })).status).toBe(404);
  });

  it('rename a space, with the name as the rest of the app writes it, and leave it as it is when nothing is sent', async () => {
    const { http, told, audit, db } = await start();

    const answer = await http.patch('/api/admin/spaces/2').send({ name: '  Equipo   Sur ' });
    expect([answer.status, answer.body]).toEqual([200, expect.objectContaining({ id: 2, name: 'Equipo Sur', members: 3, cases: 7, isDefault: false })]);
    expect(audit.events).toEqual([
      {
        action: 'space.renamed',
        target: { type: 'space', id: 2 },
        details: { slug: 'equipo-norte', before: { name: 'Equipo Norte' }, after: { name: 'Equipo Sur' } },
        spaceId: null,
      },
      expect.objectContaining({ action: 'space.renamed', spaceId: 2 }),
    ]);

    db.space.update.mockClear();
    for (const body of [{}, { name: null, status: null }, { name: ' Equipo Norte' }, { status: 'ACTIVE' }]) {
      expect((await http.patch('/api/admin/spaces/2').send(body)).body).toMatchObject({ name: 'Equipo Norte', status: 'ACTIVE' });
    }
    for (const name of ['', '   ', 'x'.repeat(81), 7]) expect((await http.patch('/api/admin/spaces/2').send({ name })).status).toBe(400);
    // PostgreSQL holds none of these.
    for (const name of ['Norte\0', 'Norte \udc00']) {
      const refused = [await http.patch('/api/admin/spaces/2').send({ name }), await http.post('/api/admin/spaces').send({ slug: 'equipo-sur', name })];
      expect(refused.map((answer) => [answer.status, said(answer)])).toEqual([1, 2].map(() => [400, ['El nombre tiene caracteres que no se admiten']]));
    }
    // The slug is for good (Q7).
    expect(said(await http.patch('/api/admin/spaces/2').send({ slug: 'equipo-sur' }))).toEqual(['El campo «slug» no se admite']);
    expect([db.space.update.mock.calls, audit.events.length, told]).toEqual([[], 2, []]);
  });

  it('make another space the default one, once, and not a suspended one', async () => {
    const { http, audit, db } = await start();

    const answer = await http.put('/api/admin/default-space').send({ spaceId: 2 });
    expect([answer.status, answer.body]).toEqual([200, expect.objectContaining({ id: 2, isDefault: true, members: 3, cases: 7 })]);
    expect(db.instanceSetting.upsert.mock.calls).toEqual([
      [{ where: { key: 'defaultSpaceId' }, create: { key: 'defaultSpaceId', value: 2 }, update: { value: 2 } }],
    ]);
    expect(audit.events.map(({ action, spaceId }) => [action, spaceId])).toEqual([
      ['space.default_changed', null],
      ['space.default_changed', 2],
    ]);
    expect((await http.put('/api/admin/default-space').send({ spaceId: 99 })).status).toBe(404);
    for (const spaceId of [undefined, null, 0, 1.5, 'dos']) expect((await http.put('/api/admin/default-space').send({ spaceId })).status).toBe(400);
    await app?.close();

    const already = await start({ defaultSpace: 2 });
    expect((await already.http.put('/api/admin/default-space').send({ spaceId: 2 })).body).toMatchObject({ isDefault: true });
    expect([already.db.instanceSetting.upsert.mock.calls, already.audit.events]).toEqual([[], []]);
    await app?.close();

    const suspended = await start({ status: 'SUSPENDED' });
    const refused = await suspended.http.put('/api/admin/default-space').send({ spaceId: 2 });
    expect([refused.status, said(refused)]).toEqual([409, 'El espacio está suspendido: reactívalo antes de hacerlo el predeterminado.']);
    expect(suspended.db.instanceSetting.upsert).not.toHaveBeenCalled();
  });

  it('delete a space whose name is typed, with an answer before anything of it goes', async () => {
    const { http, told, audit, db } = await start();

    for (const name of [undefined, '', 'equipo norte', 'Equipo', 'equipo-norte']) {
      const refused = await http.delete('/api/admin/spaces/2').send({ name });
      expect(refused.status).toBe(400);
      if (name) expect(said(refused)).toBe('El nombre no es el del espacio. Para eliminarlo, escribe «Equipo Norte».');
    }
    expect([db.space.update.mock.calls, audit.events, told]).toEqual([[], [], []]);

    const answer = await http.delete('/api/admin/spaces/2').send({ name: ' Equipo Norte ' });

    expect([answer.status, answer.body]).toEqual([202, expect.objectContaining({ id: 2, deleting: true, isDefault: false, members: 3, cases: 7 })]);
    expect(audit.events).toEqual([
      { action: 'space.deleted', target: { type: 'space', id: 2 }, details: { slug: 'equipo-norte', name: 'Equipo Norte', members: 3, cases: 7 }, spaceId: null },
      expect.objectContaining({ action: 'space.deleted', spaceId: 2 }),
    ]);
    // Its streams end first, and nobody loses their session.
    expect(told).toEqual(['2 closed', '2 purged']);
    expect((await http.delete('/api/admin/spaces/99').send({ name: 'Equipo Norte' })).status).toBe(404);
  });

  it('neither suspend nor delete the default space, until another one is', async () => {
    const { http, told, audit, db } = await start({ defaultSpace: 2 });

    const suspended = await http.patch('/api/admin/spaces/2').send({ name: 'Otro nombre', status: 'SUSPENDED' });
    const deleted = await http.delete('/api/admin/spaces/2').send({ name: 'Equipo Norte' });

    expect([suspended.status, said(suspended)]).toEqual([409, 'No se puede suspender el espacio predeterminado. Elige antes otro espacio como predeterminado.']);
    expect([deleted.status, said(deleted)]).toEqual([409, 'No se puede eliminar el espacio predeterminado. Elige antes otro espacio como predeterminado.']);
    expect([db.space.update.mock.calls, audit.events, told]).toEqual([[], [], []]);
  });

  it('say which roles a space has, without going in to it', async () => {
    const { http, told, audit } = await start();

    const answer = await http.get('/api/admin/spaces/2/roles');

    expect([answer.status, answer.body]).toEqual([200, [ROLE]]);
    expect([told, audit.events]).toEqual([[], []]);
    const missing = await http.get('/api/admin/spaces/99/roles');
    expect([missing.status, said(missing)]).toEqual([404, 'El espacio no existe']);
  });

  it('leave a member with the role they had as they were, deactivated by their space included', async () => {
    const { http, told, audit, db } = await start();

    const answer = await http.put('/api/admin/spaces/2/members/5').send({ roleId: 4 });

    expect([answer.status, answer.body]).toEqual([200, expect.objectContaining({ id: 5, username: 'ana', active: false, role: 'AGENT' })]);
    expect([told, audit.events, db.membership.update.mock.calls]).toEqual([[], [], []]);
    for (const roleId of [undefined, 0, 'uno']) expect((await http.put('/api/admin/spaces/2/members/5').send({ roleId })).status).toBe(400);
  });

  it('take a member out, with nothing to answer', async () => {
    const { http, told } = await start();

    const answer = await http.delete('/api/admin/spaces/2/members/5');

    expect([answer.status, answer.text]).toEqual([204, '']);
    expect(told).toEqual(['5 out']);
  });

  it('take only numbers as ids', async () => {
    const { http } = await start();

    expect((await http.put('/api/admin/spaces/norte/members/5').send({ roleId: 4 })).status).toBe(400);
    expect((await http.delete('/api/admin/spaces/2/members/ana')).status).toBe(400);
  });
});
