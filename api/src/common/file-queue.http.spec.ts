import { Global, Module } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuditService } from '../audit/audit.service';
import { DashboardModule } from '../dashboard/dashboard.module';
import { EventsModule } from '../events/events.module';
import { SettingsService } from '../settings/settings.service';
import type { SessionUser } from '../spaces/access';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { TransferModule } from '../transfer/transfer.module';
import { MAX_FILES } from './file-queue';
import { caseTables, fakeAudit, fakeTenantPrisma, spaceGuard, spaceTable, startedApp, storedMembership, storedSpace, storedUser } from './testing';

// Every route that keeps the cases of a file in memory, or draws a PDF, takes its turn in one queue, through
// the real modules: two queues, one for each module, would be two files at once.
describe('the routes that make or read a file of cases', () => {
  let app: INestApplication<App>;
  /** What each of them asked the database for first, in order. */
  let started: string[];
  /** Lets the first one go on. */
  let open: () => void;
  /** The user of every request, as stored. */
  let account: SessionUser;
  const uploads = process.env.UPLOAD_DIR;

  beforeEach(async () => {
    started = [];
    account = storedUser();
    process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'soporte-cola-'));
    const gate = new Promise<void>((resolve) => (open = resolve));
    const tables = caseTables([]);
    const begins = async (name: string): Promise<void> => {
      started.push(name);
      await gate;
    };
    tables.ticket.count.mockImplementation(() => begins('archivo').then(() => 0));
    tables.company.findMany.mockImplementation(() => begins('importación').then(() => []));
    const tenant = fakeTenantPrisma({
      ...tables,
      setting: { findMany: () => Promise.resolve([]) },
      user: { findUnique: () => Promise.resolve(account) },
      space: spaceTable(storedSpace()),
    }).client;

    @Global()
    @Module({
      providers: [
        { provide: TenantPrisma, useValue: tenant },
        { provide: AuditService, useValue: fakeAudit().service },
        { provide: APP_GUARD, useValue: spaceGuard() },
      ],
      exports: [TenantPrisma, AuditService],
    })
    class GlobalsModule {}

    const moduleRef = await Test.createTestingModule({ imports: [GlobalsModule, TransferModule, DashboardModule] })
      .overrideModule(EventsModule)
      .useModule(class {})
      .overrideProvider(SettingsService)
      .useValue({ reminderRules: () => Promise.resolve({ staleBefore: null, promiseSoonDays: 0 }) })
      .compile();
    app = await startedApp(moduleRef);
  });
  afterEach(async () => {
    await app.close();
    await rm(process.env.UPLOAD_DIR!, { recursive: true, force: true });
    process.env.UPLOAD_DIR = uploads;
    if (uploads === undefined) delete process.env.UPLOAD_DIR;
  });

  const get = (path: string) => request(app.getHttpServer()).get(`/api/${path}`);
  const asked = () => new Promise((resolve) => setTimeout(resolve, 100));
  const sheet = Buffer.from('Empresa,Descripción\nACME,No abre la factura');
  const preview = () => request(app.getHttpServer()).post('/api/import?dryRun=1').attach('file', sheet, 'casos.csv');

  it('do it one at a time, and answer 429 with Retry-After to one too many of the space', async () => {
    const requests = [() => get('export/xlsx'), () => get('export/pdf'), () => get('dashboard/export/xlsx'), preview, () => get('export/xlsx')];
    expect(requests).toHaveLength(MAX_FILES);
    const answers: Promise<request.Response>[] = [];
    for (const send of requests) {
      answers.push(send().then((answer) => answer));
      await asked();
    }
    expect(started).toEqual(['archivo']);

    for (const path of ['export/xlsx', 'export/pdf', 'dashboard/export/xlsx', 'dashboard/export/pdf']) {
      const refused = await get(path);
      expect([refused.status, refused.headers['retry-after'], refused.body]).toEqual([
        429,
        '10',
        { statusCode: 429, message: 'El equipo ya tiene 5 archivos en proceso. Espera a que termine alguno e intenta de nuevo.' },
      ]);
    }
    // The numbers of the screen keep no case: they take no turn.
    expect((await get('dashboard')).status).toBe(200);

    open();
    expect((await Promise.all(answers)).map(({ status }) => status)).toEqual(Array(MAX_FILES).fill(200));
    expect(started).toEqual(['archivo', 'archivo', 'archivo', 'importación', 'archivo']);
  });

  it.each([
    ['is no longer in the space', storedUser({ memberships: [] }), [401, 401, 401, 401]],
    // What each route asks, with nothing of it written twice. They may still see the dashboard, and the cases.
    [
      'may no longer export nor import',
      storedUser({ memberships: [storedMembership('AGENT', { role: { id: 9, name: 'Lectura', systemKey: null, permissions: ['CASOS_VER', 'DASHBOARD_VER'] } })] }),
      [403, 403, 403, 403],
    ],
  ])('look again at who asked when their turn comes: nothing is read for who %s', async (_what, now, statuses) => {
    const ahead = get('export/xlsx').then((answer) => answer);
    await asked();
    const waiting = [get('export/xlsx'), get('export/pdf'), get('dashboard/export/xlsx'), preview()].map((sent) => sent.then((answer) => answer));
    await asked();

    account = now;
    open();

    expect((await ahead).status).toBe(200);
    expect((await Promise.all(waiting)).map(({ status }) => status)).toEqual(statuses);
    expect(started).toEqual(['archivo']);
  });

  const kept = () => readdir(join(process.env.UPLOAD_DIR!, '.incoming'));

  // nginx closes the connection of who stopped waiting, and its own when it gets tired of it.
  it('make nothing for who left while they waited, and give their place to another', async () => {
    const ahead = get('export/xlsx').then((answer) => answer);
    await asked();
    const left = [get('export/xlsx'), get('export/pdf'), get('dashboard/export/pdf'), preview()];
    const gone = left.map((sent) => sent.then(() => 'answered').catch(() => 'left'));
    await asked();
    expect(await kept()).toHaveLength(1);

    for (const sent of left) void sent.abort();
    await asked();
    const after = [get('export/xlsx'), preview()].map((sent) => sent.then((answer) => answer));
    await asked();
    open();

    expect((await Promise.all([ahead, ...after])).map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(await Promise.all(gone)).toEqual(['left', 'left', 'left', 'left']);
    expect(started).toEqual(['archivo', 'archivo', 'importación']);
    expect(await kept()).toEqual([]);
  });

  it('keep the sheet of an import on disk while it waits, and take it away with the answer, refused or not', async () => {
    const ahead = Array.from({ length: MAX_FILES - 1 }, () => get('export/xlsx').then((answer) => answer));
    await asked();
    const waiting = preview().then((answer) => answer);
    await asked();
    expect(await kept()).toHaveLength(1);

    expect((await preview()).status).toBe(429);
    expect(await kept()).toHaveLength(1);

    open();
    expect((await waiting).status).toBe(200);
    await Promise.all(ahead);
    expect(await kept()).toEqual([]);
  });
});
