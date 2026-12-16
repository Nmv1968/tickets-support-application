import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, isIPv6 } from 'node:net';
import type { LookupFunction } from 'node:net';
import { MB } from '../common/uploads';
import { AiError } from './types';
import type { AiRequestInit, Send } from './types';

// The one way out of the API to an address a user typed: the server of a "compatible" provider of AI.
// Whoever configures the AI of a space is not who runs the server, and must not reach through the API
// what only the server reaches: itself, the database, the other containers, the network of the office,
// the metadata of a cloud machine (docs/multi-tenant.md, Q12).

/** An address the API does not call. Its message is for the user, who typed the address: the controller answers it with a 400. */
export class RefusedAddressError extends AiError {}

const refused = (host: string): RefusedAddressError =>
  new RefusedAddressError(
    `La dirección "${host}" es de la red interna del servidor y no se puede usar como proveedor de IA. ` +
      'Si ahí está el servidor de IA del equipo, quien administra la instalación debe agregarla a AI_ALLOWED_HOSTS en el archivo .env.',
  );

const INTERNAL = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // This machine, as 127.0.0.1 is.
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // Shared by the customers of a provider (CGNAT); the metadata of some clouds.
  ['127.0.0.0', 8],
  ['168.63.129.16', 32], // A service of Azure for its machines, at a public address.
  ['169.254.0.0', 16], // Link-local: the metadata of most clouds.
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4], // Multicast, and from 240 on, reserved.
  ['240.0.0.0', 4],
] as const) {
  INTERNAL.addSubnet(network, prefix, 'ipv4');
}
// Of the public IPv6, the two that carry an IPv4 address inside, which may be any of the ones above.
INTERNAL.addSubnet('2001::', 32, 'ipv6');
INTERNAL.addSubnet('2002::', 16, 'ipv6');

/** The IPv6 addresses of the internet. All the others are of this machine, of its network or carry an IPv4 one. */
const PUBLIC_IPV6 = new BlockList();
PUBLIC_IPV6.addSubnet('2000::', 3, 'ipv6');

/** Whether an IP address is not one of the internet. A text that is no address counts as one that is not. */
export function isInternalAddress(address: string): boolean {
  if (isIP(address) === 4) return INTERNAL.check(address, 'ipv4');
  return !isIPv6(address) || !PUBLIC_IPV6.check(address, 'ipv6') || INTERNAL.check(address, 'ipv6');
}

/** A host of AI_ALLOWED_HOSTS, at one port or, without it, at any. */
export interface AllowedHost {
  host: string;
  port: string | null;
}

/** A host as it is compared: the one `URL` gives, without the brackets of an IPv6 address nor the dot a full name may end in. */
const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');

/**
 * AI_ALLOWED_HOSTS: the hosts of the internal network the API may call, separated by commas, each a
 * name or an IP address, with its port or for all of them. `invalid` is what is not one, as a whole
 * URL: it lets nothing through.
 */
export function allowedHosts(env: NodeJS.ProcessEnv): { hosts: AllowedHost[]; invalid: string[] } {
  const hosts: AllowedHost[] = [];
  const invalid: string[] = [];
  for (const entry of (env.AI_ALLOWED_HOSTS ?? '').split(/[\s,]+/).filter(Boolean)) {
    const url = `http://${isIPv6(entry) ? `[${entry}]` : entry}`;
    // Nothing of a URL besides its host and its port.
    if (/[/?#@\\]/.test(entry) || !URL.canParse(url)) invalid.push(entry);
    // From the text, not from the URL, which leaves out an 80.
    else hosts.push({ host: hostOf(new URL(url)), port: /:(\d+)$/.exec(url)?.[1] ?? null });
  }
  return { hosts, invalid };
}

/** The addresses of a name. */
export type Resolve = (host: string) => Promise<string[]>;

const systemResolve: Resolve = async (host) => (await lookup(host, { all: true })).map(({ address }) => address);

/**
 * The addresses the request may connect to, or throws. A name without a dot is never of the internet
 * (`localhost`, the services of Docker Compose): refused without asking for its address. Any other one
 * is refused when one of its addresses is internal.
 */
async function reachable(url: URL, resolve: Resolve): Promise<string[]> {
  const host = hostOf(url);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const allowed = allowedHosts(process.env).hosts.some((entry) => entry.host === host && (entry.port === null || entry.port === port));
  const isAddress = isIP(host) !== 0;
  if (!allowed && !isAddress && !host.includes('.')) throw refused(host);
  const addresses = isAddress ? [host] : await resolve(host);
  if (!allowed && addresses.some(isInternalAddress)) throw refused(host);
  return addresses;
}

/**
 * Gives a connection the addresses that were checked. Asked again, the name could answer another one:
 * whoever owns it decides what it says each time.
 */
const pinned =
  (addresses: string[]): LookupFunction =>
  (_host, options, callback) => {
    const found = addresses.map((address) => ({ address, family: isIP(address) }));
    if (options.all) callback(null, found);
    else callback(null, found[0].address, found[0].family);
  };

/** The answer once its headers arrive. With the headers `fetch` would send, which some providers ask for. */
function send(url: URL, { method, headers, body, signal }: AiRequestInit, addresses: string[]): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    request({
      protocol: url.protocol,
      hostname: hostOf(url),
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: { Accept: '*/*', 'User-Agent': 'node', ...headers },
      lookup: pinned(addresses),
      // A connection of its own, never one another request left open.
      agent: false,
      signal,
    })
      .once('response', resolve)
      // Also after the answer starts: an error nobody listens to would end the API.
      .on('error', reject)
      // Over without an answer nor an error: Node closes a connection that changes to another protocol (101).
      .once('close', () => reject(new Error('closed without an answer')))
      .end(body);
  });
}

/** The largest answer that is read: far more than a list of models or the text of a reply takes. */
export const MAX_ANSWER_BYTES = 5 * MB;

/** What is set aside for an answer before any of it comes. Most take less. */
const FIRST_BYTES = 64 * 1024;

/**
 * The text of an answer, in memory that grows with it up to a limit: whoever owns the server decides how
 * much it sends, and one that never ended would take all the memory of the API, which is the one of every
 * space. Copied piece by piece, because each one kept apart costs its own memory, and they may be of one
 * byte.
 */
async function textOf(answer: IncomingMessage): Promise<string> {
  const tooLarge = (): AiError => new AiError(`La respuesta del proveedor de IA es demasiado grande (más de ${MAX_ANSWER_BYTES / MB} MB).`);
  if (Number(answer.headers['content-length']) > MAX_ANSWER_BYTES) {
    answer.destroy();
    throw tooLarge();
  }
  let body = Buffer.allocUnsafe(FIRST_BYTES);
  let size = 0;
  for await (const piece of answer as AsyncIterable<Buffer>) {
    const needed = size + piece.length;
    // To leave the loop closes the connection.
    if (needed > MAX_ANSWER_BYTES) throw tooLarge();
    if (needed > body.length) {
      const larger = Buffer.allocUnsafe(Math.min(Math.max(needed, 2 * body.length), MAX_ANSWER_BYTES));
      body.copy(larger, 0, 0, size);
      body = larger;
    }
    size += piece.copy(body, size);
  }
  return new TextDecoder().decode(body.subarray(0, size));
}

/**
 * `fetch` for an address a user typed (see above), as `httpJson` uses it. Calls only the internet and
 * the hosts of AI_ALLOWED_HOSTS, and throws `RefusedAddressError` for any other. It does not follow a
 * redirect, which could lead anywhere: it is refused too, and what came with it is not read. Nor does it
 * read an answer of more than `MAX_ANSWER_BYTES`.
 */
export function guardedFetch(resolve: Resolve = systemResolve): Send {
  return async (address, init) => {
    if (!URL.canParse(address)) throw new AiError('La URL del servidor no es válida.');
    const url = new URL(address);
    const addresses = await reachable(url, resolve);
    /** The error of a request that ran out of time, as `fetch` gives it. */
    const failed = (error: unknown): never => {
      throw init.signal.aborted ? init.signal.reason : error;
    };
    const answer = await send(url, init, addresses).catch(failed);
    const status = answer.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      answer.destroy();
      throw new RefusedAddressError('El servidor de esa URL responde con una redirección a otra dirección, que no se sigue. Escribe la URL final del proveedor.');
    }
    return { status, text: () => textOf(answer).catch(failed) };
  };
}
