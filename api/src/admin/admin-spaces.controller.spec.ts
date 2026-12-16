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
import { AdminSpacesController } from './admin-spaces.controller';
import { AdminSpacesService, NO_ROW_SECURITY_MESSAGE } from './admin-spaces.service';

// What the routes take and answer, over fake tables. What is written, on a real PostgreSQL:
// database/admin-spaces.db-spec.ts.

const SUPERADMIN = testUser({ superadmin: true, space: null, role: null, spaceRole: null });
const ROLE = { id: 4, name: 'Agente', systemKey: 'AGENT' as const };

describe('the routes of the spaces, for a superadmin', () => {
  let app: INestApplication<App> | undefined;
  afterEach(() => app?.close());

  async function start({ user = SUPERADMIN, bypass = false } = {}) {
    const space = { id: 2, slug: 'equipo-norte', name: 'Equipo Norte', status: 'ACTIVE', createdAt: new Date(0), suspendedAt: null };
    const ana = { username: 'ana', name: 'Ana', passwordHash: null, isSuperadmin: false, isAssistant: false };
    const member = { userId: 5, active: false, removedAt: null, role: ROLE, user: { id: 5, ...ana } };
    const db = fakeTenantPrisma({
      space: {
        create: jest.fn().mockResolvedValue(space),
        findMany: jest.fn().mockResolvedValue([space]),
        findUnique: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve(where.id === 2 ? space : null)),
        update: jest.fn(({ data }: { data: object }) => Promise.resolve({ ...space, ...data })),
      },
      user: { findUnique: jest.fn().mockResolvedValue(ana) },
      spaceRole: { findUnique: jest.fn().mockResolvedValue(ROLE), findFirst: jest.fn().mockResolvedValue(ROLE) },
      membership: {
        findUnique: jest.fn().mockResolvedValue(member),
        findUniqueOrThrow: jest.fn().mockResolvedValue(member),
        findFirst: jest.fn().mockResolvedValue(member),
        findFirstOrThrow: jest.fn().mockResolvedValue(member),
        update: jest.fn().mockResolvedValue(member),
        create: jest.fn().mockResolvedValue(member),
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
    const moduleRef = await Test.createTestingModule({
      controllers: [AdminSpacesController],
      providers: [
        AdminSpacesService,
        { provide: TenantPrisma, useValue: db.client },
        { provide: SpaceProvisioner, useValue: provisioner },
        { provide: EventsService, useValue: events },
        { provide: AuditService, useValue: audit.service },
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
      await http.put('/api/admin/spaces/2/members/5').send({ roleId: 4 }),
      await http.delete('/api/admin/spaces/2/members/5'),
    ];

    expect(answers.map((answer) => [answer.status, said(answer)])).toEqual(answers.map(() => [403, 'Solo un superadministrador puede hacer esto.']));
    expect(db.tenantTransaction).not.toHaveBeenCalled();
  });

  it('make a space with a plain identifier, and list them', async () => {
    const { http, db, provisioner } = await start();

    for (const slug of ['ab', 'equipo-norte', '2026', 'a1-b2-c3', 'x'.repeat(40)]) {
      expect((await http.post('/api/admin/spaces').send({ slug, name: 'Equipo Norte' })).status).toBe(201);
      expect(db.space.create).toHaveBeenLastCalledWith(expect.objectContaining({ data: { id: 2, slug, name: 'Equipo Norte', lastTicketNumber: 0 } }));
    }
    expect(provisioner.fill).toHaveBeenLastCalledWith(2);
    expect((await http.get('/api/admin/spaces')).body).toEqual([
      { id: 2, slug: 'equipo-norte', name: 'Equipo Norte', status: 'ACTIVE', createdAt: '1970-01-01T00:00:00.000Z', suspendedAt: null },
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
