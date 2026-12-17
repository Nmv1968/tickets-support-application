import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../app.module';
import { said, startedApp } from '../common/testing';
import type { ExportJob } from '../spaces/export/space-exports';
import type { ImportAnswers } from '../spaces/import/import-plan';
import { PART_BYTES, uploadsDir } from '../spaces/import/import-uploads';
import type { ImportUpload } from '../spaces/import/import-uploads';
import { SpaceImporter } from '../spaces/import/space-importer';
import type { ImportWork } from '../spaces/import/space-importer';
import type { ImportJob } from '../spaces/import/space-imports';
import { exportsDir } from '../tickets/attachment-files';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// Taking a space out and making another one from it as the console does (docs/multi-tenant.md 6.2): the whole
// API, its start included, over HTTP, on a real PostgreSQL and as the role it connects as. What each column and
// each file becomes: space-package.db-spec.ts. Run with `npm run test:db` (see database/testing.ts).

// Published as ES modules only (see app.http.spec.ts); what the API reads from the environment is set below.
jest.mock('@nestjs/config', () => ({ ConfigModule: { forRoot: () => ({ module: class ConfigModule {} }) } }));

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

const PASSWORD = 'clave-inventada-de-prueba';
const PASSPHRASE = 'una frase larga de prueba';
const FILE = randomBytes(PART_BYTES + 1000);
const sha256 = (content: Buffer): string => createHash('sha256').update(content).digest('hex');

describeDatabase(__filename, 'the export and the import of the console', () => {
  let db: TestDatabase | undefined;
  let owner: PrismaClient;
  let app: INestApplication<App>;
  let token: string;
  let folder: string;
  const saved = { ...process.env };

  const start = async () => {
    app = await startedApp(await Test.createTestingModule({ imports: [AppModule] }).compile());
    const login = await http().post('/api/auth/login').send({ username: 'admin', password: PASSWORD });
    token = (login.body as { token: string }).token;
  };
  const http = () => request(app.getHttpServer());
  const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, space?: string) => {
    const sent = http()[method](`/api/${path}`).set('Authorization', `Bearer ${token}`);
    return space ? sent.set('X-Space', space) : sent;
  };
  /** Asks for a job until it is not at it any more, as the console does. */
  const until = async <T extends { state: string }>(path: string, working: string[]): Promise<T> => {
    for (;;) {
      const job = (await call('get', path)).body as T;
      if (!working.includes(job.state)) return job;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const upload = async (content: Buffer, name: string): Promise<string> => {
    const { id, partSize } = (await call('post', 'admin/imports/uploads').send({ name, size: content.length })).body as ImportUpload;
    for (let start = 0; start < content.length; start += partSize) {
      const part = await call('put', `admin/imports/uploads/${id}/parts/${start / partSize + 1}`)
        .set('Content-Type', 'application/octet-stream')
        .send(content.subarray(start, start + partSize));
      expect(part.status).toBe(204);
    }
    return id;
  };
  const answers = (job: ImportJob, slug: string, admin: Partial<ImportAnswers['users'][number]>): ImportAnswers => ({
    slug,
    name: `Equipo ${slug}`,
    users: job.preview!.users.map(({ sourceId, username, suggestion }) => ({ sourceId, action: suggestion.action ?? 'create', username: suggestion.username, ...(username === 'admin' && admin) })),
    assistantSourceId: null,
  });

  beforeAll(async () => {
    db = await createTestDatabase('spacetransfer');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    folder = await mkdtemp(join(tmpdir(), 'soporte-consola-'));
    Object.assign(process.env, {
      DATABASE_URL: await db.apiUrl(),
      JWT_SECRET: 'secreto-inventado-de-las-sesiones-de-prueba',
      APP_SECRET: 'secreto-inventado-de-las-claves-de-prueba',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: PASSWORD,
      MCP_PASSWORD: '',
      UPLOAD_DIR: join(folder, 'uploads'),
    });
    await start();

    const company = await call('post', 'companies').send({ name: 'Empresa Ficticia' });
    expect(company.status).toBe(201);
    for (const description of ['No imprime', 'No abre']) {
      const ticket = await call('post', 'tickets').send({ date: '2026-12-01', companyId: (company.body as { id: number }).id, description });
      expect(ticket.status).toBe(201);
    }
    expect((await call('post', 'tickets/1/attachments').attach('files', FILE, 'captura.bin')).status).toBe(201);
    expect((await call('post', 'users').send({ username: 'ana', name: 'Ana Prueba', password: PASSWORD })).status).toBe(201);
  }, SLOW_MS);

  afterAll(async () => {
    await app?.close();
    process.env = { ...saved };
    await owner?.$disconnect();
    await db?.drop();
    if (folder) await rm(folder, { recursive: true, force: true });
  }, SLOW_MS);

  let content: Buffer;

  it('takes a space out, encrypted, and makes another one from it', async () => {
    const { id } = (await call('post', 'admin/exports').send({ spaceId: 1, passphrase: PASSPHRASE, passwords: true })).body as ExportJob;
    const ready = await until<ExportJob>(`admin/exports/${id}`, ['preparing']);
    expect(ready).toMatchObject({ state: 'ready', file: { cases: 2, attachments: 1, missingFiles: 0 }, error: null });
    const file = await call('get', `admin/exports/${id}/file`).responseType('blob');
    content = file.body as Buffer;
    expect([file.status, content.length]).toEqual([200, ready.file!.bytes]);
    expect((await call('delete', `admin/exports/${id}`)).status).toBe(204);
    expect(await readdir(exportsDir())).toEqual([]);

    const opened = await call('post', 'admin/imports').send({ uploadId: await upload(content, ready.file!.name) });
    const path = `admin/imports/${(opened.body as ImportJob).id}`;
    expect(await until(path, ['checking'])).toMatchObject({ state: 'locked', error: { code: 'PASSPHRASE_REQUIRED' } });
    await call('post', `${path}/passphrase`).send({ passphrase: PASSPHRASE });
    const read = await until<ImportJob>(path, ['checking']);
    const preview = { nextCode: 'SOP-00003', passwords: true, users: [{ username: 'admin', taken: { username: 'admin', superadmin: true }, suggestion: { action: null } }, { username: 'ana' }] };
    expect(read).toMatchObject({ state: 'ready', preview });

    // Refused, it waits for other answers.
    for (const [body, status, message] of [
      [answers(read, 'copia', { username: 'admin' }), 409, '«admin»'],
      [{ ...answers(read, 'copia', { username: 'otro' }), users: [] }, 400, 'cada usuario'],
    ] as const) {
      const refused = await call('post', `${path}/start`).send(body);
      expect([refused.status, String(said(refused))]).toEqual([status, expect.stringContaining(message)]);
    }
    const started = await call('post', `${path}/start`).send(answers(read, 'copia', { username: 'admin.copia' }));
    expect(started.status).toBe(202);
    const done = await until<ImportJob>(path, ['importing']);
    expect(done).toMatchObject({ state: 'done', result: { cases: 2, attachments: 1, nextCode: 'SOP-00003', users: { created: 2, withoutPassword: ['admin.copia'] } } });
    // The file goes with the import that read it.
    expect(await readdir(uploadsDir())).toEqual([]);

    const list = (await call('get', 'tickets', 'copia')).body as { items: { id: number; code: string; description: string }[] };
    expect(list.items.map(({ code, description }) => [code, description]).sort()).toEqual([
      ['SOP-00001', 'No imprime'],
      ['SOP-00002', 'No abre'],
    ]);
    const { attachments } = (await call('get', `tickets/${list.items.find(({ code }) => code === 'SOP-00001')!.id}`, 'copia')).body as { attachments: { id: number }[] };
    const copy = await call('get', `attachments/${attachments[0].id}`, 'copia').responseType('blob');
    expect(sha256(copy.body as Buffer)).toBe(sha256(FILE));
    // With the password she had there. The one of a superadmin does not travel.
    expect((await http().post('/api/auth/login').send({ username: 'ana-2', password: PASSWORD })).body).toMatchObject({ space: { slug: 'copia' } });
    expect((await http().post('/api/auth/login').send({ username: 'admin.copia', password: PASSWORD })).status).toBe(401);

    const audit = (await call('get', 'admin/audit')).body as { items: { action: string; ip: string | null }[] };
    const actions = audit.items.filter(({ action }) => /^space\.(?:import|export)/.test(action));
    expect(actions.length).toBeGreaterThan(0);
    for (const { ip } of actions) expect(ip).not.toBeNull();
    expect(JSON.stringify(audit)).not.toContain(PASSPHRASE);
  }, SLOW_MS);

  it('undoes at the next start the import that a stop cut, with the files that were arriving', async () => {
    const opened = await call('post', 'admin/imports').send({ uploadId: await upload(content, 'paquete.zip.cifrado'), passphrase: PASSPHRASE });
    const path = `admin/imports/${(opened.body as ImportJob).id}`;
    const read = await until<ImportJob>(path, ['checking']);
    // It stops once the space is there, and before anything is in it.
    let stopped: ImportWork | undefined;
    jest.spyOn(app.get(SpaceImporter), 'fill').mockImplementation((work) => {
      stopped = work;
      return new Promise(() => undefined);
    });
    expect((await call('post', `${path}/start`).send(answers(read, 'cortada', { username: 'admin.cortada' }))).status).toBe(202);
    const { id: arriving } = (await call('post', 'admin/imports/uploads').send({ name: 'otro.zip', size: 100 })).body as ImportUpload;
    const { id } = await owner.space.findUniqueOrThrow({ where: { slug: 'cortada' } });
    expect((await readdir(uploadsDir())).length).toBe(2);
    await app.close();
    // Nobody else will: the import that has it open never ends.
    await stopped?.options.source.close();

    await start();
    while (await owner.space.findUnique({ where: { id } })) await new Promise((resolve) => setTimeout(resolve, 50));
    const [failed] = await owner.auditLog.findMany({ where: { action: 'space.import_failed', targetId: String(id) } });
    expect(failed).toMatchObject({ actorUsername: 'system', details: expect.objectContaining({ reason: 'restart' }) as object });
    expect(await readdir(uploadsDir()).catch(() => [])).toEqual([]);
    expect((await call('get', path)).status).toBe(404);
    expect((await call('get', `admin/imports/uploads/${arriving}`)).status).toBe(404);
    expect((await call('get', 'admin/spaces')).body).toHaveLength(2);
  }, SLOW_MS);

  // Its process was killed with the API running: before, nobody could import until the API started again.
  it('waits for an import of the command line, and undoes it once it has been silent for ten minutes', async () => {
    const note = (minutes: number) => ({ origin: 'cli', slug: 'muerta', name: 'Equipo que no terminó', users: [], beat: Date.now() - minutes * 60_000 });
    const dead = await owner.space.create({ data: { slug: 'muerta', name: 'Equipo que no terminó', status: 'IMPORTING', lastTicketNumber: 0 } });
    const key = `spaceImport:${dead.id}`;
    await owner.instanceSetting.create({ data: { key, value: note(4) } });

    const opened = await call('post', 'admin/imports').send({ uploadId: await upload(content, 'paquete.zip.cifrado'), passphrase: PASSPHRASE });
    const path = `admin/imports/${(opened.body as ImportJob).id}`;
    const read = await until<ImportJob>(path, ['checking']);
    const wanted = answers(read, 'despues', { username: 'admin.despues' });
    const refused = await call('post', `${path}/start`).send(wanted);
    expect([refused.status, said(refused)]).toEqual([
      409,
      'La línea de comandos está importando el espacio «Equipo que no terminó». Espera a que termine. Si se interrumpió, lo que dejó se borra solo: inténtalo otra vez en 6 minutos.',
    ]);
    expect(await owner.space.findUnique({ where: { id: dead.id } })).toMatchObject({ status: 'IMPORTING', deletedAt: null });

    await owner.instanceSetting.update({ where: { key }, data: { value: note(11) } });
    expect((await call('post', `${path}/start`).send(wanted)).status).toBe(202);
    expect(await until<ImportJob>(path, ['importing'])).toMatchObject({ state: 'done', result: { cases: 2 } });
    expect(await owner.instanceSetting.count({ where: { key } })).toBe(0);
    expect(await owner.space.findUnique({ where: { id: dead.id } })).toBeNull();
    expect((await owner.auditLog.findMany({ where: { action: 'space.import_failed', targetId: String(dead.id) } }))[0]).toMatchObject({ actorUsername: 'system', details: expect.objectContaining({ reason: 'restart' }) as object });
  }, SLOW_MS);
});
