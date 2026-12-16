import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { E2E_DIR, PROJECT } from './env';

/**
 * The stack of E2E_PROJECT seen from inside, for what the screens and the API do not show: the
 * database, through `node scripts/stack.mjs psql` as support/upgrade.ts reads it, and the api
 * container, through `docker exec`. Only for a stack of scripts/stack.mjs: E2E_BASE_URL alone does
 * not say which stack that is.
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

let apiName: Promise<string> | undefined;

/** The running api container of the stack, by the labels Docker Compose gives it. */
function apiContainer(): Promise<string> {
  apiName ??= run('docker', ['ps', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--filter', 'label=com.docker.compose.service=api', '--format', '{{.Names}}']).then(
    (result) => {
      const names = result.stdout.split(/\r?\n/).filter(Boolean);
      if (result.status !== 0 || names.length !== 1) {
        throw new Error(`No se encontró un solo contenedor api corriendo en el proyecto "${PROJECT}" (${names.join(', ') || 'ninguno'}).\n${result.stderr.trim()}`);
      }
      return names[0];
    },
  );
  return apiName;
}

/**
 * A script of Node run in the api container (`node -`, from the standard input), and what it
 * printed. `secrets` reach it as variables of its environment, never on a command line.
 */
async function nodeInApi(script: string, secrets: Record<string, string> = {}): Promise<string> {
  const container = await apiContainer();
  const names = Object.keys(secrets);
  const result = await run('docker', ['exec', '-i', ...names.flatMap((name) => ['-e', name]), container, 'node', '-'], script, { ...process.env, ...secrets });
  if (result.status !== 0) throw new Error(`El script de Node en ${container} terminó con ${result.status}:\n${result.stderr.trim()}`);
  return result.stdout;
}

/** The lines the api container has written since it was made, its first start among them. */
export async function apiLog(): Promise<string[]> {
  const container = await apiContainer();
  const result = await run('docker', ['logs', container]);
  if (result.status !== 0) throw new Error(`docker logs ${container} falló:\n${result.stderr.trim()}`);
  // What Nest writes goes to one or the other by its level.
  return [result.stdout, result.stderr].flatMap((output) => output.split(/\r?\n/)).filter(Boolean);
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
export async function slowRequest(request: { method: 'POST' | 'PUT'; path: string; token: string; contentType: string; body: Buffer }, pace: Pace): Promise<Answer> {
  const piece = Math.max(1, Math.min(pace.bytes, Math.ceil(request.body.length / MIN_PIECES)));
  const script = `
const http = require('node:http');
const body = Buffer.from(${JSON.stringify(request.body.toString('base64'))}, 'base64');
const request = http.request({
  host: '127.0.0.1',
  port: Number(process.env.PORT) || 3000,
  method: ${JSON.stringify(request.method)},
  path: ${JSON.stringify(request.path)},
  headers: { Authorization: 'Bearer ' + process.env.E2E_TOKEN, 'Content-Type': ${JSON.stringify(request.contentType)}, 'Content-Length': body.length },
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
