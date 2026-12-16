import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { RefusedAddressError } from '../ai/guarded-fetch';
import type { AiRequestInit, Send } from '../ai/types';
import { AlertWebhook, MAX_WAITING, MAX_WAITING_LOGINS, RETRY_MS, webhookUrl } from './alert-webhook';
import type { StoredAlert } from './alerts';

const ADDRESS = 'https://avisos.example/gancho/secreto-del-gancho';

const alert = (id = 1): StoredAlert => ({
  id,
  createdAt: new Date('2026-12-16T12:00:00Z'),
  kind: 'space.entered',
  actorUserId: 2,
  actorUsername: 'ana',
  details: {},
  space: { id: 4, slug: 'norte', name: 'Norte' },
});

describe('webhookUrl', () => {
  it('is none when it is not set, and null for what is not an address the API can call', () => {
    expect(webhookUrl({})).toBeUndefined();
    expect(webhookUrl({ ALERT_WEBHOOK_URL: '  ' })).toBeUndefined();
    expect(webhookUrl({ ALERT_WEBHOOK_URL: ADDRESS })?.href).toBe(ADDRESS);
    for (const wrong of ['avisos.example', 'file:///etc/passwd', 'https://ana:clave@avisos.example', 'https://ana@avisos.example']) {
      expect(webhookUrl({ ALERT_WEBHOOK_URL: wrong })).toBeNull();
    }
  });
});

describe('AlertWebhook', () => {
  const saved = { url: process.env.ALERT_WEBHOOK_URL, hosts: process.env.ALERT_WEBHOOK_ALLOWED_HOSTS };
  let warn: jest.SpyInstance<void, [message: string]>;
  beforeEach(() => {
    process.env.ALERT_WEBHOOK_URL = ADDRESS;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined) as typeof warn;
  });
  afterEach(() => {
    for (const [name, value] of [
      ['ALERT_WEBHOOK_URL', saved.url],
      ['ALERT_WEBHOOK_ALLOWED_HOSTS', saved.hosts],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    jest.restoreAllMocks();
  });

  /** The webhook over a server that answers `answers` in order, a status or an error, and then 200. */
  function setup(...answers: (number | Error)[]) {
    const webhook = new AlertWebhook();
    const calls: { url: string; init: AiRequestInit }[] = [];
    const waits: number[] = [];
    const post: Send = (url, init) => {
      calls.push({ url, init });
      const answer = answers.shift() ?? 200;
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ status: answer, text: () => Promise.resolve('gracias') });
    };
    webhook.post = post;
    webhook.pause = (ms) => {
      waits.push(ms);
      return Promise.resolve();
    };
    return { webhook, calls, waits, sent: () => webhook.onApplicationShutdown() };
  }

  /** Every turn of the queue of Node that the work in progress takes. */
  const turns = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };

  it('posts each alert as the README says, once', async () => {
    const { webhook, calls } = setup();

    webhook.send(alert());
    await turns();

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ADDRESS);
    expect(calls[0].init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    expect(JSON.parse(calls[0].init.body!)).toEqual({
      id: 1,
      kind: 'space.entered',
      createdAt: '2026-12-16T12:00:00.000Z',
      text: '«ana» entró como superadmin al espacio «Norte», del que no es miembro.',
      space: { id: 4, slug: 'norte', name: 'Norte' },
      details: {},
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('does nothing without an address', async () => {
    delete process.env.ALERT_WEBHOOK_URL;
    const { webhook, calls } = setup();

    webhook.send(alert());
    await turns();

    expect(calls).toEqual([]);
  });

  it('tries again a little later what may work then, and says nothing if it does', async () => {
    const { webhook, calls, waits } = setup(503, Object.assign(new Error('x'), { code: 'ECONNREFUSED' }));

    webhook.send(alert());
    await turns();

    expect(calls).toHaveLength(3);
    expect(waits).toEqual(RETRY_MS);
    expect(warn).not.toHaveBeenCalled();
  });

  it('gives up after the last try, and does not repeat what would be refused again', async () => {
    const { webhook, calls } = setup(500, 429, 408, 404, new RefusedAddressError('no es de internet'));

    webhook.send(alert(1));
    webhook.send(alert(2));
    webhook.send(alert(3));
    webhook.send(alert(4));
    await turns();

    expect(calls.map(({ init }) => (JSON.parse(init.body!) as { id: number }).id)).toEqual([1, 1, 1, 2, 3, 4]);
  });

  it('says in the log that it failed once a minute at most, with how many, and never the address', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(0);
    const { webhook } = setup(404, 404, Object.assign(new Error(`connect ${ADDRESS}`), { name: 'TimeoutError' }), 404, 404);
    const errors = () => warn.mock.calls.map(([message]) => message);

    webhook.send(alert());
    webhook.send(alert());
    await turns();
    expect(errors()).toEqual(['No se pudo enviar una alerta al webhook de ALERT_WEBHOOK_URL: respondió 404. La alerta está en la consola.']);

    now.mockReturnValue(60_000);
    webhook.send(alert());
    await turns();
    expect(errors().at(-1)).toBe(
      'No se pudo enviar una alerta al webhook de ALERT_WEBHOOK_URL: respondió 404 (y otras 1 desde el último aviso). La alerta está en la consola.',
    );
    expect(errors().join()).not.toContain('secreto-del-gancho');
  });

  it('keeps a number of them waiting at most, while a server does not answer', async () => {
    const { webhook, calls } = setup();
    let answer: () => void = () => undefined;
    const post = webhook.post;
    webhook.post = async (url, init) => {
      if (calls.length === 0) await new Promise<void>((resolve) => (answer = resolve));
      return post(url, init);
    };

    for (let i = 1; i <= MAX_WAITING + 5; i++) webhook.send(alert(i));
    await turns();
    answer();
    for (let i = 0; i < 20; i++) await turns();

    expect(calls).toHaveLength(MAX_WAITING);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`ya hay ${MAX_WAITING} alertas esperando`));
  });

  // Anybody can make those, without an account: the others still have a place.
  it('keeps fewer of the failed logins waiting, and then the others still go in', async () => {
    const { webhook, calls } = setup();
    let answer: () => void = () => undefined;
    const post = webhook.post;
    webhook.post = async (url, init) => {
      if (calls.length === 0) await new Promise<void>((resolve) => (answer = resolve));
      return post(url, init);
    };

    const details = { failures: 10, minutes: 15, address: '203.0.113.9' };
    for (let i = 1; i <= MAX_WAITING; i++) webhook.send({ ...alert(i), kind: 'login.address_failures', details, space: null });
    webhook.send(alert(1000));
    await turns();
    answer();
    for (let i = 0; i < 20; i++) await turns();

    expect(calls).toHaveLength(MAX_WAITING_LOGINS + 1);
    expect(JSON.parse(calls.at(-1)!.init.body!)).toMatchObject({ id: 1000, kind: 'space.entered' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`ya hay ${MAX_WAITING_LOGINS} alertas esperando`));
  });

  it('tries each one that waits once as the API stops, without the pauses', async () => {
    const { webhook, calls, waits, sent } = setup(503, 503);

    webhook.send(alert(1));
    webhook.send(alert(2));
    await sent();

    expect(calls).toHaveLength(2);
    expect(waits).toEqual([]);
  });

  describe('against a server of this machine', () => {
    const received: string[] = [];
    let status = 200;
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (piece: Buffer) => (body += piece.toString()));
      request.on('end', () => {
        received.push(body);
        response.writeHead(status, { Location: 'http://127.0.0.1/otra' }).end('gracias');
      });
    });
    let port = 0;
    beforeAll(async () => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => new Promise((resolve) => server.close(resolve)));
    beforeEach(() => {
      received.length = 0;
      status = 200;
      process.env.ALERT_WEBHOOK_URL = `http://127.0.0.1:${port}/gancho`;
    });
    const send = async (): Promise<void> => {
      const webhook = new AlertWebhook();
      webhook.pause = () => Promise.resolve();
      webhook.send(alert());
      await webhook.onApplicationShutdown();
    };

    it('reaches it only when it is in ALERT_WEBHOOK_ALLOWED_HOSTS, whatever the AI may call', async () => {
      const ai = process.env.AI_ALLOWED_HOSTS;
      process.env.AI_ALLOWED_HOSTS = '127.0.0.1';
      delete process.env.ALERT_WEBHOOK_ALLOWED_HOSTS;
      await send();
      if (ai === undefined) delete process.env.AI_ALLOWED_HOSTS;
      else process.env.AI_ALLOWED_HOSTS = ai;

      expect(received).toEqual([]);
      expect(warn.mock.calls[0][0]).toContain('127.0.0.1 es de la red interna del servidor; si es ahí donde van, agrégalo a ALERT_WEBHOOK_ALLOWED_HOSTS');

      process.env.ALERT_WEBHOOK_ALLOWED_HOSTS = `127.0.0.1:${port}`;
      await send();
      expect(received).toHaveLength(1);
      expect(JSON.parse(received[0])).toMatchObject({ kind: 'space.entered' });
    });

    it('does not follow a redirect', async () => {
      status = 302;
      process.env.ALERT_WEBHOOK_ALLOWED_HOSTS = '127.0.0.1';

      await send();

      expect(received).toHaveLength(1);
      expect(warn.mock.calls[0][0]).toContain('responde con una redirección a otra dirección, que no se sigue');
    });
  });
});
