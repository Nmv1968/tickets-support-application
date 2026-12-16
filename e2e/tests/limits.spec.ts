import { login } from '../support/api';
import { expect, test } from '../support/fixtures';
import { openLive } from '../support/live';
import type { LiveStream } from '../support/live';
import { nginxClients, nginxLimits } from '../support/stack';

// What one person, or one address, may ask of the installation (docs/multi-tenant.md 10.5), and where the
// API may be made to call (Q12). The limits of nginx for each address are far over what these tests ask.

test('nginx no pasa al API un cuerpo de más de 1 MB fuera de las rutas que reciben archivos', async ({ api }) => {
  const tooLarge = (most: string): { status: number; message: string } => ({ status: 413, message: `Los datos enviados pesan más de ${most}, lo máximo que el sistema recibe en una solicitud.` });
  for (const path of ['/api/companies', '/api/tickets', '/api/auth/login']) {
    // Up to there it is the API that answers, with the limit of its own.
    expect(await api.attempt('POST', path, { name: 'x'.repeat(900 * 1024) }), path).toEqual(tooLarge('100 KB'));
    expect(await api.attempt('POST', path, { name: 'x'.repeat(1024 * 1024) }), path).toEqual(tooLarge('1 MB'));
  }
});

test('los límites de nginx se leen como números de siempre, también con ceros delante, y uno que no lo es detiene la web con el motivo', async () => {
  const decimal = await nginxLimits({ NGINX_API_RATE_LIMIT: '300', NGINX_LOGIN_RATE_LIMIT: '8', NGINX_MAX_CONNECTIONS: '90', TRUST_PROXY_HOPS: '10' });
  expect(decimal).toMatchObject({ status: 0, error: '' });
  for (const line of ['zone=api:10m rate=300r/m', 'zone=api burst=31 ', 'zone=login:10m rate=8r/m', 'zone=login burst=8 ', 'limit_conn connections 90;', '){8}$"']) {
    expect(decimal.conf).toContain(line);
  }
  // To the shell, a number that starts with a zero is in octal, and 08 is none.
  expect(await nginxLimits({ NGINX_API_RATE_LIMIT: '0300', NGINX_LOGIN_RATE_LIMIT: '08', NGINX_MAX_CONNECTIONS: '00090', TRUST_PROXY_HOPS: '010' })).toEqual(decimal);

  for (const wrong of ['30k', '0', '000', '-5', '1000001', '10000000000']) {
    const stopped = await nginxLimits({ NGINX_API_RATE_LIMIT: wrong });
    expect(stopped.status, wrong).toBe(1);
    expect(stopped.error, wrong).toBe('[web] ERROR: corrige NGINX_API_RATE_LIMIT en el archivo .env: debe ser un número entero entre 1 y 1000000 (sin definirla, vale 30000).');
  }
});

test('los límites de nginx cuentan la dirección que dice el proxy de confianza, también con una cabecera de 8 KB, que no lo demora', async () => {
  // Without another proxy, the one of the connection, whatever the client writes.
  expect(await nginxClients(1, '203.0.113.9')).toEqual(['unix:']);
  // Each proxy adds at the end the address that reached it.
  expect(await nginxClients(2, '203.0.113.9, 192.0.2.7')).toEqual(['192.0.2.7']);
  expect(await nginxClients(3, '203.0.113.9,2001:db8::7 , 10.0.0.1')).toEqual(['2001:db8::7']);

  // What a client sends of its own goes before. No limit counts a request until nginx has the address, so
  // each of these could keep it from everybody else: it was half a second, and is under a millisecond.
  const started = Date.now();
  expect(await nginxClients(2, `${'a'.repeat(7900)}, 192.0.2.7`, 40)).toEqual(Array(40).fill('192.0.2.7'));
  expect(Date.now() - started).toBeLessThan(5000);
});

test('un usuario tiene hasta 10 flujos en vivo a la vez, y al cerrar uno puede abrir otro', async ({ newUser }) => {
  const [user, other] = [await newUser(), await newUser()];
  const { token } = await login(user.username, user.password);
  const open: LiveStream[] = [];
  try {
    for (let index = 0; index < 10; index++) open.push(await openLive(token));
    expect(open.map((stream) => stream.status)).toEqual(Array(10).fill(200));

    // From another login of the same person too: the count is of the user.
    const refused = await openLive((await login(user.username, user.password)).token);
    refused.close();
    expect(refused.status).toBe(429);
    expect(Number(refused.retryAfter)).toBeGreaterThan(0);

    const someoneElse = await openLive((await login(other.username, other.password)).token);
    open.push(someoneElse);
    expect(someoneElse.status).toBe(200);

    open[0].close();
    await expect
      .poll(async () => {
        const again = await openLive(token);
        open.push(again);
        return again.status;
      })
      .toBe(200);
  } finally {
    for (const stream of open) stream.close();
  }
});

test('la configuración de la IA no hace que el API llame a la red interna', async ({ api }) => {
  // Itself, the database, the service that gives the machines of a cloud their passwords, and this machine.
  const addresses = ['http://127.0.0.1:3000', 'http://localhost:3000/v1', 'http://[::1]:3000', 'http://db:5432', 'http://api:3000', 'http://169.254.169.254/latest', 'http://10.0.0.1'];
  // 127.0.0.1 as a single number, as a browser takes it too.
  for (const address of [...addresses, 'http://2130706433:3000']) {
    const answer = await api.attempt('POST', '/api/ai/models', { provider: 'compatible', apiKey: 'sk-demo', baseUrl: address });
    expect(answer.status, address).toBe(400);
    expect(answer.message, address).toMatch(/^La dirección ".+" es de la red interna del servidor y no se puede usar como proveedor de IA\./);
  }
});
