import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Logger, UnauthorizedException } from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as ts from 'typescript';
import { SESSION_OVER_MESSAGE } from '../common/auth';
import { fakeTenantPrisma, inRequest, inSpace } from '../common/testing';
import { spaceContext } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { EventsController, HEARTBEAT_MS } from './events.controller';
import { EventsService } from './events.service';
import type { ChangeEvent } from './events.service';

const SECRET = 'secreto-de-las-pruebas-de-los-eventos-de-32-caracteres';
const DAY_MS = 86_400_000;

/** The space the streams of these tests open in, unless one says otherwise. */
const SPACE = 1;

/** The users as stored: what a heartbeat reads. 5 and 6 are logged in, with the version of their tokens. */
interface Stored {
  active: boolean;
  tokenVersion: number;
}

describe('the stream of events', () => {
  const jwt = new JwtService({ secret: SECRET });
  let stored: Map<number, Stored>;
  let db: { user: { findUnique: jest.Mock } };
  /** The context each read of a user ran in. */
  let contexts: (SpaceStore | undefined)[];
  let events: EventsService;
  let controller: EventsController;

  beforeEach(() => {
    // On a whole second: the expiry of a token is in whole seconds. The signature of the tokens
    // runs on the queues of Node, which stay real; the clock and the timers are the test's.
    jest.useFakeTimers({ now: new Date('2026-11-13T12:00:00Z'), doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    stored = new Map([
      [5, { active: true, tokenVersion: 2 }],
      [6, { active: true, tokenVersion: 0 }],
    ]);
    contexts = [];
    db = {
      user: {
        findUnique: jest.fn(({ where }: { where: { id: number } }) => {
          contexts.push(spaceContext.getStore());
          const user = stored.get(where.id);
          return Promise.resolve(user ? { ...user } : null);
        }),
      },
    };
    events = new EventsService();
    controller = new EventsController(events, jwt, fakeTenantPrisma(db).client);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** A token of a session of user `sub`, signed now with the version of the sessions `ver`, lasting `expiresIn` seconds. */
  const tokenOf = (sub: number, ver: number, expiresIn = 12 * 3600) => jwt.signAsync({ sub, role: 'AGENT', ver }, { expiresIn });

  /**
   * The stream as Nest sends it: what it gives, and whether it has ended. Opened as a request of the
   * space `spaceId` (null: an installation without a default space) once JwtGuard filled its context;
   * read outside it, as the timers of its heartbeats run.
   */
  async function open(token: string, spaceId: number | null = SPACE) {
    const seen: MessageEvent[] = [];
    let ended = false;
    const opening = () => controller.stream(`Bearer ${token}`);
    const stream = await (spaceId === null ? inRequest(opening) : inSpace(spaceId, opening));
    const subscription = stream.subscribe({
      next: (message) => seen.push(message),
      complete: () => (ended = true),
    });
    return { seen, ended: () => ended, close: () => subscription.unsubscribe() };
  }

  const change: ChangeEvent = { spaceId: 1, scope: 'tickets', ticketId: 7, created: null, clientId: null };
  /** The change as the browsers get it: the space stays on the server. */
  const sent: MessageEvent = { type: 'change', data: { scope: 'tickets', ticketId: 7, created: null, clientId: null } };
  const PING: MessageEvent = { type: 'ping', data: '' };

  /** Lets the clock run, and the reads of the database it starts answer. */
  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

  it('passes on each change, and a ping at each heartbeat while the session stands', async () => {
    const stream = await open(await tokenOf(5, 2));

    events.emit(change);
    await pass(HEARTBEAT_MS);
    await pass(HEARTBEAT_MS);

    expect(stream.seen).toEqual([sent, PING, PING]);
    // As the browsers always got it, field by field.
    expect(JSON.stringify(stream.seen[0].data)).toBe('{"scope":"tickets","ticketId":7,"created":null,"clientId":null}');
    expect(stream.ended()).toBe(false);
    stream.close();
  });

  // One read by the primary key per heartbeat: the stream asks nothing else of the database.
  it('reads the state and the version of the sessions of its user at each heartbeat, and nothing more', async () => {
    const stream = await open(await tokenOf(5, 2));
    expect(db.user.findUnique).not.toHaveBeenCalled();

    await pass(HEARTBEAT_MS);

    expect(db.user.findUnique.mock.calls).toEqual([[{ where: { id: 5 }, select: { active: true, tokenVersion: true } }]]);
    stream.close();
  });

  // A timer runs the heartbeat, outside the request the stream opened in (docs/multi-tenant.md 3.1):
  // the space of the read is the one taken as the stream opened, named to it, never one found where the timer runs.
  it('reads the user at each heartbeat in the space the stream opened in, outside any transaction', async () => {
    const one = await open(await tokenOf(5, 2), 1);
    const three = await open(await tokenOf(6, 0), 3);

    await pass(HEARTBEAT_MS);

    expect(contexts.map((store) => ({ spaceId: store?.spaceId, tx: store?.tx }))).toEqual([
      { spaceId: 1, tx: undefined },
      { spaceId: 3, tx: undefined },
    ]);
    expect(spaceContext.getStore()).toBeUndefined();
    one.close();
    three.close();
  });

  // An installation without a default space still has its streams, as in phase 1B: the user is global.
  it('reads the user without a space when the stream opened without one', async () => {
    const stream = await open(await tokenOf(5, 2), null);

    await pass(HEARTBEAT_MS);

    expect(stream.seen).toEqual([PING]);
    expect(contexts.map((store) => store?.spaceId ?? null)).toEqual([null]);
    stream.close();
  });

  it('does not open outside the context of a request', async () => {
    await expect(controller.stream(`Bearer ${await tokenOf(5, 2)}`)).rejects.toThrow('El flujo de eventos necesita el contexto de un espacio');
  });

  // A slow database must not pile up reads: each stream has at most one waiting.
  it('skips the heartbeats that come while its read of the user is still waiting', async () => {
    let answer: (user: Stored) => void = () => undefined;
    db.user.findUnique.mockImplementationOnce(() => new Promise<Stored>((resolve) => (answer = resolve)));
    const stream = await open(await tokenOf(5, 2));

    await pass(3 * HEARTBEAT_MS);
    expect(db.user.findUnique).toHaveBeenCalledTimes(1);
    expect(stream.seen).toEqual([]);

    answer({ active: true, tokenVersion: 2 });
    await pass(0);
    expect(stream.seen).toEqual([PING]);
    await pass(HEARTBEAT_MS);
    expect(db.user.findUnique).toHaveBeenCalledTimes(2);
    expect(stream.seen).toEqual([PING, PING]);
    stream.close();
  });

  it('ends at once when the API ends the sessions of its user, and the streams of other users go on', async () => {
    const ana = await open(await tokenOf(5, 2));
    const otherAna = await open(await tokenOf(5, 2));
    const luis = await open(await tokenOf(6, 0));

    events.sessionsEnded(5);
    events.emit(change);

    expect(ana.ended()).toBe(true);
    expect(otherAna.ended()).toBe(true);
    expect(ana.seen).toEqual([]);
    expect(luis.ended()).toBe(false);
    expect(luis.seen).toEqual([sent]);
    luis.close();
  });

  it('ends when the token it was opened with expires, not before', async () => {
    const stream = await open(await tokenOf(5, 2, 3600));

    await pass(3600 * 1000 - 1);
    expect(stream.ended()).toBe(false);
    expect(stream.seen.length).toBe(Math.floor((3600 * 1000 - 1) / HEARTBEAT_MS));

    await pass(1);
    expect(stream.ended()).toBe(true);
  });

  // Node fires at once a timer of more than about 24.8 days: the stream would end as it opens.
  it('lasts a token whose lifetime is longer than a timer of Node can wait, and ends at its expiry', async () => {
    const stream = await open(await tokenOf(5, 2, 30 * 86_400));

    await pass(1_000);
    expect(stream.ended()).toBe(false);

    // In one jump: a heartbeat still reading skips the next ones, so there is one read, not a hundred thousand.
    jest.advanceTimersByTime(30 * DAY_MS - 1_000 - 1);
    await pass(0);
    expect(stream.ended()).toBe(false);

    jest.advanceTimersByTime(1);
    await pass(0);
    expect(stream.ended()).toBe(true);
  });

  // A change made straight in the database is announced to nobody: the heartbeat sees it.
  it.each([
    ['a newer version of the sessions', () => (stored.get(5)!.tokenVersion = 3)],
    ['the user inactive', () => (stored.get(5)!.active = false)],
    ['the user gone', () => stored.delete(5)],
  ])('ends at a heartbeat that finds %s, without a ping', async (_case, edit) => {
    const stream = await open(await tokenOf(5, 2));
    await pass(HEARTBEAT_MS);
    expect(stream.seen).toEqual([PING]);

    edit();
    await pass(HEARTBEAT_MS);

    expect(stream.ended()).toBe(true);
    expect(stream.seen).toEqual([PING]);
  });

  it('ends at a heartbeat that cannot read the user, and says why in the log', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const stream = await open(await tokenOf(5, 2));
    db.user.findUnique.mockRejectedValueOnce(new Error('la base de datos no responde'));

    await pass(HEARTBEAT_MS);

    expect(stream.ended()).toBe(true);
    expect(warn).toHaveBeenCalledWith('No se pudo comprobar la sesión de un flujo de eventos, que se cierra: la base de datos no responde');
  });

  // JwtGuard has accepted it a moment before; it can only fail here if it expired in between.
  it('answers 401 in Spanish to a token it cannot read', async () => {
    await expect(inSpace(SPACE, () => controller.stream('Bearer basura'))).rejects.toEqual(new UnauthorizedException(SESSION_OVER_MESSAGE));
    await expect(inSpace(SPACE, () => controller.stream(undefined))).rejects.toEqual(new UnauthorizedException(SESSION_OVER_MESSAGE));
  });

  // The server waits for every answer in progress before it closes: a stream left open would keep
  // the API from stopping until `docker stop` killed it.
  it('ends every stream when the API closes, and one opened after it at once', async () => {
    const ana = await open(await tokenOf(5, 2));
    const luis = await open(await tokenOf(6, 0));

    events.beforeApplicationShutdown();

    expect(ana.ended()).toBe(true);
    expect(luis.ended()).toBe(true);
    const late = await open(await tokenOf(5, 2));
    expect(late.ended()).toBe(true);
    expect(late.seen).toEqual([]);
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});

// Read from the source folder, so that a new place that ends sessions is looked at too. Left out,
// the streams of those sessions would stay open until their next heartbeat.
describe('the places that end the sessions of a user', () => {
  const SRC = join(__dirname, '..');
  const sources = (readdirSync(SRC, { recursive: true }) as string[])
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
    .map((file) => ({ file: file.replace(/\\/g, '/'), text: readFileSync(join(SRC, file), 'utf8') }));
  // The files that import END_SESSIONS, the write that ends the sessions of a user.
  const writers = sources.filter(({ text }) => /import \{[^}]*\bEND_SESSIONS\b[^}]*\} from/.test(text));

  it('tell the streams of events, every one of them', () => {
    // The ones of today, which the search must find: a search that finds none would check nothing.
    expect(writers.map(({ file }) => file)).toEqual(expect.arrayContaining(['auth/auth.service.ts', 'seed.service.ts', 'users/users.service.ts']));
    for (const { file, text } of writers) expect({ file, tells: /\.sessionsEnded\(/.test(text) }).toEqual({ file, tells: true });
  });

  /**
   * Every place a source writes `tokenVersion`, as `file: code`: a field of an object given a value
   * (`{ tokenVersion: { increment: 1 } }`, `{ tokenVersion: 0 }`, `{ tokenVersion }`), an assignment
   * to it (`user.tokenVersion = ...`, `++`), and any text that names it, as the SQL of a raw query
   * would (`SET "tokenVersion" = ...`). Reading it is not writing it: `select: { tokenVersion: true
   * }`, `user.tokenVersion !== payload.ver`, a type that declares it.
   */
  function tokenVersionWrites(): string[] {
    const found: string[] = [];
    for (const { file, text } of sources) {
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const named = (name: ts.Node): boolean => (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'tokenVersion';
      const target = (node: ts.Expression): boolean =>
        (ts.isPropertyAccessExpression(node) && named(node.name)) || (ts.isElementAccessExpression(node) && named(node.argumentExpression));
      const assigns = (node: ts.BinaryExpression): boolean =>
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && target(node.left);
      const steps = (node: ts.PrefixUnaryExpression | ts.PostfixUnaryExpression): boolean =>
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) && target(node.operand);
      // A text, not the name of a field written as one ('tokenVersion': ..., user['tokenVersion']).
      const names = (node: ts.Node): boolean =>
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) &&
        node.text.includes('tokenVersion') &&
        !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) &&
        !(ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node);
      const visit = (node: ts.Node): void => {
        if (
          (ts.isPropertyAssignment(node) && named(node.name) && node.initializer.kind !== ts.SyntaxKind.TrueKeyword) ||
          (ts.isShorthandPropertyAssignment(node) && named(node.name)) ||
          (ts.isBinaryExpression(node) && assigns(node)) ||
          ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && steps(node)) ||
          names(node)
        ) {
          found.push(`${file}: ${node.getText(source)}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    return found;
  }

  // A write of its own, without END_SESSIONS, is a place that ends sessions the test above never
  // sees: the streams of those sessions would stay open. END_SESSIONS itself is the one write.
  it('write tokenVersion only through END_SESSIONS', () => {
    expect(tokenVersionWrites()).toEqual(['common/session-token.ts: tokenVersion: { increment: 1 }']);
  });
});
