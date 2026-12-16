import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { MAX_ANSWER_BYTES, RefusedAddressError, allowedHosts, guardedFetch, isInternalAddress } from './guarded-fetch';
import { AiError, httpJson } from './types';

/** The AI_ALLOWED_HOSTS of a test: none, unless it sets one. */
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.AI_ALLOWED_HOSTS;
  delete process.env.AI_ALLOWED_HOSTS;
});
afterEach(() => {
  if (saved === undefined) delete process.env.AI_ALLOWED_HOSTS;
  else process.env.AI_ALLOWED_HOSTS = saved;
});

describe('isInternalAddress', () => {
  it.each([
    ['this machine', ['127.0.0.1', '127.8.8.8', '0.0.0.0', '::1', '::']],
    ['a private network', ['10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.10', 'fc00::1', 'fd12:3456::1']],
    ['the local link, with the metadata of a cloud machine', ['169.254.169.254', 'fe80::1', 'fe80::1%eth0']],
    ['the network of the provider', ['100.64.0.1', '100.100.100.200', '100.127.255.255']],
    ['an IPv4 address inside an IPv6 one', ['::ffff:127.0.0.1', '::ffff:7f00:1', '::10.0.0.5', '64:ff9b::a00:5', '2002:a00:5::1', '2001:0:a00:5::1']],
    ['what is nobody’s: multicast, reserved', ['224.0.0.1', '255.255.255.255', 'ff02::1']],
    ['no address', ['', 'db', '1.2.3']],
  ])('is %s', (_case, addresses) => {
    expect(addresses.filter((address) => !isInternalAddress(address))).toEqual([]);
  });

  it('is none of the internet', () => {
    const open = ['8.8.8.8', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '192.169.0.1', '2606:4700::1111', '2001:4860:4860::8888'];
    expect(open.filter(isInternalAddress)).toEqual([]);
  });
});

describe('AI_ALLOWED_HOSTS', () => {
  it('is none without it', () => {
    for (const env of [{}, { AI_ALLOWED_HOSTS: '' }, { AI_ALLOWED_HOSTS: ' , ' }]) expect(allowedHosts(env)).toEqual({ hosts: [], invalid: [] });
  });

  it('reads names and addresses, each for one port or for all', () => {
    expect(allowedHosts({ AI_ALLOWED_HOSTS: 'Ollama, host.docker.internal:11434,10.0.0.5:80 fd00::1, [fd00::2]:8080' })).toEqual({
      hosts: [
        { host: 'ollama', port: null },
        { host: 'host.docker.internal', port: '11434' },
        { host: '10.0.0.5', port: '80' },
        { host: 'fd00::1', port: null },
        { host: 'fd00::2', port: '8080' },
      ],
      invalid: [],
    });
  });

  it('lets nothing through for what is not a host, and tells which', () => {
    const wrong = ['http://ollama:11434', 'ollama/v1', 'ana@ollama', 'ollama:puerto', 'ollama:99999', '*.red.example:x'];
    expect(allowedHosts({ AI_ALLOWED_HOSTS: wrong.join(',') })).toEqual({ hosts: [], invalid: wrong });
  });
});

// Over real connections, to a server of the test on this machine. No test asks a real DNS.
describe('guardedFetch', () => {
  let server: Server;
  let port: number;
  /** What the server got, and how it answers. */
  let got: { method?: string; url?: string; headers: IncomingMessage['headers']; body: string }[];
  let respond: RequestListener;
  /** The names asked for. */
  let asked: string[];

  beforeEach(async () => {
    got = [];
    asked = [];
    respond = (_req, res) => res.end('{"ok":true}');
    server = createServer((req, res) => {
      void text(req).then((body) => {
        got.push({ method: req.method, url: req.url, headers: req.headers, body });
        respond(req, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  /** A DNS that knows these names. */
  const dns =
    (names: Record<string, string[]>) =>
    (host: string): Promise<string[]> => {
      asked.push(host);
      return host in names ? Promise.resolve(names[host]) : Promise.reject(new Error(`ENOTFOUND ${host}`));
    };
  const call = (url: string, names: Record<string, string[]> = {}, timeoutMs = 5_000) =>
    httpJson(url, { method: 'POST', headers: { Authorization: 'Bearer sk-0000' }, body: '{"texto":"añadir"}' }, timeoutMs, guardedFetch(dns(names)));
  const failure = (url: string, names?: Record<string, string[]>, timeoutMs?: number): Promise<unknown> =>
    call(url, names, timeoutMs).catch((error: unknown) => error);

  it.each([
    ['this machine', 'http://127.0.0.1:3000/v1', '127.0.0.1'],
    ['this machine, written as a number', 'http://2130706433:3000/v1', '127.0.0.1'],
    ['this machine, written in hexadecimal', 'http://0x7f.1/v1', '127.0.0.1'],
    ['this machine, in IPv6', 'http://[::1]:3000/v1', '::1'],
    ['this machine, as an IPv4 inside an IPv6', 'http://[::ffff:127.0.0.1]:3000/v1', '::ffff:7f00:1'],
    ['this machine, by its name', 'http://LocalHost.:3000/v1', 'localhost'],
    ['a service of Docker Compose', 'http://db:5432', 'db'],
    ['the API itself', 'http://api:3000/api/health', 'api'],
    ['the metadata of a cloud machine', 'http://169.254.169.254/latest/meta-data', '169.254.169.254'],
    ['the network of the office', 'https://192.168.1.10/v1', '192.168.1.10'],
  ])('refuses %s, without asking the DNS', async (_case, url, host) => {
    const error = await failure(url);

    expect(error).toBeInstanceOf(RefusedAddressError);
    expect((error as Error).message).toBe(
      `La dirección "${host}" es de la red interna del servidor y no se puede usar como proveedor de IA. Si ahí está el servidor de IA del equipo, quien administra la instalación debe agregarla a AI_ALLOWED_HOSTS en el archivo .env.`,
    );
    expect(asked).toEqual([]);
  });

  it('refuses a name of the internet that leads to the internal network, though another of its addresses does not', async () => {
    for (const addresses of [['127.0.0.1'], ['8.8.8.8', '10.0.0.5'], ['2606:4700::1111', 'fd00::1']]) {
      const error = await failure(`http://ia.example:${port}/v1`, { 'ia.example': addresses });
      expect(error).toBeInstanceOf(RefusedAddressError);
      expect((error as Error).message).toContain('"ia.example"');
    }
    expect(got).toEqual([]);
  });

  it('calls a host of AI_ALLOWED_HOSTS, with what fetch would send', async () => {
    process.env.AI_ALLOWED_HOSTS = `ollama:${port}`;

    await expect(call(`http://ollama:${port}/v1/chat?a=1`, { ollama: ['127.0.0.1'] })).resolves.toEqual({ status: 200, body: { ok: true } });

    expect(got).toEqual([
      {
        method: 'POST',
        url: '/v1/chat?a=1',
        headers: expect.objectContaining({ host: `ollama:${port}`, authorization: 'Bearer sk-0000', 'user-agent': 'node', 'content-length': '19' }) as unknown,
        body: '{"texto":"añadir"}',
      },
    ]);
  });

  it('calls it only at the port the list gives', async () => {
    process.env.AI_ALLOWED_HOSTS = 'ollama:11434, 127.0.0.1:80';

    expect(await failure(`http://ollama:${port}/v1`, { ollama: ['127.0.0.1'] })).toBeInstanceOf(RefusedAddressError);
    expect(await failure(`http://127.0.0.1:${port}/v1`)).toBeInstanceOf(RefusedAddressError);
    expect(got).toEqual([]);
  });

  // Who owns a name decides what it answers each time: what was checked is what is called.
  it('connects to the addresses it checked, and asks for them once', async () => {
    process.env.AI_ALLOWED_HOSTS = 'ia.example';
    const answers = [['127.0.0.1'], ['10.255.255.1']];
    const changing = (host: string): Promise<string[]> => {
      asked.push(host);
      return Promise.resolve(answers.shift()!);
    };

    await expect(httpJson(`http://ia.example:${port}/v1`, {}, 5_000, guardedFetch(changing))).resolves.toMatchObject({ status: 200 });

    expect(asked).toEqual(['ia.example']);
  });

  it.each([301, 302, 303, 307, 308])('refuses a %d to anywhere, and does not go there', async (status) => {
    process.env.AI_ALLOWED_HOSTS = `127.0.0.1:${port}`;
    respond = (_req, res) => res.writeHead(status, { Location: `http://127.0.0.1:${port}/interno` }).end('{"error":"dato interno"}');

    const error = await failure(`http://127.0.0.1:${port}/v1`);

    expect(error).toBeInstanceOf(RefusedAddressError);
    expect((error as Error).message).toBe('El servidor de esa URL responde con una redirección a otra dirección, que no se sigue. Escribe la URL final del proveedor.');
    expect(got.map(({ url }) => url)).toEqual(['/v1']);
  });

  it('says what fetch says when it cannot connect, when the name is of nobody and when the URL is not one', async () => {
    process.env.AI_ALLOWED_HOSTS = '127.0.0.1';
    const unused = createServer();
    await new Promise<void>((resolve) => unused.listen(0, '127.0.0.1', resolve));
    const closed = (unused.address() as AddressInfo).port;
    await new Promise((resolve) => unused.close(resolve));

    for (const url of [`http://127.0.0.1:${closed}/v1`, 'http://nadie.example/v1']) {
      const error = await failure(url);
      expect(error).toBeInstanceOf(AiError);
      expect(error).not.toBeInstanceOf(RefusedAddressError);
      expect((error as Error).message).toBe('No se pudo conectar con el proveedor de IA (sin conexión).');
    }
    expect(((await failure('http://ia example/v1')) as Error).message).toBe('La URL del servidor no es válida.');
  });

  // Node closes the connection of a 101 without an answer nor an error: the call would wait forever, past its time limit.
  it('fails at once when the server changes to another protocol', async () => {
    process.env.AI_ALLOWED_HOSTS = '127.0.0.1';
    respond = (_req, res) => res.socket?.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');

    const error = await failure(`http://127.0.0.1:${port}/v1`);

    expect(error).toBeInstanceOf(AiError);
    expect((error as Error).message).toBe('No se pudo conectar con el proveedor de IA (sin conexión).');
  });

  it.each([
    ['before it answers', () => undefined],
    ['in the middle of the answer', (res: Parameters<RequestListener>[1]) => res.write('{"data":[')],
  ])('says so when the time runs out %s', async (_case, start) => {
    process.env.AI_ALLOWED_HOSTS = '127.0.0.1';
    respond = (_req, res) => void start(res);

    const error = await failure(`http://127.0.0.1:${port}/v1`, {}, 200);

    expect((error as Error).message).toBe('No se pudo conectar con el proveedor de IA (tiempo de espera agotado).');
  });

  // Whoever configures the AI of one space owns that server: without a limit it would end the API of them all.
  describe('with an answer too large to keep', () => {
    const TOO_LARGE = 'La respuesta del proveedor de IA es demasiado grande (más de 5 MB).';
    /** Settles once the API closes the connection of the answer. */
    let closed: Promise<void>;
    const answer = (start: (res: Parameters<RequestListener>[1]) => void): void => {
      process.env.AI_ALLOWED_HOSTS = '127.0.0.1';
      closed = new Promise((resolve) => {
        respond = (_req, res) => {
          res.once('close', resolve);
          start(res);
        };
      });
    };

    it('stops reading one that never ends, and closes it', async () => {
      const piece = Buffer.alloc(64 * 1024, ' ');
      let sent = 0;
      answer((res) => {
        const more = (): void => {
          while (!res.destroyed) {
            sent += piece.length;
            if (!res.write(piece)) return void res.once('drain', more);
          }
        };
        more();
      });

      const error = await failure(`http://127.0.0.1:${port}/v1`);

      expect(error).toBeInstanceOf(AiError);
      expect((error as Error).message).toBe(TOO_LARGE);
      await closed;
      expect(sent).toBeGreaterThan(MAX_ANSWER_BYTES);
    });

    it('does not start to read one that says so', async () => {
      answer((res) => res.writeHead(200, { 'Content-Length': MAX_ANSWER_BYTES + 1 }).write('{'));

      expect(((await failure(`http://127.0.0.1:${port}/v1`)) as Error).message).toBe(TOO_LARGE);
      await closed;
    });

    it('reads one of the largest size, also when it does not say how much it is', async () => {
      const text = 'ñ'.repeat(MAX_ANSWER_BYTES / 2 - 1);
      for (const headers of [{}, { 'Content-Length': MAX_ANSWER_BYTES }]) {
        answer((res) => res.writeHead(200, headers).end(`"${text}"`));
        expect((await call(`http://127.0.0.1:${port}/v1`)).body === text).toBe(true);
      }
    });
  });
});
