import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AGENT_USER, fakeTenantPrisma, said, spaceGuard, startedApp } from '../common/testing';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';
import { OLD_MCP_MESSAGE } from './mcp-client.guard';
import { TicketsController } from './tickets.controller';
import { TicketsService } from './tickets.service';

/** Every route of the cases and of the attachments that takes an id, which v1 read from the digits of a code. */
const WITH_AN_ID: ['get' | 'post' | 'patch' | 'delete', string][] = [
  ['get', '/api/tickets/7'],
  ['patch', '/api/tickets/7'],
  ['delete', '/api/tickets/7'],
  ['post', '/api/tickets/7/notes'],
  ['delete', '/api/tickets/7/notes/1'],
  ['post', '/api/tickets/7/timer/start'],
  ['post', '/api/tickets/7/timer/stop'],
  ['post', '/api/tickets/7/attachments'],
  ['get', '/api/attachments/7'],
  ['delete', '/api/attachments/7'],
];

describe('the guard of the MCP server of v1', () => {
  let app: INestApplication<App> | undefined;
  afterEach(() => app?.close());

  /**
   * The two controllers as the API serves them, for the requests of one user, the assistant unless
   * `assistant` says, in a space whose last number is `lastTicketNumber`. `asked`: what reached a service.
   */
  async function start({ lastTicketNumber = 40, assistant = true }: { lastTicketNumber?: number | null; assistant?: boolean } = {}) {
    const asked = jest.fn().mockReturnValue({});
    // Neither a promise nor something Nest starts and stops.
    const service = new Proxy({}, { get: (_target, method) => (/^(then|on[A-Z]|before[A-Z])/.test(String(method)) ? undefined : (...args: unknown[]): unknown => asked(method, ...args)) });
    const db = fakeTenantPrisma({
      space: { findUnique: jest.fn().mockResolvedValue({ lastTicketNumber }) },
      user: { findUnique: jest.fn().mockResolvedValue({ isAssistant: assistant }) },
    });
    const moduleRef = await Test.createTestingModule({
      controllers: [TicketsController, AttachmentsController],
      providers: [
        { provide: TenantPrisma, useValue: db.client },
        { provide: TicketsService, useValue: service },
        { provide: AttachmentsService, useValue: service },
        { provide: APP_GUARD, useValue: spaceGuard(1, AGENT_USER) },
      ],
    }).compile();
    app = await startedApp(moduleRef);
    const send = (method: (typeof WITH_AN_ID)[number][0], path: string, client?: string): request.Test => {
      const sent = request(app!.getHttpServer())[method](path);
      return client === undefined ? sent : sent.set('X-Soporte-Client', client);
    };
    return { send, asked, db };
  }

  it('refuses every route with an id to the assistant that does not say its version, where the space numbers by its counter', async () => {
    const { send, asked } = await start();

    for (const [method, path] of WITH_AN_ID) {
      const answer = await send(method, path);
      expect([method, path, answer.status, said(answer)]).toEqual([method, path, 409, OLD_MCP_MESSAGE]);
    }
    expect(asked).not.toHaveBeenCalled();
  });

  it.each(['mcp/1', 'mcp', 'mcp/20x', 'otro/2', ''])('refuses it too when it says "%s"', async (client) => {
    const { send } = await start();

    expect((await send('get', '/api/tickets/7', client)).status).toBe(409);
  });

  it.each(['mcp/2', 'mcp/2.1', 'mcp/3', 'mcp/10', 'web'])('lets "%s" through, which looks cases up by their code, without asking the database', async (client) => {
    const { send, asked, db } = await start();

    expect((await send('get', '/api/tickets/7', client)).status).toBe(200);
    expect(asked).toHaveBeenCalledWith('get', 7);
    expect(db.space.findUnique).not.toHaveBeenCalled();
  });

  // Registering and looking for cases needs no id: v1 still does both.
  it('leaves the routes without an id alone', async () => {
    const { send } = await start();

    for (const path of ['/api/tickets', '/api/tickets/reminders', '/api/tickets/by-code/SOP-00007']) expect((await send('get', path)).status).toBe(200);
  });

  it('leaves everybody else alone, and v1 in an installation with one space', async () => {
    const { send } = await start({ assistant: false });
    expect((await send('get', '/api/tickets/7')).status).toBe(200);
    await app?.close();

    const byId = await start({ lastTicketNumber: null });
    expect((await byId.send('get', '/api/tickets/7')).status).toBe(200);
    expect(byId.db.user.findUnique).not.toHaveBeenCalled();
  });
});
