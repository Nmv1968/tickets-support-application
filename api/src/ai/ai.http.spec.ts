import type { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuditService } from '../audit/audit.service';
import { fakeAudit, fakeTenantPrisma, said, spaceGuard, startedApp } from '../common/testing';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { TicketsService } from '../tickets/tickets.service';
import { AiController, MAX_API_IMAGE_BYTES, MAX_CALLS, MAX_SPACE_IMAGE_BYTES } from './ai.controller';
import { AiService } from './ai.service';
import type { AiImage } from './types';

/** In the space 2 or 3 when the request says so. */
const guardOfTheRequest: CanActivate = {
  canActivate: (context: ExecutionContext) => {
    const asked = context.switchToHttp().getRequest<IncomingMessage>().headers['x-space'];
    return spaceGuard(asked ? Number(String(asked).replace('espacio-', '')) : 1).canActivate(context);
  },
};

// docs/multi-tenant.md, phase 2: who configures the AI of a space does not reach the network of the
// server with it. Through the route, with the real way out of the API and a provider of the test.
describe('POST /api/ai/models, with a server of the caller’s choice', () => {
  let app: INestApplication<App>;
  let provider: Server;
  let home: string;
  let respond: RequestListener;
  let calls: number;
  let saved: string | undefined;

  beforeEach(async () => {
    calls = 0;
    provider = createServer((req, res) => {
      calls++;
      respond(req, res);
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const host = `127.0.0.1:${(provider.address() as AddressInfo).port}`;
    home = `http://${host}/v1`;
    saved = process.env.AI_ALLOWED_HOSTS;
    process.env.AI_ALLOWED_HOSTS = host;
    const moduleRef = await Test.createTestingModule({
      controllers: [AiController],
      providers: [
        AiService,
        { provide: TenantPrisma, useValue: fakeTenantPrisma({ aiProviderConfig: { findUnique: () => Promise.resolve(null) } }).client },
        { provide: TicketsService, useValue: {} },
        { provide: AuditService, useValue: fakeAudit().service },
        { provide: APP_GUARD, useValue: guardOfTheRequest },
      ],
    }).compile();
    app = await startedApp(moduleRef);
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.AI_ALLOWED_HOSTS;
    else process.env.AI_ALLOWED_HOSTS = saved;
    await app.close();
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
  });

  const models = (baseUrl: string) => request(app.getHttpServer()).post('/api/ai/models').send({ provider: 'compatible', baseUrl });

  it.each(['http://127.0.0.1:3000', 'http://localhost:3000/v1', 'http://db:5432', 'http://169.254.169.254/latest', 'http://[fd00::5]/v1'])(
    'answers 400 for %s, without calling it',
    async (baseUrl) => {
      const answer = await models(baseUrl);

      expect(answer.status).toBe(400);
      expect(said(answer)).toMatch(/^La dirección ".+" es de la red interna del servidor .+ AI_ALLOWED_HOSTS en el archivo \.env\.$/);
    },
  );

  it('answers 400 for a server that redirects to the internal network, without what it said', async () => {
    respond = (_req, res) => res.writeHead(302, { Location: 'http://169.254.169.254/latest' }).end('{"error":"dato interno"}');

    const answer = await models(home);

    expect(answer.status).toBe(400);
    expect(said(answer)).toBe('El servidor de esa URL responde con una redirección a otra dirección, que no se sigue. Escribe la URL final del proveedor.');
    expect(calls).toBe(1);
  });

  it('lists the models of a host of AI_ALLOWED_HOSTS, and repeats the reason of its error with a 422', async () => {
    respond = (_req, res) => res.end('{"data":[{"id":"modelo-a"}]}');
    const listed = await models(home);
    expect([listed.status, listed.body]).toEqual([200, [{ id: 'modelo-a', name: 'modelo-a', vision: null }]]);

    respond = (_req, res) => res.writeHead(500).end('{"error":"sin memoria"}');
    const failed = await models(home);
    expect([failed.status, said(failed)]).toEqual([422, 'El proveedor de IA respondió HTTP 500. Detalle: sin memoria']);
  });

  // Their owner decides how long they last and how much they send.
  it(`keeps ${MAX_CALLS} calls of a space in progress, answers 429 to one more, and leaves the other spaces theirs`, async () => {
    const waiting: Parameters<RequestListener>[1][] = [];
    const all = new Promise<void>((resolve) => {
      respond = (_req, res) => {
        if (waiting.push(res) === MAX_CALLS) resolve();
      };
    });
    const first = Promise.all(Array.from({ length: MAX_CALLS }, () => models(home)));
    await all;

    const refused = await models(home);
    expect([refused.status, refused.headers['retry-after'], refused.body]).toEqual([
      429,
      '10',
      { statusCode: 429, message: 'El equipo ya tiene 10 solicitudes a la IA en curso. Espera a que termine alguna e intenta de nuevo.' },
    ]);

    respond = (_req, res) => res.end('{"data":[]}');
    expect((await models(home).set('X-Space', 'espacio-2')).status).toBe(200);
    for (const res of waiting) res.end('{"data":[]}');
    expect((await first).map(({ status }) => status)).toEqual(Array(MAX_CALLS).fill(200));
    expect((await models(home)).status).toBe(200);
  });
});

// The images of an analysis are in memory while the AI answers: the ones of every space together have to fit in it.
describe('POST /api/ai/analyze, with images', () => {
  let app: INestApplication<App>;
  /** What each analysis under way got, and how to end it. */
  let underWay: { images: AiImage[]; end: () => void }[];
  let begun: () => void;
  const uploads = process.env.UPLOAD_DIR;
  const FULL = [8, 8, 8, 8].map((mb) => Buffer.alloc(mb * 1024 * 1024, 'a'));
  const SMALL = [Buffer.from('imagen')];

  beforeEach(async () => {
    underWay = [];
    begun = () => undefined;
    process.env.UPLOAD_DIR = await mkdtemp(join(tmpdir(), 'soporte-ia-'));
    const analyze = (_text: string, images: AiImage[]): Promise<object> =>
      new Promise((resolve) => {
        underWay.push({ images, end: () => resolve({ description: 'Borrador' }) });
        begun();
      });
    const moduleRef = await Test.createTestingModule({
      controllers: [AiController],
      providers: [
        { provide: AiService, useValue: { analyze } },
        { provide: TicketsService, useValue: {} },
        { provide: APP_GUARD, useValue: guardOfTheRequest },
      ],
    }).compile();
    app = await startedApp(moduleRef);
  });
  afterEach(async () => {
    await app.close();
    await rm(process.env.UPLOAD_DIR!, { recursive: true, force: true });
    if (uploads === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = uploads;
  });

  const analyze = (space: number, images: Buffer[], type = 'image/png'): Promise<request.Response> => {
    const sent = request(app.getHttpServer()).post('/api/ai/analyze').set('X-Space', `espacio-${space}`).field('text', 'No abre');
    for (const image of images) void sent.attach('images', image, { filename: 'captura.png', contentType: type });
    return sent.then((answer) => answer);
  };
  /** An analysis that waits for the AI, and the answer it will have. */
  const waiting = async (space: number, images: Buffer[]): Promise<{ answer: Promise<request.Response> }> => {
    const started = new Promise<void>((resolve) => (begun = resolve));
    const answer = analyze(space, images);
    await started;
    return { answer };
  };
  const kept = () => readdir(join(process.env.UPLOAD_DIR!, '.incoming'));

  it('sends at once the most that one analysis takes of a space and two of the API, and answers 429 to what is over', async () => {
    expect([MAX_SPACE_IMAGE_BYTES, MAX_API_IMAGE_BYTES]).toEqual([32 * 1024 * 1024, 64 * 1024 * 1024]);
    const refusal = { statusCode: 429, message: 'Ya se están analizando muchas imágenes a la vez. Espera a que termine algún análisis e intenta de nuevo.' };
    const first = await waiting(1, FULL);
    const ofSpace = await analyze(1, SMALL);
    expect([ofSpace.status, ofSpace.headers['retry-after'], ofSpace.body]).toEqual([429, '10', refusal]);
    const second = await waiting(2, FULL);
    expect((await analyze(3, SMALL)).body).toEqual(refusal);
    // Only with images: a text takes nothing.
    const text = await waiting(3, []);

    for (const { end } of underWay) end();
    expect((await Promise.all([first, second, text].map(({ answer }) => answer))).map(({ status }) => status)).toEqual([200, 200, 200]);
    const again = await waiting(1, FULL);
    underWay.at(-1)?.end();
    expect((await again.answer).status).toBe(200);
  }, 60_000);

  it('gives the AI each image as it came, and leaves none on the disk, whatever the answer is', async () => {
    const { answer } = await waiting(1, [Buffer.from('una'), Buffer.from('otra')]);
    expect(underWay[0].images).toEqual([
      { mime: 'image/png', base64: Buffer.from('una').toString('base64') },
      { mime: 'image/png', base64: Buffer.from('otra').toString('base64') },
    ]);
    expect((await analyze(1, SMALL, 'application/pdf')).status).toBe(400);

    underWay[0].end();
    expect((await answer).status).toBe(200);
    expect(await kept()).toEqual([]);
  });
});
