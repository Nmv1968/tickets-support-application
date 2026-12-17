import { randomBytes } from 'node:crypto';
import { mkdir, rm, symlink } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PermissionsGuard } from '../common/auth';
import { ADMIN_USER, fakeTenantPrisma, said, spaceGuard, spaceTable, startedApp, storedSpace, testUser } from '../common/testing';
import { ImportFolder } from '../spaces/import/import-folder';
import { ImportPlanner } from '../spaces/import/import-plan';
import type { ImportAnswers } from '../spaces/import/import-plan';
import { ImportUploads, PART_BYTES } from '../spaces/import/import-uploads';
import type { ImportUpload } from '../spaces/import/import-uploads';
import { PgRestore } from '../spaces/import/pg-restore';
import { SourceOpener } from '../spaces/import/source-opener';
import { SpaceImporter } from '../spaces/import/space-importer';
import type { ImportOptions } from '../spaces/import/space-importer';
import { SpaceImports } from '../spaces/import/space-imports';
import type { ImportJob } from '../spaces/import/space-imports';
import { encrypted } from '../spaces/package/package-cipher';
import { packageEntries, sha256, testFolder, zipOf } from '../spaces/package/testing';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { AdminImportsController } from './admin-imports.controller';
import { AdminImportsService } from './admin-imports.service';

// What the routes take and answer, with real packages, over fake tables and an importer that writes nothing.
// What an import writes, on a real PostgreSQL: database/space-package.db-spec.ts.

const SUPERADMIN = testUser({ superadmin: true, space: null, role: null, spaceRole: null });
const PASSPHRASE = 'una frase larga de prueba';
const ANSWERS: ImportAnswers = {
  slug: 'equipo-norte',
  name: 'Equipo Norte',
  users: [
    { sourceId: 10, action: 'create', username: 'ana.norte' },
    { sourceId: 20, action: 'createInactive', username: 'asistente-norte', userId: null },
  ],
  assistantSourceId: 20,
};

describe('the routes of the imports, for a superadmin', () => {
  const saved = { ...process.env };
  let folder: Awaited<ReturnType<typeof testFolder>>;
  let app: INestApplication<App> | undefined;
  let began: ImportOptions[];
  let zip: Buffer;

  beforeAll(async () => {
    folder = await testFolder();
    process.env.UPLOAD_DIR = join(folder.path, 'uploads');
    process.env.IMPORT_DIR = join(folder.path, 'importar');
    await mkdir(process.env.IMPORT_DIR);
    zip = await zipOf(packageEntries());
    await folder.file(zip, 'importar/norte.zip');
  });
  afterAll(async () => {
    process.env = { ...saved };
    await folder.remove();
  });
  afterEach(async () => {
    await app?.close();
    jest.restoreAllMocks();
  });

  async function start(user = SUPERADMIN) {
    began = [];
    const importer = {
      recover: () => Promise.resolve(0),
      begin: (options: ImportOptions) => Promise.resolve(void began.push(options)),
      fill: () => Promise.resolve({ cases: 1 }),
    };
    const db = fakeTenantPrisma({
      space: spaceTable(storedSpace(1)),
      user: { findMany: jest.fn().mockResolvedValue([{ id: 7, username: 'ana', name: 'Ana de aquí', active: true, isSuperadmin: false, isAssistant: false }]) },
    });
    const moduleRef = await Test.createTestingModule({
      controllers: [AdminImportsController],
      providers: [
        AdminImportsService,
        ImportFolder,
        ImportPlanner,
        ImportUploads,
        PgRestore,
        SourceOpener,
        SpaceImports,
        { provide: SpaceImporter, useValue: importer },
        { provide: TenantPrisma, useValue: db.client },
        { provide: APP_GUARD, useValue: spaceGuard(1, user) },
        { provide: APP_GUARD, useClass: PermissionsGuard },
      ],
    }).compile();
    app = await startedApp(moduleRef);
    return { http: request(app.getHttpServer()), imports: app.get(SpaceImports) };
  }
  type Http = Awaited<ReturnType<typeof start>>['http'];

  const put = (http: Http, id: string, part: number | string, content: Buffer) =>
    http.put(`/api/admin/imports/uploads/${id}/parts/${part}`).set('Content-Type', 'application/octet-stream').send(content);
  const uploaded = async (http: Http, content: Buffer, name = 'norte.zip'): Promise<string> => {
    const begun = await http.post('/api/admin/imports/uploads').send({ name, size: content.length });
    expect([begun.status, begun.body]).toEqual([201, expect.objectContaining({ name, size: content.length, partSize: PART_BYTES, received: [] })]);
    const { id } = begun.body as ImportUpload;
    for (let part = 1; (part - 1) * PART_BYTES < content.length; part++) expect((await put(http, id, part, content.subarray((part - 1) * PART_BYTES, part * PART_BYTES))).status).toBe(204);
    return id;
  };

  it('are closed to the administrator of a space', async () => {
    const { http } = await start(ADMIN_USER);
    const answers = [
      await http.get('/api/admin/imports'),
      await http.post('/api/admin/imports').send({ file: 'norte.zip' }),
      await http.get('/api/admin/imports/files'),
      await http.post('/api/admin/imports/uploads').send({ name: 'norte.zip', size: 10 }),
      await http.get('/api/admin/imports/uploads/uno'),
      await put(http, 'uno', 1, Buffer.alloc(10)),
      await http.delete('/api/admin/imports/uploads/uno'),
      await http.get('/api/admin/imports/uno'),
      await http.post('/api/admin/imports/uno/passphrase').send({ passphrase: PASSPHRASE }),
      await http.post('/api/admin/imports/uno/start').send(ANSWERS),
      await http.delete('/api/admin/imports/uno'),
    ];
    expect(answers.map((answer) => [answer.status, said(answer)])).toEqual(answers.map(() => [403, 'Solo un superadministrador puede hacer esto.']));
  });

  it('make a space from a file of the folder of the server', async () => {
    const { http, imports } = await start();
    // Nothing yet: an empty answer.
    const none = await http.get('/api/admin/imports');
    expect([none.status, none.text]).toEqual([200, '']);
    const list = await http.get('/api/admin/imports/files');
    expect(list.body).toEqual([{ name: 'norte.zip', kind: 'file', bytes: zip.length, modifiedAt: expect.any(String) as string }]);

    const opened = await http.post('/api/admin/imports').send({ file: 'norte.zip' });
    expect([opened.status, opened.body]).toEqual([202, expect.objectContaining({ state: 'checking', source: { kind: 'folder', name: 'norte.zip' } })]);
    const { id } = opened.body as ImportJob;
    await imports.settled();
    const read = (await http.get(`/api/admin/imports/${id}`)).body as ImportJob;
    expect(read).toMatchObject({ state: 'ready', preview: { kind: 'package', nextCode: 'SOP-00016', suggestedSlug: 'soporte' } });
    expect(read.preview?.users.map(({ username, taken, suggestion }) => [username, taken?.id ?? null, suggestion.action])).toEqual([
      ['ana', 7, null],
      ['asistente', null, 'create'],
    ]);
    expect((await http.get('/api/admin/imports')).body).toEqual(read);
    // Another one waits for this one to end.
    expect((await http.post('/api/admin/imports').send({ file: 'norte.zip' })).status).toBe(409);

    const started = await http.post(`/api/admin/imports/${id}/start`).send(ANSWERS);
    expect([started.status, (started.body as ImportJob).state]).toEqual([202, 'importing']);
    expect(began).toEqual([expect.objectContaining({ answers: ANSWERS, origin: 'console' })]);
    await imports.settled();
    expect((await http.get(`/api/admin/imports/${id}`)).body).toMatchObject({ state: 'done', result: { cases: 1 } });
    expect((await http.delete(`/api/admin/imports/${id}`)).status).toBe(204);
    expect((await http.get(`/api/admin/imports/${id}`)).status).toBe(404);
  });

  it('take a file in parts, and go on with one that was cut', async () => {
    const { http, imports } = await start();
    const large = await zipOf(packageEntries({ files: { '11111111-2222-3333-4444-555555555555.txt': randomBytes(PART_BYTES) } }));
    const { id } = (await http.post('/api/admin/imports/uploads').send({ name: 'grande.zip', size: large.length })).body as ImportUpload;
    const partOf = (part: number) => large.subarray((part - 1) * PART_BYTES, part * PART_BYTES);
    expect((await put(http, id, 2, partOf(2)).set('X-Part-Sha256', sha256(partOf(2)))).status).toBe(204);

    // A connection that ends in the middle of the first part.
    const { port } = (app!.getHttpServer() as unknown as Server).listen(0).address() as AddressInfo;
    await new Promise<void>((resolve) => {
      const cut = httpRequest({ port, method: 'PUT', path: `/api/admin/imports/uploads/${id}/parts/1`, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': PART_BYTES } });
      cut.on('error', () => resolve());
      cut.write(partOf(1).subarray(0, 100_000), () => setTimeout(() => cut.destroy(new Error('se cortó')), 50));
    });

    expect((await http.get(`/api/admin/imports/uploads/${id}`)).body).toMatchObject({ received: [2] });
    expect((await http.post('/api/admin/imports').send({ uploadId: id })).status).toBe(409);
    expect((await put(http, id, 2, partOf(2)).set('X-Part-Sha256', sha256(partOf(1)))).status).toBe(400);
    expect((await put(http, id, 1, partOf(1))).status).toBe(204);

    const opened = await http.post('/api/admin/imports').send({ uploadId: id });
    expect([opened.status, (opened.body as ImportJob).source]).toEqual([202, { kind: 'upload', name: 'grande.zip' }]);
    await imports.settled();
    // Every sha256 of the package is right.
    expect((await http.get('/api/admin/imports')).body).toMatchObject({ state: 'ready', preview: { attachments: { found: 1, bytes: PART_BYTES } } });
    // Cancelled, the file goes with it.
    expect((await http.delete(`/api/admin/imports/${(opened.body as ImportJob).id}`)).status).toBe(204);
    expect((await http.get(`/api/admin/imports/uploads/${id}`)).status).toBe(404);
  });

  it('ask for the passphrase of an encrypted package, or take it with the file', async () => {
    const { http, imports } = await start();
    const logged = jest.spyOn(Logger.prototype, 'error');
    const parts: Buffer[] = [];
    for await (const part of encrypted(
      (async function* () {
        yield await Promise.resolve(zip);
      })(),
      PASSPHRASE,
    ))
      parts.push(part);
    const content = Buffer.concat(parts);

    const { id } = (await http.post('/api/admin/imports').send({ uploadId: await uploaded(http, content, 'norte.zip.cifrado') })).body as ImportJob;
    await imports.settled();
    expect((await http.get(`/api/admin/imports/${id}`)).body).toMatchObject({ state: 'locked', error: { code: 'PASSPHRASE_REQUIRED' } });
    for (const [passphrase, state] of [
      ['no es esta', 'locked'],
      [PASSPHRASE, 'ready'],
    ]) {
      const answer = await http.post(`/api/admin/imports/${id}/passphrase`).send({ passphrase });
      expect([answer.status, (answer.body as ImportJob).state]).toEqual([202, 'checking']);
      await imports.settled();
      const job = await http.get(`/api/admin/imports/${id}`);
      expect(job.body).toMatchObject({ state });
      expect(job.text).not.toContain(passphrase);
    }
    await http.delete(`/api/admin/imports/${id}`);

    const again = await http.post('/api/admin/imports').send({ uploadId: await uploaded(http, content), passphrase: PASSPHRASE });
    await imports.settled();
    expect((await http.get(`/api/admin/imports/${(again.body as ImportJob).id}`)).body).toMatchObject({ state: 'ready' });
    expect(logged).not.toHaveBeenCalled();
    await http.delete(`/api/admin/imports/${(again.body as ImportJob).id}`);
  });

  it('refuse what cannot be a file to import', async () => {
    const { http } = await start();
    await symlink(join(folder.path, 'importar'), join(folder.path, 'importar', 'enlace.zip'), 'junction');
    try {
      for (const file of ['../norte.zip', 'importar/norte.zip', 'no-esta.zip', '.gitkeep', 'enlace.zip', join(folder.path, 'importar', 'norte.zip')]) {
        const answer = await http.post('/api/admin/imports').send({ file });
        expect([file, answer.status, said(answer)]).toEqual([file, 404, 'Ese archivo no está en la carpeta de importación del servidor.']);
      }
    } finally {
      await rm(join(folder.path, 'importar', 'enlace.zip'));
    }
    for (const body of [{}, { file: 'norte.zip', uploadId: 'uno' }, { file: '' }]) {
      const answer = await http.post('/api/admin/imports').send(body);
      expect([answer.status, said(answer)]).toEqual([400, 'Di qué archivo se importa: uno que subiste, o uno de la carpeta de importación del servidor.']);
    }
    for (const [body, status, message] of [
      [{ name: 'norte.zip', size: 0 }, 400, 'El archivo está vacío'],
      [{ name: 'nor\0te.zip', size: 10 }, 400, 'El nombre del archivo tiene caracteres que no se admiten'],
      [{ name: 'norte.zip', size: 2 ** 40 }, 413, 'más de 20 GB'],
    ] as const) {
      const answer = await http.post('/api/admin/imports/uploads').send(body);
      expect([answer.status, String(said(answer))]).toEqual([status, expect.stringContaining(message)]);
    }
    const { id } = (await http.post('/api/admin/imports/uploads').send({ name: 'fotos.rar', size: 10 })).body as ImportUpload;
    for (const part of ['0', '2', '-1', '1.5', 'x']) expect((await put(http, id, part, Buffer.alloc(10))).status).toBe(400);
    // As a form or as a JSON, a parser would have read it before.
    expect((await http.put(`/api/admin/imports/uploads/${id}/parts/1`).send({ a: 12 })).status).toBe(400);
    expect((await put(http, id, 1, Buffer.from('Rar!456789'))).status).toBe(422);
    expect((await http.get(`/api/admin/imports/uploads/${id}`)).status).toBe(404);
  });

  it('take the answers for as many users as a file has', async () => {
    const { http, imports } = await start();
    const { id } = (await http.post('/api/admin/imports').send({ file: 'norte.zip' })).body as ImportJob;
    await imports.settled();
    const users = Array.from({ length: 5000 }, (_, index) => ({ sourceId: index + 1, action: 'create' as const, username: `persona.con.un.nombre.largo.${index + 1}` }));
    const answer = await http.post(`/api/admin/imports/${id}/start`).send({ ...ANSWERS, users });
    expect([answer.status, began[0].answers.users.length]).toEqual([202, 5000]);

    // Only there.
    expect((await http.post('/api/admin/imports').send({ users })).status).toBe(413);
    for (const [body, message] of [
      [{ ...ANSWERS, slug: 'Equipo Norte' }, 'El identificador del espacio'],
      [{ ...ANSWERS, users: [{ sourceId: 10, action: 'borrar' }] }, 'Lo que se hace con un usuario'],
      [{ ...ANSWERS, users: [{ sourceId: 10, action: 'create', passwordHash: 'x' }] }, 'El campo «users.0.passwordHash» no se admite'],
      [{ ...ANSWERS, assistantSourceId: undefined }, 'El campo «assistantSourceId» es obligatorio'],
    ] as const) {
      const refused = await http.post(`/api/admin/imports/${id}/start`).send(body);
      expect([refused.status, String(said(refused))]).toEqual([400, expect.stringContaining(message)]);
    }
    expect((await http.post('/api/admin/imports/otra/start').send({ ...ANSWERS, assistantSourceId: null })).status).toBe(404);
  });
});
