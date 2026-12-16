import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { E2E_DIR, PROJECT } from './env';

/**
 * The stack of E2E_PROJECT seen from inside, for what the screens and the API do not show: the
 * database, through `node scripts/stack.mjs psql` as support/upgrade.ts reads it, and its containers,
 * through `docker exec` and `docker logs`. Only for a stack of scripts/stack.mjs: E2E_BASE_URL alone
 * does not say which stack that is.
 */

interface Finished {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** A program of this machine, with `input` on its standard input, and what it printed. */
function run(command: string, args: string[], input = '', env: NodeJS.ProcessEnv = process.env): Promise<Finished> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: E2E_DIR, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    child.stdin.end(input);
  });
}

/** A text as a literal of SQL: between single quotes, with the ones inside doubled. */
export function sqlText(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** A whole number as SQL: only one, never a text that would end up in the statement. */
export function sqlInt(value: number): string {
  if (!Number.isSafeInteger(value)) throw new Error(`${JSON.stringify(value)} no es un número entero.`);
  return String(value);
}

/**
 * `stack.mjs psql` with this SQL, as the owner of the tables (not the role the API connects as): a
 * superuser, whom no policy holds and who may become another role with SET ROLE.
 */
function psql(sql: string, settings: string[] = []): Promise<Finished> {
  return run(process.execPath, [join(E2E_DIR, 'scripts', 'stack.mjs'), 'psql', '-q', '-A', '-t', ...settings, '-c', sql], '', { ...process.env, E2E_PROJECT: PROJECT });
}

/** What one statement answers, as the owner of the tables sees it: a single value of JSON, which the statement builds itself. */
export async function queryJson<T>(sql: string): Promise<T> {
  const result = await psql(sql);
  if (result.status !== 0) throw new Error(`stack.mjs psql falló:\n${result.stderr.trim()}`);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new Error(`stack.mjs psql no devolvió un JSON:\n${result.stdout.trim()}`);
  }
}

/** The same of several statements, in order: each one that answers something, a value of JSON on one line. */
export async function queryJsonLines<T>(sql: string[]): Promise<T[]> {
  const result = await psql(sql.join('; '));
  if (result.status !== 0) throw new Error(`stack.mjs psql falló:\n${result.stderr.trim()}`);
  return result.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

/** The error PostgreSQL refuses `sql` with. Run in a transaction that is undone: what it lets through changes nothing, and fails the test. */
export async function refusal(sql: string[]): Promise<{ code: string; message: string }> {
  const result = await psql(['BEGIN', ...sql, 'ROLLBACK'].join('; '), ['-v', 'VERBOSITY=verbose']);
  const error = /ERROR: +([0-9A-Z]{5}): (.*)/.exec(result.stderr);
  if (result.status === 0 || !error) throw new Error(`PostgreSQL no rechazó «${sql.join('; ')}»:\n${result.stderr.trim()}`);
  return { code: error[1], message: error[2].trim() };
}

type Service = 'api' | 'web' | 'webhook';

const containers: Partial<Record<Service, Promise<string>>> = {};

/** The running container of a service of the stack, by the labels Docker Compose gives it. */
function containerOf(service: Service): Promise<string> {
  const labels = [`project=${PROJECT}`, `service=${service}`].flatMap((label) => ['--filter', `label=com.docker.compose.${label}`]);
  return (containers[service] ??= run('docker', ['ps', ...labels, '--format', '{{.Names}}']).then((result) => {
    const names = result.stdout.split(/\r?\n/).filter(Boolean);
    if (result.status !== 0 || names.length !== 1) {
      throw new Error(`No se encontró un solo contenedor ${service} corriendo en el proyecto "${PROJECT}" (${names.join(', ') || 'ninguno'}).\n${result.stderr.trim()}`);
    }
    return names[0];
  }));
}

/**
 * What web/limits.sh does with these variables as the web container starts: the configuration it would
 * write for nginx, printed here in place of written, or the error it stops with.
 */
export async function nginxLimits(variables: Record<string, string>): Promise<{ status: number | null; conf: string; error: string }> {
  const given = Object.entries(variables).flatMap(([name, value]) => ['-e', `${name}=${value}`]);
  const script = "sed 's#/etc/nginx/conf.d/limits.conf#/dev/stdout#' /docker-entrypoint.d/40-limits.sh | sh";
  const { status, stdout, stderr } = await run('docker', ['exec', ...given, await containerOf('web'), 'sh', '-c', script]);
  return { status, conf: stdout, error: stderr.trim() };
}

/**
 * Whose address the limits of nginx count behind `hops` proxies (TRUST_PROXY_HOPS), for each of `times`
 * requests with this X-Forwarded-For: the `$client_address` of web/limits.sh, as a second nginx of the web
 * container says it, with that configuration and nothing else. It is reached by a socket, so the address
 * of the connection is `unix:`.
 */
export async function nginxClients(hops: number, forwardedFor: string, times = 1): Promise<string[]> {
  const script = String.raw`
set -eu
dir=$(mktemp -d)
trap 'nginx -c "$dir/nginx.conf" -s stop; rm -r "$dir"' EXIT
sed "s#/etc/nginx/conf.d/limits.conf#$dir/limits.conf#" /docker-entrypoint.d/40-limits.sh | sh
cat > "$dir/nginx.conf" <<CONF
pid $dir/nginx.pid;
error_log stderr crit;
events {}
http {
  access_log off;
  include $dir/limits.conf;
  server {
    listen unix:$dir/web.sock;
    return 200 "\$client_address\n";
  }
}
CONF
nginx -c "$dir/nginx.conf"
curl -sS --unix-socket "$dir/web.sock" -H "X-Forwarded-For: $FORWARDED_FOR" "http://web/[1-$TIMES]"
`;
  const given = ['-e', `TRUST_PROXY_HOPS=${hops}`, '-e', `FORWARDED_FOR=${forwardedFor}`, '-e', `TIMES=${times}`];
  const container = await containerOf('web');
  const { status, stdout, stderr } = await run('docker', ['exec', '-i', ...given, container, 'sh', '-s'], script);
  if (status !== 0) throw new Error(`El nginx de prueba en ${container} terminó con ${status}:\n${stderr.trim()}`);
  return stdout.split('\n').filter(Boolean);
}

/**
 * A script of Node run in the api container (`node -`, from the standard input), and what it
 * printed. `secrets` reach it as variables of its environment, never on a command line.
 */
async function nodeInApi(script: string, secrets: Record<string, string> = {}): Promise<string> {
  const container = await containerOf('api');
  const names = Object.keys(secrets);
  const result = await run('docker', ['exec', '-i', ...names.flatMap((name) => ['-e', name]), container, 'node', '-'], script, { ...process.env, ...secrets });
  if (result.status !== 0) throw new Error(`El script de Node en ${container} terminó con ${result.status}:\n${result.stderr.trim()}`);
  return result.stdout;
}

/** The lines the container of a service has written since it was made. */
async function logOf(service: Service): Promise<string[]> {
  const container = await containerOf(service);
  const result = await run('docker', ['logs', container]);
  if (result.status !== 0) throw new Error(`docker logs ${container} falló:\n${result.stderr.trim()}`);
  // What Nest writes goes to one or the other by its level.
  return [result.stdout, result.stderr].flatMap((output) => output.split(/\r?\n/)).filter(Boolean);
}

/** The lines the api container has written since it was made, its first start among them. */
export const apiLog = (): Promise<string[]> => logOf('api');

/** A request the server of ALERT_WEBHOOK_URL got: the service `webhook` of docker-compose.e2e.yml. */
export interface WebhookRequest {
  method: string;
  url: string;
  /** Its Content-Type. */
  type: string;
  body: string;
}

/** Every alert the API of the stack has sent to its webhook, of this test and of the rest. */
export async function webhookRequests(): Promise<WebhookRequest[]> {
  return (await logOf('webhook')).map((line) => JSON.parse(line) as WebhookRequest);
}

/**
 * Logins one after another, as if they came from `address`, and the status of each. Straight to the API,
 * from its own container, with the X-Forwarded-For that only nginx writes for anybody outside: every
 * request of this machine reaches the stack from a single address, the one the other tests log in from.
 */
export async function loginsFrom(address: string, logins: { username: string; password: string }[]): Promise<number[]> {
  const script = `
(async () => {
  const statuses = [];
  for (const login of ${JSON.stringify(logins)}) {
    const answer = await fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ${JSON.stringify(address)} },
      body: JSON.stringify(login),
    });
    statuses.push(answer.status);
  }
  process.stdout.write(JSON.stringify(statuses));
})();
`;
  return JSON.parse(await nodeInApi(script)) as number[];
}

/** How a slow upload is sent: `bytes` at a time, one piece every `everyMs` milliseconds. */
export interface Pace {
  bytes: number;
  everyMs: number;
}

/** What the API answered. */
export interface Answer {
  status: number;
  text: string;
}

/** A body smaller than this many pieces of `Pace.bytes` goes in smaller ones: a file of it still arrives over several reads. */
const MIN_PIECES = 8;

/**
 * A request sent from inside the api container straight to the API (no nginx, which would gather
 * the whole body before passing it on), with its body in pieces that arrive one after another, as
 * a slow connection sends them. Spike S5 (docs/multi-tenant-spikes.md) lost the context of the
 * request this way, with 16 KB every 5 ms, where a body sent at once never did.
 */
export async function slowRequest(
  request: { method: 'POST' | 'PUT'; path: string; token: string; space: string; contentType: string; body: Buffer },
  pace: Pace,
): Promise<Answer> {
  const piece = Math.max(1, Math.min(pace.bytes, Math.ceil(request.body.length / MIN_PIECES)));
  const script = `
const http = require('node:http');
const body = Buffer.from(${JSON.stringify(request.body.toString('base64'))}, 'base64');
const request = http.request({
  host: '127.0.0.1',
  port: Number(process.env.PORT) || 3000,
  method: ${JSON.stringify(request.method)},
  path: ${JSON.stringify(request.path)},
  headers: {
    Authorization: 'Bearer ' + process.env.E2E_TOKEN,
    'X-Space': ${JSON.stringify(request.space)},
    'Content-Type': ${JSON.stringify(request.contentType)},
    'Content-Length': body.length,
  },
});
request.on('response', (response) => {
  const parts = [];
  response.on('data', (part) => parts.push(part));
  response.on('end', () => process.stdout.write(JSON.stringify({ status: response.statusCode, text: Buffer.concat(parts).toString('utf8') })));
});
request.on('error', (error) => {
  process.stderr.write(String(error.stack || error));
  process.exitCode = 1;
});
request.flushHeaders();
(async () => {
  for (let at = 0; at < body.length; at += ${piece}) {
    await new Promise((done) => setTimeout(done, ${pace.everyMs}));
    request.write(body.subarray(at, at + ${piece}));
  }
  request.end();
})();
`;
  return JSON.parse(await nodeInApi(script, { E2E_TOKEN: request.token })) as Answer;
}

/** The size of each of these files in the folder of the attachments of `spaceId` (UPLOAD_DIR/<spaceId>), or null where there is none. */
export async function spaceFiles(spaceId: number, names: string[]): Promise<Record<string, number | null>> {
  const script = `
const { statSync } = require('node:fs');
const { join } = require('node:path');
const folder = join(process.env.UPLOAD_DIR || './uploads', ${JSON.stringify(sqlInt(spaceId))});
const sizes = {};
for (const name of ${JSON.stringify(names)}) {
  try {
    sizes[name] = statSync(join(folder, name)).size;
  } catch {
    sizes[name] = null;
  }
}
process.stdout.write(JSON.stringify(sizes));
`;
  return JSON.parse(await nodeInApi(script)) as Record<string, number | null>;
}
