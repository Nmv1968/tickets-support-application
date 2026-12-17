import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Permission } from '@prisma/client';
import type { Request } from 'express';
import * as ts from 'typescript';
import { authUser } from '../common/auth';
import { TooManyAttemptsException } from '../common/retry-after';
import { verifiedPayload } from '../common/session-token';
import { TEST_SPACE, fakeTenantPrisma, inSpace, memberOf, spaceOf, storedMembership, storedUser } from '../common/testing';
import { SESSION_USER, spaceAccess } from '../spaces/access';
import type { SessionUser } from '../spaces/access';
import { spaceContext } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { EventsController, HEARTBEAT_MS } from './events.controller';
import { EventsService } from './events.service';
import type { ChangeEvent, SpaceEvent } from './events.service';
import { FULL_RETRY_MS } from './open-streams';

const SECRET = 'secreto-de-las-pruebas-de-los-eventos-de-32-caracteres';
const DAY_MS = 86_400_000;

/** The space the streams of these tests open in, unless one says otherwise. */
const SPACE = TEST_SPACE;

/** A role the team of SPACE made, with these permissions and nothing else. */
const customRole = (...permissions: Permission[]) => ({ id: 9, name: 'Consulta', systemKey: null, permissions });

describe('the stream of events', () => {
  const jwt = new JwtService({ secret: SECRET });
  /** The users as stored: what a heartbeat reads. 5 and 6 are logged in, with the version of their tokens. */
  let stored: Map<number, SessionUser>;
  let db: { user: { findUnique: jest.Mock }; space: { findFirst: jest.Mock } };
  /** The context each read of a user ran in. */
  let contexts: (SpaceStore | undefined)[];
  let events: EventsService;
  let controller: EventsController;

  beforeEach(() => {
    // On a whole second: the expiry of a token is in whole seconds. The signature of the tokens
    // runs on the queues of Node, which stay real; the clock and the timers are the test's.
    jest.useFakeTimers({ now: new Date('2026-11-13T12:00:00Z'), doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    stored = new Map([
      [5, storedUser({ id: 5, tokenVersion: 2 })],
      [6, storedUser({ id: 6, memberships: [memberOf(SPACE)] })],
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
      space: { findFirst: jest.fn(({ where }: { where: { slug: string } }) => Promise.resolve(where.slug === 'espacio-1' ? spaceOf(1) : null)) },
    };
    events = new EventsService();
    controller = new EventsController(events, fakeTenantPrisma(db).client);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** A token of a session of user `sub`, signed now with the version of the sessions `ver`, lasting `expiresIn` seconds. */
  const tokenOf = (sub: number, ver: number, expiresIn = 12 * 3600) => jwt.signAsync({ sub, ver }, { expiresIn });

  /** A request whose browser is still there. */
  const request = { socket: { destroyed: false } } as Request;

  /** The session of a token as JwtGuard leaves it on the request, its user, in the space `spaceId`, and the request. */
  async function admitted(token: string, spaceId = SPACE) {
    const session = { ...(await verifiedPayload(jwt, token))!, token };
    const user = stored.get(session.sub)!;
    return [authUser(user, (await spaceAccess(fakeTenantPrisma(db).client, user, spaceOf(spaceId).slug))!), session, request] as const;
  }

  /**
   * The stream as Nest sends it: what it gives, and whether it has ended. Opened as a request of the
   * space `spaceId` once JwtGuard filled its context; read outside it, as the timers of its heartbeats
   * run.
   */
  async function open(token: string, spaceId = SPACE) {
    const seen: MessageEvent[] = [];
    let ended = false;
    const opened = await admitted(token, spaceId);
    const stream = await inSpace(spaceId, () => controller.stream(...opened), { userId: opened[0].id, permissions: opened[0].permissions });
    const subscription = stream.subscribe({
      next: (message) => seen.push(message),
      complete: () => (ended = true),
    });
    return { seen, ended: () => ended, close: () => subscription.unsubscribe() };
  }

  const change: SpaceEvent = { spaceId: 1, event: { scope: 'tickets', ticketId: 7, created: null, clientId: null } };
  /** The change as the browsers get it: the space stays on the server. */
  const sent: MessageEvent = { type: 'change', data: { scope: 'tickets', ticketId: 7, created: null, clientId: null } };
  const PING: MessageEvent = { type: 'ping', data: '' };
  const SESSION: MessageEvent = { type: 'session', data: '' };

  /** A change of something in the space `spaceId`, and what the browsers get of it. */
  const changeOf = (scope: ChangeEvent['scope'], spaceId = SPACE): SpaceEvent => ({ spaceId, event: { scope, ticketId: null, created: null, clientId: null } });
  const sentOf = (scope: ChangeEvent['scope']): MessageEvent => ({ type: 'change', data: { scope, ticketId: null, created: null, clientId: null } });

  /** Lets the clock run, and the reads of the database it starts answer. */
  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

  it('passes on each change, and a ping as it opens and at each heartbeat while the session stands', async () => {
    const stream = await open(await tokenOf(5, 2));

    events.emit(change);
    await pass(0);
    await pass(HEARTBEAT_MS);

    expect(stream.seen).toEqual([sent, PING, PING]);
    // As the browsers always got it, field by field.
    expect(JSON.stringify(stream.seen[0].data)).toBe('{"scope":"tickets","ticketId":7,"created":null,"clientId":null}');
    expect(stream.ended()).toBe(false);
    stream.close();
  });

  it('tells who administers the space that there is an alert more of it, and nothing about it', async () => {
    const superadmin = storedUser({ id: 7, isSuperadmin: true, memberships: [] });
    stored.set(7, superadmin);
    const team = storedUser({ id: 8, memberships: [storedMembership('ADMIN', { role: customRole(...Object.values(Permission)) })] });
    stored.set(8, team);
    const streams = [await open(await tokenOf(5, 2)), await open(await tokenOf(7, superadmin.tokenVersion)), await open(await tokenOf(6, 0)), await open(await tokenOf(8, team.tokenVersion))];
    await pass(0);

    events.alertAdded(SPACE);
    events.alertAdded(SPACE + 1);
    events.alertAdded(null);

    const ALERTS: MessageEvent = { type: 'alerts', data: '' };
    // An agent does not read them, nor does a role of the team with every permission.
    expect(streams.map(({ seen }) => seen)).toEqual([[PING, ALERTS], [PING, ALERTS], [PING], [PING]]);
    streams.forEach((stream) => stream.close());
  });

  it('tells a user that their notices changed in the space of the stream, while they may see the cases, and nobody else', async () => {
    stored.get(5)!.memberships = [storedMembership(), memberOf(3)];
    const blind = storedUser({ id: 8, memberships: [storedMembership('AGENT', { role: customRole(Permission.DASHBOARD_VER) })] });
    stored.set(8, blind);
    const [here, there, luis, other] = [await open(await tokenOf(5, 2)), await open(await tokenOf(5, 2), 3), await open(await tokenOf(6, 0)), await open(await tokenOf(8, blind.tokenVersion))];
    await pass(0);

    events.noticesChanged({ spaceId: SPACE, userId: 5 });
    events.noticesChanged({ spaceId: 4, userId: 6 });
    events.noticesChanged({ spaceId: SPACE, userId: 8 });

    const NOTICES: MessageEvent = { type: 'notices', data: '' };
    expect([here, there, luis, other].map(({ seen }) => seen)).toEqual([[PING, NOTICES], [PING], [PING], [PING]]);
    [here, there, luis, other].forEach((stream) => stream.close());
  });

  // One query per heartbeat, the one JwtGuard makes: the stream asks nothing else of the database.
  it('reads its user at each heartbeat as JwtGuard does, and nothing more', async () => {
    const stream = await open(await tokenOf(5, 2));
    await pass(0);
    db.user.findUnique.mockClear();

    await pass(HEARTBEAT_MS);

    expect(db.user.findUnique.mock.calls).toEqual([[{ where: { id: 5 }, select: SESSION_USER }]]);
    expect(db.space.findFirst).not.toHaveBeenCalled();
    stream.close();
  });

  // A timer runs the heartbeat, outside the request the stream opened in (docs/multi-tenant.md 3.1):
  // the read is of the user of the token (forUser), never in a context found where the timer runs.
  it('reads the user at each heartbeat as the user of its token, outside any transaction', async () => {
    const ana = await open(await tokenOf(5, 2));
    const luis = await open(await tokenOf(6, 0));

    await pass(0);

    expect(contexts.map((store) => ({ userId: store?.userId, ownUser: store?.ownUser, spaceId: store?.spaceId, tx: store?.tx }))).toEqual([
      { userId: 5, ownUser: true, spaceId: null, tx: undefined },
      { userId: 6, ownUser: true, spaceId: null, tx: undefined },
    ]);
    expect(spaceContext.getStore()).toBeUndefined();
    ana.close();
    luis.close();
  });

  it('goes on for a superadmin without a membership while they are one', async () => {
    stored.set(5, storedUser({ id: 5, tokenVersion: 2, isSuperadmin: true, memberships: [] }));
    const stream = await open(await tokenOf(5, 2));

    await pass(0);
    expect(stream.seen).toEqual([PING]);

    stored.set(5, storedUser({ id: 5, tokenVersion: 2, memberships: [] }));
    await pass(HEARTBEAT_MS);
    expect(stream.ended()).toBe(true);
  });

  // Opened without naming its space, when it was the only one: the next request without it would have to choose.
  it('goes on in its space when the user joins another one', async () => {
    const stream = await open(await tokenOf(5, 2));

    stored.get(5)!.memberships = [storedMembership(), memberOf(3)];
    await pass(HEARTBEAT_MS);

    expect(stream.seen).toEqual([PING, PING]);
    stream.close();
  });

  it('passes on only the changes of its space', async () => {
    stored.get(5)!.memberships = [memberOf(SPACE), memberOf(3)];
    const here = await open(await tokenOf(5, 2));
    const there = await open(await tokenOf(5, 2), 3);

    events.emit(changeOf('tickets'));
    events.emit(changeOf('catalogs', 3));
    events.emit(changeOf('settings', 4));

    expect(here.seen).toEqual([sentOf('tickets')]);
    expect(there.seen).toEqual([sentOf('catalogs')]);
    here.close();
    there.close();
  });

  // Even the notice of a new case says its code and who registered it.
  it('passes on the changes of the cases only to who may see them, and the others to everybody', async () => {
    stored.get(6)!.memberships = [storedMembership('AGENT', { role: customRole(Permission.DASHBOARD_VER) })];
    const ana = await open(await tokenOf(5, 2));
    const luis = await open(await tokenOf(6, 0));

    events.emit({ spaceId: SPACE, event: { scope: 'tickets', ticketId: 7, created: { code: 'SOP-00007', by: 'Ana' }, clientId: null } });
    for (const scope of ['tickets', 'catalogs', 'settings'] as const) events.emit(changeOf(scope));

    expect(ana.seen).toHaveLength(4);
    expect(luis.seen).toEqual([sentOf('catalogs'), sentOf('settings')]);
    ana.close();
    luis.close();
  });

  describe('when what the user may do in the space changes', () => {
    /** The streams of Ana (5) in SPACE and in space 3, and of Luis (6), an agent, in SPACE. */
    async function three() {
      stored.get(5)!.memberships = [storedMembership(), memberOf(3)];
      const here = await open(await tokenOf(5, 2));
      const there = await open(await tokenOf(5, 2), 3);
      const luis = await open(await tokenOf(6, 0));
      return { here, there, luis, openOnes: () => Object.entries({ here, there, luis }).flatMap(([name, stream]) => (stream.ended() ? [] : [name])) };
    }

    it('says so to their streams of that space, and ends them', async () => {
      const { here, there, luis, openOnes } = await three();

      events.membershipChanged({ userId: 5, spaceId: SPACE });
      events.emit(change);

      expect(openOnes()).toEqual(['there', 'luis']);
      expect(here.seen).toEqual([SESSION]);
      expect(there.seen).toEqual([]);
      expect(luis.seen).toEqual([sent]);
      there.close();
      luis.close();
    });

    it('says so to the streams of everybody with a role whose permissions changed, in its space', async () => {
      const { here, there, luis, openOnes } = await three();
      const agent = stored.get(6)!.memberships[0].role.id;

      events.rolesChanged({ roleId: agent, spaceId: 4 });
      events.rolesChanged({ roleId: 99, spaceId: SPACE });
      expect(openOnes()).toEqual(['here', 'there', 'luis']);

      events.rolesChanged({ roleId: agent, spaceId: SPACE });
      expect(openOnes()).toEqual(['here', 'there']);
      expect(luis.seen).toEqual([SESSION]);
      here.close();
      there.close();
    });

    it('goes on for a superadmin without a membership, whom no role of the space gives anything', async () => {
      stored.set(5, storedUser({ id: 5, tokenVersion: 2, isSuperadmin: true, memberships: [] }));
      const stream = await open(await tokenOf(5, 2));

      for (const roleId of [1, 2]) events.rolesChanged({ roleId, spaceId: SPACE });

      expect(stream.ended()).toBe(false);
      stream.close();
    });

    it.each([
      ['out of the space', () => events.membershipEnded({ userId: 5, spaceId: SPACE }), ['there', 'luis']],
      ['with the space closed', () => events.spaceClosed(SPACE), ['there']],
    ])('ends at once %s, without another message, and the other streams go on', async (_case, tell, left) => {
      const { here, there, luis, openOnes } = await three();

      tell();

      expect(openOnes()).toEqual(left);
      expect(here.seen).toEqual([]);
      there.close();
      luis.close();
    });

    // Changed straight in the database.
    it.each([
      ['another role', () => storedMembership('AGENT')],
      ['other permissions in the role', () => storedMembership('ADMIN', { role: { ...customRole(Permission.CASOS_VER), id: 1 } })],
    ])('says so at the heartbeat that finds %s, and ends', async (_case, membership) => {
      const stream = await open(await tokenOf(5, 2));
      await pass(0);

      stored.get(5)!.memberships = [membership()];
      await pass(HEARTBEAT_MS);

      expect(stream.seen).toEqual([PING, SESSION]);
      expect(stream.ended()).toBe(true);
    });
  });

  describe('the streams one user may have open', () => {
    const MAX = 2;
    let saved: string | undefined;
    beforeEach(() => {
      saved = process.env.EVENTS_MAX_STREAMS;
      process.env.EVENTS_MAX_STREAMS = String(MAX);
      controller = new EventsController(events, fakeTenantPrisma(db).client);
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.EVENTS_MAX_STREAMS;
      else process.env.EVENTS_MAX_STREAMS = saved;
    });

    /** What the stream of one more tab answers: the error Nest sends instead of opening it, or null once it is open. */
    async function oneMore(userId = 5, spaceId = SPACE): Promise<unknown> {
      const opened = await admitted(await tokenOf(userId, stored.get(userId)!.tokenVersion), spaceId);
      const stream = await inSpace(spaceId, () => controller.stream(...opened));
      return new Promise((resolve) => {
        stream.subscribe({ error: resolve });
        resolve(null);
      });
    }

    it('are MAX, in whatever space: one more gets a 429, and the open ones stay', async () => {
      stored.get(5)!.memberships = [memberOf(SPACE), memberOf(3)];
      const first = await open(await tokenOf(5, 2));
      const second = await open(await tokenOf(5, 2), 3);

      const refused = (await oneMore()) as TooManyAttemptsException;

      expect(refused).toBeInstanceOf(TooManyAttemptsException);
      expect(refused.getStatus()).toBe(429);
      expect(refused.retryAfter).toBe(FULL_RETRY_MS / 1000);
      expect(refused.message).toBe(
        'Ya hay 2 pestañas o ventanas abiertas con este usuario, las que pueden recibir los cambios al momento. Cierra alguna para recibirlos en esta.',
      );
      events.emit(change);
      expect([first, second].map((stream) => [stream.ended(), stream.seen.length])).toEqual([
        [false, 1],
        [false, 0],
      ]);
      // Another user has their own.
      expect(await oneMore(6)).toBeNull();
      first.close();
      second.close();
    });

    it('make room again when one ends, whoever ends it', async () => {
      const first = await open(await tokenOf(5, 2));
      await open(await tokenOf(5, 2));
      expect(await oneMore()).toBeInstanceOf(TooManyAttemptsException);

      // The browser closes one.
      first.close();
      expect(await oneMore()).toBeNull();
      expect(await oneMore()).toBeInstanceOf(TooManyAttemptsException);

      // The API ends them all.
      events.sessionsEnded(5);
      expect(await oneMore()).toBeNull();
      expect(await oneMore()).toBeNull();
      expect(await oneMore()).toBeInstanceOf(TooManyAttemptsException);
    });

    // The browser may go before Nest reads the stream: one that was never read would never end.
    it('do not count a stream nobody reads', async () => {
      const opened = await admitted(await tokenOf(5, 2));
      for (let tab = 0; tab < 3 * MAX; tab++) await inSpace(SPACE, () => controller.stream(...opened));

      expect(await oneMore()).toBeNull();
    });
  });

  it('does not open outside the context of a request', async () => {
    const opened = await admitted(await tokenOf(5, 2));

    expect(() => controller.stream(...opened)).toThrow('El flujo de eventos necesita el contexto de un espacio');
  });

  // Told before there was a stream to hear it, and read by JwtGuard before that: only the database says it.
  it.each([
    ['out of the space', () => [storedMembership('ADMIN', { active: false })], []],
    ['with another role', () => [storedMembership('AGENT')], [SESSION]],
  ])('ends at once when its user was left %s while it opened', async (_case, memberships, said) => {
    const opened = await admitted(await tokenOf(5, 2));
    stored.get(5)!.memberships = memberships();
    events.membershipEnded({ userId: 5, spaceId: SPACE });

    const seen: MessageEvent[] = [];
    let ended = false;
    const stream = await inSpace(SPACE, () => controller.stream(...opened));
    stream.subscribe({ next: (message) => seen.push(message), complete: () => (ended = true) });
    await pass(0);

    expect(seen).toEqual(said);
    expect(ended).toBe(true);
  });

  // A slow database must not pile up reads: each stream has at most one waiting.
  it('skips the heartbeats that come while its read of the user is still waiting', async () => {
    let answer: (user: SessionUser) => void = () => undefined;
    db.user.findUnique.mockImplementationOnce(() => new Promise<SessionUser>((resolve) => (answer = resolve)));
    const stream = await open(await tokenOf(5, 2));

    await pass(2.5 * HEARTBEAT_MS);
    expect(db.user.findUnique).toHaveBeenCalledTimes(1);
    expect(stream.seen).toEqual([]);

    answer(stored.get(5)!);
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
    expect(stream.seen.length).toBe(1 + Math.floor((3600 * 1000 - 1) / HEARTBEAT_MS));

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

  // A change made straight in the database is announced to nobody: the heartbeat sees it. What
  // JwtGuard would refuse now, or send to another space, is not for this stream any more.
  it.each([
    ['a newer version of the sessions', () => (stored.get(5)!.tokenVersion = 3)],
    ['the user inactive', () => (stored.get(5)!.active = false)],
    ['the user gone', () => stored.delete(5)],
    ['the user deactivated in the space', () => (stored.get(5)!.memberships = [storedMembership('ADMIN', { active: false })])],
    ['the user in another space', () => (stored.get(5)!.memberships = [memberOf(3)])],
  ])('ends at a heartbeat that finds %s, without a ping', async (_case, edit) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const stream = await open(await tokenOf(5, 2));
    await pass(0);
    expect(stream.seen).toEqual([PING]);

    edit();
    await pass(HEARTBEAT_MS);

    expect(stream.ended()).toBe(true);
    expect(stream.seen).toEqual([PING]);
    // Nothing failed: the answer was no.
    expect(warn).not.toHaveBeenCalled();
  });

  it('ends at a heartbeat that cannot read the user, and says why in the log', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const stream = await open(await tokenOf(5, 2));
    db.user.findUnique.mockRejectedValueOnce(new Error('la base de datos no responde'));

    await pass(HEARTBEAT_MS);

    expect(stream.ended()).toBe(true);
    expect(warn).toHaveBeenCalledWith('No se pudo comprobar la sesión de un flujo de eventos, que se cierra: la base de datos no responde');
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
    .filter((file) => file.endsWith('.ts') && !/[.-]spec\.ts$/.test(file))
    .map((file) => ({ file: file.replace(/\\/g, '/'), text: readFileSync(join(SRC, file), 'utf8') }));
  // The files that import END_SESSIONS, the write that ends the sessions of a user.
  const writers = sources.filter(({ text }) => /import \{[^}]*\bEND_SESSIONS\b[^}]*\} from/.test(text));

  it('tell the streams of events, every one of them', () => {
    // The ones of today, which the search must find: a search that finds none would check nothing.
    expect(writers.map(({ file }) => file)).toEqual(expect.arrayContaining(['auth/auth.service.ts', 'seed.service.ts', 'users/users.service.ts']));
    for (const { file, text } of writers) expect({ file, tells: /\.sessionsEnded\(/.test(text) }).toEqual({ file, tells: true });
  });

  /**
   * Every place a source writes `tokenVersion`, but the rows the tests make up (the testing.ts
   * files, which the build leaves out), as `file: code`: a field of an object given a value
   * (`{ tokenVersion: { increment: 1 } }`, `{ tokenVersion: 0 }`, `{ tokenVersion }`), an assignment
   * to it (`user.tokenVersion = ...`, `++`), and any text that names it, as the SQL of a raw query
   * would (`SET "tokenVersion" = ...`). Reading it is not writing it: `select: { tokenVersion: true
   * }`, `user.tokenVersion !== payload.ver`, a type that declares it.
   */
  function tokenVersionWrites(): string[] {
    const found: string[] = [];
    for (const { file, text } of sources.filter((source) => !/(^|\/)testing\.ts$/.test(source.file))) {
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
    expect(tokenVersionWrites()).toEqual([
      'common/session-token.ts: tokenVersion: { increment: 1 }',
      // Why a package leaves the column out, which writes nothing.
      "spaces/package/package-format.ts: tokenVersion: 'It is of the sessions of the source.'",
    ]);
  });
});
