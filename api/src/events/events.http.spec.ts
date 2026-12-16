import type { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { once } from 'node:events';
import { get } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import type { Request } from 'express';
import type { App } from 'supertest/types';
import { ADMIN_USER, TEST_SPACE, fakeTenantPrisma, spaceGuard, startedApp, storedUser } from '../common/testing';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { ChangeEventsInterceptor } from './change-events.interceptor';
import { EventsModule } from './events.module';
import { EventsService } from './events.service';

// The rest of what a stream does is in events.controller.spec.ts. Here, what only Nest and the
// connection say: that a refused stream is answered as any other error, and not as a stream that
// opened and broke, and when Nest lets go of one.
describe('GET /api/events over HTTP', () => {
  let app: INestApplication<App>;
  let port: number;
  let saved: string | undefined;
  /** Every answer a test got. Nobody reads the ones still open at the end, so they would keep the application from closing. */
  const answers: IncomingMessage[] = [];
  /** What the guard waits for before it lets a request in, as JwtGuard does for the database. */
  let reading: (req: Request) => Promise<unknown>;

  beforeEach(async () => {
    reading = () => Promise.resolve();
    saved = process.env.EVENTS_MAX_STREAMS;
    process.env.EVENTS_MAX_STREAMS = '1';
    const guard = spaceGuard();
    const admin: CanActivate = {
      canActivate: async (context: ExecutionContext) => {
        const req = context.switchToHttp().getRequest<Request>();
        await reading(req);
        Object.assign(req, { session: { sub: ADMIN_USER.id, ver: 0, token: 'de-prueba' } });
        return guard.canActivate(context) as boolean;
      },
    };
    const moduleRef = await Test.createTestingModule({
      imports: [EventsModule],
      providers: [
        { provide: APP_GUARD, useValue: admin },
        // Global, as in AppModule: Nest reads the stream through it.
        { provide: APP_INTERCEPTOR, inject: [EventsService], useFactory: (events: EventsService) => new ChangeEventsInterceptor(events) },
      ],
    })
      .useMocker((token) => (token === TenantPrisma ? fakeTenantPrisma({ user: { findUnique: () => Promise.resolve(storedUser()) } }).client : undefined))
      .compile();
    app = await startedApp(moduleRef);
    await app.listen(0, '127.0.0.1');
    port = ((app.getHttpServer() as Server).address() as AddressInfo).port;
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env.EVENTS_MAX_STREAMS;
    else process.env.EVENTS_MAX_STREAMS = saved;
    answers.splice(0).forEach((answer) => answer.destroy());
    await app.close();
  });

  const open = (): Promise<IncomingMessage> =>
    new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/api/events', headers: { Accept: 'text/event-stream' }, agent: false }, (answer) => {
        answers.push(answer);
        resolve(answer);
      }).once('error', reject);
    });

  it('answers a stream too many with a 429 and when to try again, and lets one in once the other has gone', async () => {
    const first = await open();
    expect([first.statusCode, first.headers['content-type']]).toEqual([200, 'text/event-stream']);

    const refused = await open();
    expect([refused.statusCode, refused.headers['retry-after'], refused.headers['content-type']]).toEqual([429, '30', 'application/json; charset=utf-8']);
    expect(JSON.parse(await text(refused))).toEqual({ statusCode: 429, message: expect.stringContaining('Cierra alguna') as string });

    // The tab closes: its connection ends, and the API hears of it a moment later.
    first.destroy();
    let next = await open();
    for (let tries = 0; next.statusCode === 429 && tries < 100; tries++) {
      next.resume();
      await new Promise((resolve) => setTimeout(resolve, 10));
      next = await open();
    }
    expect(next.statusCode).toBe(200);
  });

  // Nest listens for the end of a connection only once the guards have answered: it would never hear of this one.
  it('opens none for a tab that closed while the guard was still reading', async () => {
    await new Promise<void>((resolve) => {
      reading = async (req) => {
        const closed = once(req.socket, 'close');
        tab.destroy();
        await closed;
        resolve();
      };
      const tab = get({ host: '127.0.0.1', port, path: '/api/events', agent: false }).on('error', () => undefined);
    });

    reading = () => Promise.resolve();
    // Only one is allowed, and that one is not there.
    expect((await open()).statusCode).toBe(200);
  });

  it('sends the last message, and then ends the answer', async () => {
    const stream = await open();
    const events = app.get(EventsService);

    events.emit({ spaceId: TEST_SPACE, event: { scope: 'catalogs', ticketId: null, created: null, clientId: null } });
    events.membershipChanged({ userId: ADMIN_USER.id, spaceId: TEST_SPACE });

    const received = await text(stream);
    const said = received.split('\n\n').filter((message) => !message.includes('event: ping'));
    expect(said.join('\n').split('\n').filter((line) => /^(event|data):/.test(line))).toEqual([
      'event: change',
      'data: {"scope":"catalogs","ticketId":null,"created":null,"clientId":null}',
      'event: session',
      'data: ',
    ]);
  });
});
