import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PermissionsGuard } from '../common/auth';
import { ADMIN_USER, fakeTenantPrisma, said, spaceGuard, spaceTable, startedApp, storedSpace, testUser } from '../common/testing';
import { SpaceExporter } from '../spaces/export/space-exporter';
import type { ExportOptions } from '../spaces/export/space-exporter';
import { SpaceExports } from '../spaces/export/space-exports';
import type { ExportJob } from '../spaces/export/space-exports';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { exportsDir } from '../tickets/attachment-files';
import { AdminExportsController } from './admin-exports.controller';

// What the routes take and answer, over an exporter that writes a text. What a package has, on a real
// PostgreSQL: database/space-package.db-spec.ts.

const SUPERADMIN = testUser({ superadmin: true, space: null, role: null, spaceRole: null });
const CONTENT = 'el contenido de un paquete';
const PASSPHRASE = 'una frase larga de prueba';

describe('the routes of the exports, for a superadmin', () => {
  const saved = process.env.UPLOAD_DIR;
  let app: INestApplication<App> | undefined;
  let asked: ExportOptions[];

  beforeAll(async () => (process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'soporte-exportar-'))));
  afterAll(async () => {
    await rm(process.env.UPLOAD_DIR!, { recursive: true, force: true });
    if (saved === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = saved;
  });
  afterEach(() => app?.close());

  async function start(user = SUPERADMIN) {
    asked = [];
    const exporter = {
      export: async (id: number, options: ExportOptions) => {
        asked.push(options);
        await mkdir(options.folder, { recursive: true });
        const name = `soporte-espacio-${id}.zip${options.passphrase ? '.cifrado' : ''}`;
        await writeFile(join(options.folder, name), CONTENT);
        return { path: join(options.folder, name), name, bytes: CONTENT.length, cases: 3, attachments: 2, missingFiles: 0 };
      },
    };
    const db = fakeTenantPrisma({ space: spaceTable(storedSpace(1), storedSpace(2, { status: 'SUSPENDED' })) });
    const moduleRef = await Test.createTestingModule({
      controllers: [AdminExportsController],
      providers: [
        SpaceExports,
        { provide: SpaceExporter, useValue: exporter },
        { provide: TenantPrisma, useValue: db.client },
        { provide: APP_GUARD, useValue: spaceGuard(1, user) },
        { provide: APP_GUARD, useClass: PermissionsGuard },
      ],
    }).compile();
    app = await startedApp(moduleRef);
    return { http: request(app.getHttpServer()), exports: app.get(SpaceExports) };
  }

  it('are closed to the administrator of a space', async () => {
    const { http } = await start(ADMIN_USER);
    const answers = [
      await http.get('/api/admin/exports'),
      await http.post('/api/admin/exports').send({ spaceId: 1 }),
      await http.get('/api/admin/exports/uno'),
      await http.get('/api/admin/exports/uno/file'),
      await http.delete('/api/admin/exports/uno'),
    ];
    expect(answers.map((answer) => [answer.status, said(answer)])).toEqual(answers.map(() => [403, 'Solo un superadministrador puede hacer esto.']));
    expect(asked).toEqual([]);
  });

  it('prepare the package of a space, a suspended one too, and give it as a file', async () => {
    const { http, exports } = await start();
    const begun = await http.post('/api/admin/exports').send({ spaceId: 2 });
    expect([begun.status, begun.body]).toEqual([202, expect.objectContaining({ space: { id: 2, slug: 'espacio-2', name: 'Espacio 2' }, encrypted: false })]);
    const { id } = begun.body as ExportJob;
    await exports.settled();

    expect((await http.get(`/api/admin/exports/${id}`)).body).toMatchObject({ id, state: 'ready', file: { bytes: CONTENT.length, cases: 3 } });
    expect((await http.get('/api/admin/exports')).body).toEqual([expect.objectContaining({ id, state: 'ready' })]);
    const download = (range?: string) => {
      const sent = http.get(`/api/admin/exports/${id}/file`).responseType('blob');
      return range ? sent.set('Range', range) : sent;
    };
    const file = await download();
    expect([file.status, file.headers]).toEqual([
      200,
      expect.objectContaining({
        'content-type': 'application/zip',
        'content-disposition': 'attachment; filename="soporte-espacio-2.zip"',
        'content-length': String(CONTENT.length),
        // It has everything of a space: no browser keeps it but where the person said.
        'cache-control': 'no-store',
      }),
    ]);
    expect(String(file.body)).toBe(CONTENT);
    // A download that was cut goes on from where it was.
    const rest = await download('bytes=20-');
    expect([rest.status, String(rest.body)]).toEqual([206, CONTENT.slice(20)]);

    expect((await http.delete(`/api/admin/exports/${id}`)).status).toBe(204);
    for (const gone of [await http.get(`/api/admin/exports/${id}`), await http.get(`/api/admin/exports/${id}/file`), await http.delete(`/api/admin/exports/${id}`)]) {
      expect([gone.status, said(gone)]).toEqual([404, 'Esa exportación ya no está. Vuelve a exportar el espacio.']);
    }
  });

  it('say that the file is gone, and not where it was', async () => {
    const { http, exports } = await start();
    const { id } = (await http.post('/api/admin/exports').send({ spaceId: 1, passphrase: PASSPHRASE })).body as ExportJob;
    await exports.settled();
    await rm(exportsDir(), { recursive: true });
    const answer = await http.get(`/api/admin/exports/${id}/file`);
    expect([answer.status, answer.body]).toEqual([404, { statusCode: 404, error: 'Not Found', message: 'El archivo de esa exportación ya no está. Vuelve a exportar el espacio.' }]);
  });

  it('take a passphrase that is not easy to guess, and never say it', async () => {
    const { http, exports } = await start();
    for (const [body, message] of [
      [{ spaceId: 1, passphrase: 'corta' }, 'al menos 10 caracteres'],
      [{ spaceId: 1, passphrase: 'x'.repeat(201) }, 'no puede tener más de 200 caracteres'],
      [{ spaceId: 1, passwords: true }, 'cifrado con una frase de paso'],
      [{ spaceId: '1' }, 'debe ser un número entero'],
      [{ spaceId: 0 }, 'El espacio no existe'],
      [{}, 'El campo «spaceId» es obligatorio'],
    ] as const) {
      const answer = await http.post('/api/admin/exports').send(body);
      expect([answer.status, String(said(answer))]).toEqual([400, expect.stringContaining(message)]);
    }
    expect((await http.post('/api/admin/exports').send({ spaceId: 9 })).status).toBe(404);
    expect(asked).toEqual([]);

    const answer = await http.post('/api/admin/exports').send({ spaceId: 1, passphrase: PASSPHRASE, passwords: true });
    await exports.settled();
    expect(answer.body).toMatchObject({ encrypted: true, passwords: true });
    expect(asked).toEqual([expect.objectContaining({ passphrase: PASSPHRASE, passwords: true })]);
    expect(answer.text + (await http.get('/api/admin/exports')).text).not.toContain(PASSPHRASE);
    expect((await http.get(`/api/admin/exports/${(answer.body as ExportJob).id}/file`)).headers['content-type']).toBe('application/octet-stream');
  });
});
