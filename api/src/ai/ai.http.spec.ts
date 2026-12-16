import type { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuditService } from '../audit/audit.service';
import { fakeAudit, fakeTenantPrisma, said, spaceGuard, startedApp } from '../common/testing';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { TicketsService } from '../tickets/tickets.service';
import { AiController, MAX_CALLS } from './ai.controller';
import { AiService } from './ai.service';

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
    /** In the space 2 when the request says so. */
    const guard: CanActivate = {
      canActivate: (context: ExecutionContext) => spaceGuard(context.switchToHttp().getRequest<IncomingMessage>().headers['x-space'] === 'espacio-2' ? 2 : 1).canActivate(context),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [AiController],
      providers: [
        AiService,
        { provide: TenantPrisma, useValue: fakeTenantPrisma({ aiProviderConfig: { findUnique: () => Promise.resolve(null) } }).client },
        { provide: TicketsService, useValue: {} },
        { provide: AuditService, useValue: fakeAudit().service },
        { provide: APP_GUARD, useValue: guard },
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
