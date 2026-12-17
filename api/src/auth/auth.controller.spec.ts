import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Logger, UnauthorizedException } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { compare, compareSync, getRounds, hash, hashSync } from 'bcryptjs';
import type { JwtService } from '@nestjs/jwt';
import type { Request, Response } from 'express';
import { sessionOver } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { TooManyAttemptsException } from '../common/retry-after';
import { sessionCookieName } from '../common/session-cookie';
import type { RequestSession } from '../common/session-token';
import {
  ADMIN_USER,
  AGENT_USER,
  NO_SPACE,
  fakeAudit,
  fakeTenantPrisma,
  inRequests,
  inSpace,
  memberOf,
  spaceOf,
  spaceTable,
  storedMembership,
  storedSpace,
  storedUser,
  testUser,
} from '../common/testing';
import { THROTTLE_ENV } from '../common/throttle';
import { EventsService } from '../events/events.service';
import { SESSION_USER } from '../spaces/access';
import type { SessionUser } from '../spaces/access';
import { DEFAULT_SPACE_SETTING } from '../spaces/default-space';
import { spaceContext } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { SPACE_NOT_FOUND, SPACE_NOT_FOUND_MESSAGE, SpaceNotFoundException } from '../spaces/space-errors';
import { BUSY_MESSAGE, PASSWORD_COST, hashPassword, passwordWork } from '../users/credentials';
import { COMMON_PASSWORD_MESSAGE, USERNAME_PASSWORD_MESSAGE } from '../users/passwords';
import { MAX_ADDRESSES } from './address-failures';
import { AuthController } from './auth.controller';
import { ADDRESS_LIMIT_MESSAGE, AuthService, DUMMY_HASH, LOCKED_MESSAGE, dummyHash } from './auth.service';
import { LOCK_MS, MAX_FAILURES, MAX_FAILURES_EVERYWHERE, MAX_TRACKED } from './login-failures';

// bcrypt, watched: which hash each login compares with is what these tests look at. At the cost of the
// passwords of now it takes a quarter of a second each time: here the comparisons with a hash of that
// cost are answered at once (`mockCompare`), and what is hashed takes a low one.
jest.mock('bcryptjs', () => {
  const actual = jest.requireActual<typeof import('bcryptjs')>('bcryptjs');
  return {
    ...actual,
    compare: jest.fn((password: string, stored: string) => mockCompare(password, stored)),
    hash: jest.fn((password: string) => actual.hash(password, 4)),
  };
});

const compareMock = compare as jest.MockedFunction<(password: string, hash: string) => Promise<boolean>>;
const hashMock = hash as jest.MockedFunction<(password: string, cost: number) => Promise<string>>;

/** A hash made now, with what stands for the one of `secreto1`. */
const ANA_HASH = `$2b$12$${'a'.repeat(53)}`;

function mockCompare(password: string, stored: string): Promise<boolean> {
  if (stored === ANA_HASH) return Promise.resolve(password === 'secreto1');
  if (stored.endsWith(DUMMY_HASH.slice('$2b$12$'.length))) return Promise.resolve(false);
  return jest.requireActual<typeof import('bcryptjs')>('bcryptjs').compare(password, stored);
}

/** The address of the client of the logins, as `trust proxy` gives it. */
const IP = '10.0.0.1';
/** Failed logins a minute from one address when LOGIN_RATE_LIMIT is not set. */
const ADDRESS_LIMIT = THROTTLE_ENV.LOGIN_RATE_LIMIT.fallback;

/** The answer of a request, as far as the cookie of the session goes. */
const fakeResponse = () => ({ cookie: jest.fn(), clearCookie: jest.fn() });

/** The session of somebody whose password was never changed. */
const sessionOf = (user: AuthUser): RequestSession => ({ sub: user.id, ver: 0, token: 'token-de-antes' });

/** The routes as the MCP server or another program calls them: with no header of the web. Each call in the context of a request that has no space yet. */
function client(controller: AuthController) {
  const req = { headers: {} } as Request;
  const res = fakeResponse() as unknown as Response;
  return inRequests(
    {
      login: (dto: { username: string; password: string; space?: string }, ip: string) => controller.login(dto, ip, req, res),
      changePassword: (user: AuthUser, dto: { current: string; next: string }, ip = IP) => controller.changePassword(user, sessionOf(user), dto, ip, req, res),
    },
    null,
  );
}
type Client = ReturnType<typeof client>;

describe('login', () => {
  type Row = SessionUser & { passwordHash: string | null };
  const agent = [storedMembership('AGENT')];
  const suspended = { ...storedMembership().space, status: 'SUSPENDED' as const };
  const users: Record<string, Row> = {
    ana: storedUser({ id: 5, username: 'ana', name: 'Ana', passwordHash: ANA_HASH, memberships: agent }),
    inactiva: storedUser({ id: 6, username: 'inactiva', name: 'Inactiva', active: false, passwordHash: ANA_HASH, tokenVersion: 1 }),
    nueva: storedUser({ id: 7, username: 'nueva', name: 'Nueva', passwordHash: null, memberships: agent }),
    // Her password was changed twice: the tokens of before carry 0 or 1.
    jefa: storedUser({ id: 8, username: 'jefa', name: 'Jefa', passwordHash: ANA_HASH, tokenVersion: 2 }),
    // With the right password and nowhere to work: deactivated in their space, taken out of it, in one
    // that is suspended, and in none.
    'sin-acceso': storedUser({ id: 9, username: 'sin-acceso', passwordHash: ANA_HASH, memberships: [storedMembership('AGENT', { active: false })] }),
    quitada: storedUser({ id: 10, username: 'quitada', passwordHash: ANA_HASH, memberships: [storedMembership('ADMIN', { removedAt: new Date() })] }),
    suspendida: storedUser({ id: 11, username: 'suspendida', passwordHash: ANA_HASH, memberships: [storedMembership('ADMIN', { space: suspended })] }),
    suelta: storedUser({ id: 12, username: 'suelta', passwordHash: ANA_HASH, memberships: [] }),
    raiz: storedUser({ id: 13, username: 'raiz', name: 'Raíz', passwordHash: ANA_HASH, isSuperadmin: true, memberships: [] }),
    duena: storedUser({ id: 14, username: 'duena', name: 'Dueña', passwordHash: ANA_HASH, isSuperadmin: true }),
    varias: storedUser({ id: 15, username: 'varias', name: 'Varias', passwordHash: ANA_HASH, memberships: [memberOf(1, 'ADMIN'), memberOf(2)] }),
  };
  /** Ana as a route knows her, once she is logged in. */
  const ana = { ...AGENT_USER, id: 5 };

  const byId = (id: number): Row | undefined => Object.values(users).find((row) => row.id === id);

  // The change of the own password is answered too, without storing it: the password of each user stays.
  // The installation has one space, unless `spaces` says which ones.
  const setup = (...spaces: ReturnType<typeof storedSpace>[]) => {
    /** The context each read of a login ran in. */
    const contexts: (SpaceStore | undefined)[] = [];
    const db = fakeTenantPrisma({
      space: spaceTable(...(spaces.length > 0 ? spaces : [storedSpace()])),
      instanceSetting: { findUnique: jest.fn().mockResolvedValue({ key: DEFAULT_SPACE_SETTING, value: 1 }) },
      user: {
        // By the name, and then by the id of who it was.
        findUnique: jest.fn(({ where }: { where: { username?: string; id?: number }; select: object }) => {
          contexts.push(spaceContext.getStore());
          return Promise.resolve((where.username === undefined ? byId(where.id!) : users[where.username]) ?? null);
        }),
        findUniqueOrThrow: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve(byId(where.id))),
        update: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve({ ...byId(where.id), tokenVersion: 9 })),
        updateMany: jest.fn<Promise<{ count: number }>, [object]>(() => {
          contexts.push(spaceContext.getStore());
          return Promise.resolve({ count: 1 });
        }),
      },
      membership: {
        findMany: jest.fn<Promise<{ spaceId: number }[]>, [object]>(() => {
          contexts.push(spaceContext.getStore());
          return Promise.resolve([{ spaceId: 1 }, { spaceId: 4 }]);
        }),
      },
    });
    const jwt = { signAsync: jest.fn().mockResolvedValue('token-firmado') };
    const audit = fakeAudit();
    const service = new AuthService(db.client, jwt as unknown as JwtService, new EventsService(), audit.service);
    const routes = new AuthController(service);
    return { db, jwt, audit, contexts, service, routes, controller: client(routes) };
  };

  // The limit of failed logins per address and how long a session lasts are read when the service is
  // created: the ones of the environment of whoever runs the tests must not count.
  const { LOGIN_RATE_LIMIT, JWT_EXPIRES_IN } = process.env;
  beforeAll(() => {
    delete process.env.LOGIN_RATE_LIMIT;
    delete process.env.JWT_EXPIRES_IN;
  });
  afterAll(() => {
    if (LOGIN_RATE_LIMIT !== undefined) process.env.LOGIN_RATE_LIMIT = LOGIN_RATE_LIMIT;
    if (JWT_EXPIRES_IN !== undefined) process.env.JWT_EXPIRES_IN = JWT_EXPIRES_IN;
  });

  const refusal = async (attempt: Promise<unknown>): Promise<HttpException> => {
    const error = await attempt.then(
      () => null,
      (thrown: unknown) => thrown,
    );
    if (!(error instanceof HttpException)) throw new Error(`expected an HTTP error, got ${String(error)}`);
    return error;
  };

  let now = 1_000_000;
  beforeEach(() => {
    compareMock.mockClear();
    hashMock.mockClear();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it('answers a token and the user for the right password, the username in any case', async () => {
    const { controller } = setup();

    expect(await controller.login({ username: ' ANA ', password: 'secreto1' }, IP)).toEqual({
      token: 'token-firmado',
      user: {
        id: 5,
        username: 'ana',
        name: 'Ana',
        superadmin: false,
        mustChangePassword: false,
        space: { id: 1, slug: 'espacio-1', name: 'Espacio 1' },
        role: 'AGENT',
        spaceRole: { id: 2, name: 'Agente', systemKey: 'AGENT' },
        permissions: AGENT_USER.permissions,
        viaSuperadmin: false,
      },
      space: { id: 1, slug: 'espacio-1', name: 'Espacio 1' },
      multiSpace: false,
      defaultSpace: true,
    });
  });

  // The web goes straight to the screen that asks for a new password.
  it('says whether the password is one the console gave them', async () => {
    const { db, controller } = setup();
    db.user.findUnique.mockImplementation(() => Promise.resolve({ ...users.ana, mustChangePassword: true }));

    expect((await controller.login({ username: 'ana', password: 'secreto1' }, IP)).user).toMatchObject({ id: 5, mustChangePassword: true });
  });

  // The web shows what the permissions allow from the answer; the API reads them again in each request
  // (JwtGuard). The token says only whose it is, and the version of the sessions of the user: once it
  // goes up, the token is refused.
  it('says the role of the user in the answer, and only the user and the version of the sessions in the token', async () => {
    const { controller, jwt } = setup();

    expect((await controller.login({ username: 'jefa', password: 'secreto1' }, IP)).user.role).toBe('ADMIN');
    expect((await controller.login({ username: 'ana', password: 'secreto1' }, IP)).user.role).toBe('AGENT');

    // And since when the session is: the cookie of a browser lasts what is left of it.
    const iat = now / 1000;
    expect(jwt.signAsync.mock.calls).toEqual([
      [{ sub: 8, ver: 2, iat }, { expiresIn: 12 * 3600 }],
      [{ sub: 5, ver: 0, iat }, { expiresIn: 12 * 3600 }],
    ]);
  });

  // Before anybody is known, a username of any space: what allSpaces is for, and only reads. Once the
  // password says who it is, what JwtGuard reads of them, and as it does: forUser.
  it('reads the account by its name, and their memberships only after the right password', async () => {
    const { db, contexts, controller } = setup();

    await controller.login({ username: 'ana', password: 'secreto1' }, IP);

    expect(db.user.findUnique.mock.calls).toEqual([
      [{ where: { username: 'ana' }, select: { id: true, active: true, passwordHash: true, tokenVersion: true } }],
      [{ where: { id: 5 }, select: SESSION_USER }],
    ]);
    expect(contexts).toEqual([
      expect.objectContaining({ allSpaces: true, spaceId: null }),
      expect.objectContaining({ ownUser: true, userId: 5, spaceId: null, allSpaces: false }),
    ]);
    // Only whether theirs is the default one is looked up, and not which one it is.
    expect(db.space.findFirst.mock.calls).toEqual([[{ where: { id: 1, deletedAt: null }, select: { id: true } }]]);
    expect(db.space.findMany).not.toHaveBeenCalled();
  });

  // Somebody else changed their password, or took them out, while bcrypt worked on the one they typed.
  it('lets nobody in whose sessions ended while the password was compared', async () => {
    const { db, jwt, controller } = setup();
    db.user.findUnique.mockResolvedValueOnce(users.ana).mockResolvedValueOnce({ ...users.ana, tokenVersion: 1 });

    await expect(controller.login({ username: 'ana', password: 'secreto1' }, IP)).rejects.toThrow(UnauthorizedException);

    expect(jwt.signAsync).not.toHaveBeenCalled();
  });

  // docs/multi-tenant.md 10.2: no script of the page can read the cookie, as long as no answer gives it what is in it.
  describe('the web, which says so in X-Soporte-Client', () => {
    const web = { headers: { 'x-soporte-client': 'web' }, secure: false } as unknown as Request;
    const COOKIE = sessionCookieName(process.env);
    const LIFETIME = 12 * 3600 * 1000;

    it('gets the session of a login in a cookie that lasts as long as it, and no token in the answer', async () => {
      const { routes } = setup();
      const res = fakeResponse();

      const answer = await inSpace(null, () => routes.login({ username: 'ana', password: 'secreto1' }, IP, web, res as unknown as Response));

      expect(res.cookie.mock.calls).toEqual([[COOKIE, 'token-firmado', { httpOnly: true, sameSite: 'strict', path: '/api', secure: false, maxAge: LIFETIME }]]);
      expect(Object.keys(answer)).toEqual(['user', 'space', 'multiSpace', 'defaultSpace']);
      expect(JSON.stringify(answer)).not.toContain('token-firmado');
    });

    it('gets the new session of a change of password in the cookie too', async () => {
      const { routes } = setup();
      const res = fakeResponse();

      const answer = await inSpace(1, () => routes.changePassword(ana, sessionOf(ana), { current: 'secreto1', next: 'secreto9' }, IP, web, res as unknown as Response));

      expect(answer).toEqual({});
      expect(res.cookie).toHaveBeenCalledWith(COOKIE, 'token-firmado', expect.objectContaining({ httpOnly: true, maxAge: LIFETIME }));
    });

    // What a browser kept from before this version: the same session, until when it was going to last.
    it('changes a token of its own for the cookie, for what is left of it', async () => {
      const { routes, jwt } = setup();
      const res = fakeResponse();
      const session = { sub: 5, ver: 0, iat: now / 1000 - 3600, exp: now / 1000 + 1800, token: 'token-de-antes' };

      const answer = await inSpace(1, () => routes.session(AGENT_USER, session, web, res as unknown as Response));

      expect(answer).toEqual({ user: AGENT_USER, space: AGENT_USER.space, multiSpace: false, defaultSpace: true });
      expect(res.cookie).toHaveBeenCalledWith(COOKIE, 'token-de-antes', expect.objectContaining({ maxAge: 1800 * 1000 }));
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    it('is alone in that: any other client gets the token in the answer, and no cookie', async () => {
      const { routes } = setup();
      const res = fakeResponse();
      const other = { headers: {} } as Request;
      const session = { sub: 5, ver: 0, token: 'token-de-antes' };

      const opened = await inSpace(1, () => routes.session(AGENT_USER, session, other, res as unknown as Response));
      const logged = await inSpace(null, () => routes.login({ username: 'ana', password: 'secreto1' }, IP, other, res as unknown as Response));

      expect([opened.token, logged.token]).toEqual(['token-de-antes', 'token-firmado']);
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('loses the cookie when it logs out, and no other site can make it lose it', () => {
      const { routes } = setup();
      const res = fakeResponse();

      expect(() => routes.logout({ headers: {} } as Request, res as unknown as Response)).toThrow(ForbiddenException);
      expect(res.clearCookie).not.toHaveBeenCalled();

      routes.logout(web, res as unknown as Response);
      expect(res.clearCookie.mock.calls).toEqual([[COOKIE, { httpOnly: true, sameSite: 'strict', path: '/api', secure: false }]]);
    });
  });

  describe('the space of a session', () => {
    const TWO = [storedSpace(1), storedSpace(2)];
    const DELETED = storedSpace(3, { deletedAt: new Date() });
    const summary = (id: number, role: string | null) => ({ ...spaceOf(id), status: 'ACTIVE', role, enter: true });
    const raiz = testUser({ id: 13, username: 'raiz', name: 'Raíz', superadmin: true, spaceRole: null, viaSuperadmin: true });

    it('is the only one of the user, though the installation has more', async () => {
      const { controller } = setup(...TWO);

      const answer = await controller.login({ username: 'ana', password: 'secreto1' }, IP);

      expect(answer).toMatchObject({ space: spaceOf(1), multiSpace: true });
      expect(answer).not.toHaveProperty('spaces');
    });

    it('is for the user to choose when they are in several: the answer has them, and no permission yet', async () => {
      const { controller } = setup(...TWO);

      expect(await controller.login({ username: 'varias', password: 'secreto1' }, IP)).toEqual({
        token: 'token-firmado',
        user: { id: 15, username: 'varias', name: 'Varias', superadmin: false, mustChangePassword: false, ...NO_SPACE },
        space: null,
        spaces: [summary(1, 'Administrador'), summary(2, 'Agente')],
        multiSpace: true,
        defaultSpace: false,
      });
    });

    // docs/multi-tenant.md, Q11: the MCP server gives the style guide of its team only there. The default one is whichever the console chose.
    it('says whether it is the default one of the installation', async () => {
      const { controller, db } = setup(...TWO);
      const isDefault = async (space: string) => (await controller.login({ username: 'varias', password: 'secreto1', space }, IP)).defaultSpace;

      expect([await isDefault('espacio-1'), await isDefault('espacio-2')]).toEqual([true, false]);
      db.instanceSetting.findUnique.mockResolvedValue({ key: DEFAULT_SPACE_SETTING, value: 2 });
      expect([await isDefault('espacio-1'), await isDefault('espacio-2')]).toEqual([false, true]);
    });

    // docs/multi-tenant.md, Q16: whoever may go in everywhere says where.
    it('is for a superadmin to choose among all of them, unless the one they are in is the only one', async () => {
      const one = setup();
      expect(await one.controller.login({ username: 'duena', password: 'secreto1' }, IP)).toMatchObject({ space: spaceOf(1), multiSpace: false });

      const { controller } = setup(...TWO, DELETED);
      const answer = await controller.login({ username: 'duena', password: 'secreto1' }, IP);
      expect(answer).toMatchObject({ space: null, spaces: [summary(1, 'Administrador'), summary(2, null)], user: { superadmin: true, permissions: [] } });
      expect((await controller.login({ username: 'raiz', password: 'secreto1' }, IP)).spaces).toEqual([summary(1, null), summary(2, null)]);
    });

    it('is the one the login names, for who cannot choose one later', async () => {
      const { controller, audit } = setup(...TWO);

      const answer = await controller.login({ username: 'varias', password: 'secreto1', space: 'espacio-2' }, IP);

      expect(answer).toMatchObject({ space: spaceOf(2), user: { role: 'AGENT', viaSuperadmin: false } });
      expect(answer).not.toHaveProperty('spaces');
      expect(audit.events.map(({ action, spaceId }) => [action, spaceId])).toEqual([
        ['auth.login_succeeded', null],
        ['auth.space_entered', 2],
      ]);
    });

    it.each([
      ['does not exist', 'varias', 'otro'],
      ['was deleted', 'varias', 'espacio-3'],
      ['is of others', 'ana', 'espacio-2'],
    ])('is a 404 when the one the login names %s, with no session and counted for no limit', async (_case, username, space) => {
      const { controller, jwt, audit } = setup(...TWO, DELETED);

      for (let i = 0; i < ADDRESS_LIMIT + 5; i++) {
        const refused = await refusal(controller.login({ username, password: 'secreto1', space }, IP));
        expect(refused).toBeInstanceOf(SpaceNotFoundException);
        expect(refused.getResponse()).toMatchObject({ statusCode: 404, code: SPACE_NOT_FOUND, message: SPACE_NOT_FOUND_MESSAGE });
      }

      expect(jwt.signAsync).not.toHaveBeenCalled();
      expect(audit.events[0]).toMatchObject({ action: 'auth.login_failed', details: { username, reason: 'no_space' } });
      expect((await controller.login({ username, password: 'secreto1', space: 'espacio-1' }, IP)).space).toEqual(spaceOf(1));
    });

    // Or whoever does not know the password would learn which spaces a user is in.
    it('is never spoken of to who does not know the password', async () => {
      const { controller } = setup(...TWO);

      const right = await refusal(controller.login({ username: 'ana', password: 'mal', space: 'espacio-1' }, IP));
      const wrong = await refusal(controller.login({ username: 'ana', password: 'mal', space: 'otro' }, IP));

      expect(right).toBeInstanceOf(UnauthorizedException);
      expect(wrong.getResponse()).toEqual(right.getResponse());
    });

    it('is told by /auth/me, with whether there are others, and /auth/spaces has the ones to choose from', async () => {
      const one = setup();
      await expect(inSpace(1, () => one.routes.me(ADMIN_USER))).resolves.toEqual({ ...ADMIN_USER, multiSpace: false });

      const { routes } = setup(...TWO);
      await expect(inSpace(1, () => routes.me(ADMIN_USER))).resolves.toEqual({ ...ADMIN_USER, multiSpace: true });
      await expect(inSpace(null, () => routes.spaces(testUser({ id: 15, ...NO_SPACE })))).resolves.toEqual([summary(1, 'Administrador'), summary(2, 'Agente')]);
      await expect(inSpace(null, () => routes.spaces(raiz))).resolves.toEqual([summary(1, null), summary(2, null)]);
    });

    it('changes with /auth/space, which leaves a row in the one they go in to, and the session is the same', async () => {
      const { routes, audit, jwt } = setup(...TWO);
      const session = { sub: 15, ver: 0, iat: 1000, exp: 9000, token: 'token' };

      await expect(inSpace(1, () => routes.enter(session, { slug: 'espacio-2' }))).resolves.toEqual({
        ...AGENT_USER,
        id: 15,
        username: 'varias',
        name: 'Varias',
        space: spaceOf(2),
        multiSpace: true,
      });
      expect(audit.events).toEqual([{ action: 'auth.space_entered', details: { viaSuperadmin: false }, spaceId: 2, detached: true }]);
      expect(jwt.signAsync).not.toHaveBeenCalled();

      await expect(inSpace(1, () => routes.enter(session, { slug: 'otro' }))).rejects.toThrow(SpaceNotFoundException);
      expect(audit.events).toHaveLength(1);
    });

    // The row of a superadmin is one for each session and space, whoever writes it first: this or `JwtGuard`.
    it('says in its row that a superadmin went in to the one of others, once for the session', async () => {
      const { routes, audit } = setup(...TWO);

      await expect(inSpace(null, () => routes.enter({ sub: 13, ver: 0, iat: 1000, token: 'token' }, { slug: 'espacio-2' }))).resolves.toEqual({
        ...raiz,
        space: spaceOf(2),
        multiSpace: true,
      });

      expect(audit.events).toEqual([{ action: 'auth.space_entered', details: { viaSuperadmin: true }, dedupeKey: '13:2:1000', spaceId: 2, detached: true }]);
    });

    it('is not gone in to with a session that ended meanwhile', async () => {
      const { routes, audit } = setup(...TWO);

      await expect(inSpace(1, () => routes.enter({ sub: 15, ver: 7, token: 'token' }, { slug: 'espacio-2' }))).rejects.toThrow(UnauthorizedException);

      expect(audit.events).toEqual([]);
    });
  });

  // docs/multi-tenant.md 10.4: the cost went from 10 to 12, and a password can only be hashed again by who types it.
  describe('a password stored with a lower cost', () => {
    const OLD_HASH = hashSync('secreto1', 4);
    beforeAll(() => (users.vieja = storedUser({ id: 16, username: 'vieja', passwordHash: OLD_HASH, memberships: agent })));
    afterAll(() => delete users.vieja);

    it('is stored again with the one of now when its user logs in, and their sessions go on', async () => {
      const { db, contexts, controller } = setup();

      await controller.login({ username: 'vieja', password: 'secreto1' }, IP);

      expect(hashMock.mock.calls).toEqual([['secreto1', PASSWORD_COST]]);
      const [[{ where, data }]] = db.user.updateMany.mock.calls as unknown as [[{ where: unknown; data: { passwordHash: string } }]];
      // Only over the one that was compared, and not over one that somebody stored meanwhile.
      expect(where).toEqual({ id: 16, passwordHash: OLD_HASH });
      expect(Object.keys(data)).toEqual(['passwordHash']);
      expect(compareSync('secreto1', data.passwordHash)).toBe(true);
      // As that user: the database lets nobody else of no space write that row.
      expect(contexts.at(-1)).toMatchObject({ userId: 16, allSpaces: false });
    });

    it('is left as it is when the password is wrong, and one of the cost of now always', async () => {
      const { db, controller } = setup();

      await refusal(controller.login({ username: 'vieja', password: 'mal' }, IP));
      await controller.login({ username: 'ana', password: 'secreto1' }, IP);

      expect(db.user.updateMany).not.toHaveBeenCalled();
      expect(hashMock).not.toHaveBeenCalled();
    });

    it('goes on working when the new one cannot be stored', async () => {
      const { db, controller } = setup();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      db.user.updateMany.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.5'));

      expect((await controller.login({ username: 'vieja', password: 'secreto1' }, IP)).user.id).toBe(16);

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('la contraseña del usuario 16, que sigue sirviendo: Error.'));
    });

    // Without it, who has not logged in since would be refused four times sooner than a name that nobody has.
    it('is refused after as much work as any other', async () => {
      const { controller } = setup();

      await refusal(controller.login({ username: 'vieja', password: 'mal' }, IP));

      const costs = compareMock.mock.calls.map(([, stored]) => getRounds(stored));
      expect(costs).toEqual([4, 4, 5, 6, 7, 8, 9, 10, 11]);
      // Each cost is twice the work of the one before: together, one of the cost of now.
      expect(costs.reduce((work, cost) => work + 2 ** cost, 0)).toBe(2 ** PASSWORD_COST);
      // A real hash, which bcrypt works through: a malformed one would answer at once.
      expect(dummyHash(4)).toMatch(/^\$2b\$04\$.{53}$/);
      await expect(jest.requireActual<typeof import('bcryptjs')>('bcryptjs').compare('secreto1', dummyHash(4))).resolves.toBe(false);
    });

    // Their password is right and they have nowhere to work: the rest of the work comes after looking for it.
    it('answers the same 401 to who may enter no space, with no place left to do the rest of the work too', async () => {
      const { db, controller } = setup();
      users.vieja = { ...users.vieja, memberships: [] };
      const findUnique = db.user.findUnique.getMockImplementation()!;
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const places: Promise<void>[] = [];
      db.user.findUnique.mockImplementation((query) => {
        // The second read: between the two turns.
        if (query.where.id !== undefined) places.push(...Array.from({ length: 50 }, () => passwordWork(IP, () => gate)));
        return findUnique(query);
      });

      const refused = await refusal(controller.login({ username: 'vieja', password: 'secreto1' }, IP));

      expect(refused.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
      expect(places).toHaveLength(50);
      open();
      await Promise.all(places);
      users.vieja = { ...users.vieja, memberships: agent };
    });

    it('does all of that work in one turn: in two, it would wait behind the other logins twice', async () => {
      const { controller } = setup();

      const wrong = refusal(controller.login({ username: 'vieja', password: 'mal' }, IP));
      while (!compareMock.mock.calls.length) await new Promise((resolve) => setImmediate(resolve));
      const before = await passwordWork('10.0.0.2', () => Promise.resolve(compareMock.mock.calls.length));

      expect(before).toBe(9);
      await wrong;
    });
  });

  describe('takes the same work for every username', () => {
    /** Each kind of user, with the hash the password is compared with. */
    const kinds: [string, string, string][] = [
      ['does not exist', 'nadie', DUMMY_HASH],
      ['is inactive', 'inactiva', DUMMY_HASH],
      ['has no password yet', 'nueva', DUMMY_HASH],
      ['was deactivated in their space', 'sin-acceso', ANA_HASH],
      ['was taken out of their space', 'quitada', ANA_HASH],
      ['belongs to a suspended space', 'suspendida', ANA_HASH],
      ['belongs to no space', 'suelta', ANA_HASH],
    ];

    // The memberships take Prisma more SELECTs for who has some: read here, they would tell who exists.
    it.each([['can log in', 'ana', ANA_HASH], ['is a superadmin without a membership', 'raiz', ANA_HASH], ...kinds])(
      'reads only the account, and compares once, for a wrong password when the username %s',
      async (_case, username, hash) => {
        const { controller, db } = setup();

        const error = await refusal(controller.login({ username, password: 'otra' }, IP));

        expect(error).toBeInstanceOf(UnauthorizedException);
        expect(db.user.findUnique.mock.calls).toEqual([[{ where: { username }, select: { id: true, active: true, passwordHash: true, tokenVersion: true } }]]);
        expect(db.space.findFirst).not.toHaveBeenCalled();
        expect(compareMock.mock.calls).toEqual([['otra', hash]]);
      },
    );

    it.each(kinds)('answers the 401 of a wrong password to the right one when the username %s', async (_case, username, hash) => {
      const { controller, db, jwt } = setup();
      const wrongPassword = await refusal(controller.login({ username: 'ana', password: 'otra' }, IP));
      compareMock.mockClear();

      const error = await refusal(controller.login({ username, password: 'secreto1' }, IP));

      expect(compareMock.mock.calls).toEqual([['secreto1', hash]]);
      expect(error).toBeInstanceOf(UnauthorizedException);
      expect(error.message).toBe('Usuario o contraseña incorrectos');
      // Nothing in the answer tells it from a wrong password.
      expect(error.getResponse()).toEqual(wrongPassword.getResponse());
      expect(db.space.findFirst).not.toHaveBeenCalled();
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    it('never lets the dummy hash in, whatever it is compared with', async () => {
      const { controller } = setup();
      compareMock.mockResolvedValueOnce(true);

      await expect(controller.login({ username: 'nadie', password: 'lo-que-sea' }, IP)).rejects.toThrow(UnauthorizedException);
    });

    // A cheaper dummy would answer an unknown username sooner than a real one.
    it('has a dummy hash as costly as the hash of every password the API stores', async () => {
      const { db, controller } = setup();
      await controller.changePassword(ana, { current: 'secreto1', next: 'secreto3' });
      expect(db.user.update).toHaveBeenCalledTimes(1);
      await hashPassword('secreto2', 'prueba');

      // The change of the own password, and what the users of Configuración and the seed store with.
      expect(hashMock.mock.calls).toEqual([
        ['secreto3', getRounds(DUMMY_HASH)],
        ['secreto2', getRounds(DUMMY_HASH)],
      ]);
      expect(getRounds(DUMMY_HASH)).toBe(12);
      // A real bcrypt hash, which compare works through: a malformed one would answer at once.
      await expect(jest.requireActual<typeof import('bcryptjs')>('bcryptjs').compare('secreto1', DUMMY_HASH)).resolves.toBe(false);
    });
  });

  // Whoever knew the old password, or kept a token signed with it, is out; this session goes on.
  describe('change of the own password', () => {
    const passwordSetup = () => {
      const db = fakeTenantPrisma({
        user: {
          findUniqueOrThrow: jest.fn().mockResolvedValue(users.ana),
          // Read again in the transaction that stores the new one.
          findUnique: jest.fn<Promise<Row | null>, [object]>().mockResolvedValue(users.ana),
          update: jest.fn(({ data }: { data: { passwordHash: string } }) => Promise.resolve({ ...users.ana, passwordHash: data.passwordHash, tokenVersion: 1 })),
        },
      });
      const jwt = { signAsync: jest.fn().mockResolvedValue('token-nuevo') };
      const events = new EventsService();
      const ended: number[] = [];
      events.sessionsEnded$.subscribe((userId) => ended.push(userId));
      const audit = fakeAudit();
      const controller = client(new AuthController(new AuthService(db.client, jwt as unknown as JwtService, events, audit.service)));
      return { db, jwt, events, ended, audit, controller };
    };

    it('stores the new password and ends every session the user had, this one too', async () => {
      const { db, controller } = passwordSetup();

      await controller.changePassword(ana, { current: 'secreto1', next: 'secreto9' });

      expect(db.user.update).toHaveBeenCalledTimes(1);
      const [{ where, data }] = db.user.update.mock.calls[0] as [{ where: unknown; data: { passwordHash: string; tokenVersion: unknown } }];
      expect(where).toEqual({ id: 5 });
      expect(data).toEqual({ passwordHash: expect.any(String) as string, mustChangePassword: false, tokenVersion: { increment: 1 } });
      expect(compareSync('secreto9', data.passwordHash)).toBe(true);
    });

    // Otherwise whoever gave it to them would go on knowing it.
    it('wants another password than the one the console gave, once the current one is right', async () => {
      const { db, ended, controller } = passwordSetup();
      const same = { current: 'secreto1', next: 'secreto1' };
      db.user.findUniqueOrThrow.mockResolvedValue({ ...users.ana, mustChangePassword: true });

      const refused = await refusal(controller.changePassword(ana, same));
      expect([refused.getStatus(), refused.message]).toEqual([400, 'La contraseña nueva debe ser distinta de la que te dieron.']);
      expect(db.user.update).not.toHaveBeenCalled();
      expect(ended).toEqual([]);

      await expect(controller.changePassword(ana, { ...same, next: 'secreto9' })).resolves.toEqual({ token: 'token-nuevo' });
      // As v1 did, of any other password.
      db.user.findUniqueOrThrow.mockResolvedValue(users.ana);
      await expect(controller.changePassword(ana, same)).resolves.toEqual({ token: 'token-nuevo' });
    });

    // An open stream is not asked again for its token: it has to hear that the session is over.
    it('ends the open streams of events of the user once the new password is stored, not before', async () => {
      const { db, events, ended, controller } = passwordSetup();
      let stored = false;
      let storedWhenAnnounced: boolean | undefined;
      db.user.update.mockImplementationOnce(
        ({ data }) =>
          new Promise((done) =>
            setImmediate(() => {
              stored = true;
              done({ ...users.ana, passwordHash: data.passwordHash, tokenVersion: 1 });
            }),
          ),
      );
      events.sessionsEnded$.subscribe(() => (storedWhenAnnounced = stored));

      await controller.changePassword(ana, { current: 'secreto1', next: 'secreto9' });

      expect(ended).toEqual([5]);
      expect(storedWhenAnnounced).toBe(true);
    });

    it('ends no stream when nothing was stored', async () => {
      const { db, ended, audit, controller } = passwordSetup();
      db.user.update.mockRejectedValueOnce(new Error('la base de datos no responde'));

      await refusal(controller.changePassword(ana, { current: 'otra', next: 'secreto9' }));
      await expect(controller.changePassword(ana, { current: 'secreto1', next: 'secreto9' })).rejects.toThrow('la base de datos no responde');

      expect(ended).toEqual([]);
      // The audit says only what happened: the wrong one.
      expect(audit.events.map(({ action }) => action)).toEqual(['auth.password_change_failed']);
    });

    // Both are there or neither is: whoever took the session of somebody cannot change the password without a trace.
    it('leaves its row in the transaction that stores the password, and stores nothing when the row fails', async () => {
      const { db, ended, jwt, audit, controller } = passwordSetup();

      await controller.changePassword(ana, { current: 'secreto1', next: 'secreto9' });

      expect(audit.events).toEqual([{ action: 'auth.password_changed', spaceId: null }]);
      expect(audit.record.mock.calls[0][0]).toBe(db.tx);

      jwt.signAsync.mockClear();
      audit.record.mockRejectedValueOnce(new Error('la auditoría no responde'));
      await expect(controller.changePassword(ana, { current: 'secreto1', next: 'secreto9' })).rejects.toThrow('la auditoría no responde');
      expect(ended).toEqual([5]);
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    // A superadmin resets it because somebody else knows it: that somebody must not put it back from a session of before.
    it.each([
      ['another password was given to them', { tokenVersion: 1, mustChangePassword: true }],
      ['they were deactivated', { active: false }],
    ])('changes nothing when %s while the current one was compared, and says that the session is over', async (_case, changed) => {
      const { db, jwt, ended, audit, controller } = passwordSetup();
      db.user.findUnique.mockResolvedValue({ ...users.ana, ...changed });

      const refused = await refusal(controller.changePassword(ana, { current: 'secreto1', next: 'secreto9' }));

      expect([refused.getStatus(), refused.message]).toEqual([401, sessionOver().message]);
      expect([db.user.update.mock.calls, jwt.signAsync.mock.calls, ended, audit.events]).toEqual([[], [], [], []]);
      // They knew the current password: it counts for no lock.
      db.user.findUnique.mockResolvedValue(users.ana);
      for (let i = 0; i < MAX_FAILURES - 1; i++) await refusal(controller.changePassword(ana, { current: 'mal', next: 'secreto9' }));
      await expect(controller.changePassword(ana, { current: 'secreto1', next: 'secreto9' })).resolves.toEqual({ token: 'token-nuevo' });
    });

    // The web keeps it in place of the one it sent, which is refused from now on.
    it('answers a token for this session, signed with the version the user has now', async () => {
      const { jwt, controller } = passwordSetup();

      expect(await controller.changePassword(ana, { current: 'secreto1', next: 'secreto9' })).toEqual({ token: 'token-nuevo' });
      expect(jwt.signAsync.mock.calls).toEqual([[{ sub: 5, ver: 1, iat: now / 1000 }, { expiresIn: 12 * 3600 }]]);
    });

    it.each([
      ['one of the most used', 'Password123', COMMON_PASSWORD_MESSAGE],
      ['the username', ' ANA ', USERNAME_PASSWORD_MESSAGE],
    ])('refuses a new password that is %s, before the current one is looked at', async (_case, next, message) => {
      const { db, controller } = passwordSetup();

      const refused = await refusal(controller.changePassword(ana, { current: 'secreto1', next }));

      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused.message).toBe(message);
      expect(db.user.findUniqueOrThrow).not.toHaveBeenCalled();
      expect(db.user.update).not.toHaveBeenCalled();
    });

    // With 204 the body, and the new token in it, would never reach the browser.
    it('answers 200, with the token in the body', () => {
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, (AuthController.prototype as Record<'changePassword', object>).changePassword)).toBe(HttpStatus.OK);
    });

    it('changes nothing and ends no session when the current password is wrong', async () => {
      const { db, jwt, controller } = passwordSetup();

      const refused = await refusal(controller.changePassword(ana, { current: 'otra', next: 'secreto9' }));

      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused.message).toBe('La contraseña actual no es correcta');
      expect(db.user.update).not.toHaveBeenCalled();
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    // A user an administrator created without a password: there is no current one to compare.
    it('changes nothing for a user without a password yet', async () => {
      const { db, jwt, controller } = passwordSetup();
      db.user.findUniqueOrThrow.mockResolvedValue(users.nueva);

      const refused = await refusal(controller.changePassword({ ...AGENT_USER, id: 7, username: 'nueva' }, { current: '', next: 'secreto9' }));

      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused.message).toBe('La contraseña actual no es correcta');
      expect(db.user.update).not.toHaveBeenCalled();
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });
  });

  // What each login leaves in the audit (`login-audit.spec.ts` has the limits of a minute). It is told once
  // the answer is known, and nothing of it is waited for: `takes the same work for every username`.
  describe('what the audit keeps of a login', () => {
    const wrong = (controller: Client, username: string, password = 'mal') => refusal(controller.login({ username, password }, IP));

    it('is who logged in, with their own name, and as what', async () => {
      const { audit, controller } = setup();
      await controller.login({ username: ' ANA ', password: 'secreto1' }, IP);
      await controller.login({ username: 'raiz', password: 'secreto1' }, IP);
      await controller.login({ username: 'raiz', password: 'secreto1', space: 'espacio-1' }, IP);

      expect(audit.events).toEqual([
        { action: 'auth.login_succeeded', actor: { id: 5, username: 'ana', asSuperadmin: false }, spaceId: null, detached: true },
        { action: 'auth.space_entered', details: { viaSuperadmin: false }, spaceId: 1, detached: true },
        // In no space yet: that they are there as a superadmin is in the row of each one they go in to.
        { action: 'auth.login_succeeded', actor: { id: 13, username: 'raiz', asSuperadmin: false }, spaceId: null, detached: true },
        { action: 'auth.login_succeeded', actor: { id: 13, username: 'raiz', asSuperadmin: true }, spaceId: null, detached: true },
        { action: 'auth.space_entered', details: { viaSuperadmin: true }, dedupeKey: `13:1:${now / 1000}`, spaceId: 1, detached: true },
      ]);
    });

    it.each([
      ['ana', 'mal', 5, 'wrong_password'],
      ['inactiva', 'secreto1', 6, 'inactive'],
      ['nueva', 'secreto1', 7, 'no_password'],
      ['sin-acceso', 'secreto1', 9, 'no_space'],
      ['suelta', 'secreto1', 12, 'no_space'],
      ['suelta', 'mal', 12, 'wrong_password'],
    ])('is why a login of %s with the password %s failed, though its answer never says it', async (username, password, id, reason) => {
      const { audit, controller } = setup();

      await wrong(controller, username, password);

      expect(audit.events).toEqual([
        {
          action: 'auth.login_failed',
          // Whoever it was, it is not known to be that user.
          actor: { id: null, username: 'anonymous' },
          target: { type: 'user', id },
          details: { username, reason },
          spaceId: null,
          detached: true,
        },
      ]);
    });

    it('is never the text of a name nobody has, which may be a password typed in the wrong box', async () => {
      const { audit, controller } = setup();

      await wrong(controller, 'Mi-Clave-Secreta');

      expect(audit.events).toEqual([
        {
          action: 'auth.login_failed',
          actor: { id: null, username: 'anonymous' },
          details: { usernameHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string, usernameLength: 16, reason: 'unknown_user' },
          spaceId: null,
          detached: true,
        },
      ]);
      expect(JSON.stringify(audit.events)).not.toMatch(/clave/i);
    });

    // docs/multi-tenant.md, Q4. Read after the answer: `AuditService` calls it, the login does not.
    it('goes to each space the user is in too, which are read apart from the login', async () => {
      const { db, audit, contexts, controller } = setup();
      await wrong(controller, 'ana');
      await wrong(controller, 'nadie');
      expect(db.membership.findMany).not.toHaveBeenCalled();
      const [known, unknown] = audit.recordDetached.mock.calls.map(([, copies]) => copies);

      expect(unknown).toBeUndefined();
      contexts.length = 0;
      await expect(known!()).resolves.toEqual([1, 4]);
      expect(db.membership.findMany.mock.calls).toEqual([[{ where: { removedAt: null }, select: { spaceId: true } }]]);
      expect(contexts).toEqual([expect.objectContaining({ ownUser: true, userId: 5, spaceId: null })]);
    });

    it('says once that a username was locked, the login and the change of the own password counted together', async () => {
      const { audit, controller } = setup();
      for (let i = 0; i < MAX_FAILURES - 1; i++) await wrong(controller, 'ana');
      await refusal(controller.changePassword(ana, { current: 'mal', next: 'secreto9' }));
      // Refused before any password is compared: no row of its own.
      await wrong(controller, 'ana');
      await refusal(controller.changePassword(ana, { current: 'secreto1', next: 'secreto9' }));
      for (let i = 0; i < MAX_FAILURES + 1; i++) await wrong(controller, 'nadie');

      expect(audit.events.map(({ action }) => action)).toEqual([
        ...Array<string>(MAX_FAILURES - 1).fill('auth.login_failed'),
        'auth.password_change_failed',
        'auth.username_locked',
        ...Array<string>(MAX_FAILURES).fill('auth.login_failed'),
        'auth.username_locked',
      ]);
      expect(audit.events[MAX_FAILURES]).toMatchObject({ target: { type: 'user', id: 5 }, details: { username: 'ana', failures: 5 } });
      expect(audit.events.at(-1)).toMatchObject({ details: { usernameLength: 5, failures: 5 } });
    });

    // Counted as the fifth failure before it is compared, like every one: a right password is not one.
    it('says nothing of a lock that a right password opened at once', async () => {
      const { audit, controller } = setup();
      for (let i = 0; i < MAX_FAILURES - 1; i++) await wrong(controller, 'ana');
      await controller.login({ username: 'ana', password: 'secreto1' }, IP);

      expect(audit.events.map(({ action }) => action)).not.toContain('auth.username_locked');
    });

    it('says once a minute that an address was blocked', async () => {
      const { audit, controller } = setup();
      for (let i = 0; i < ADDRESS_LIMIT + 3; i++) await wrong(controller, `nadie-${i}`);

      expect(audit.events.filter(({ action }) => action !== 'auth.login_failed')).toEqual([
        { action: 'auth.address_blocked', actor: { id: null, username: 'anonymous' }, details: { failures: ADDRESS_LIMIT }, spaceId: null, detached: true },
      ]);
      now += 60_000;
    });

    // Counted as failed before the database is asked, as any other: the limits hold, and the audit says so.
    it('says that a limit was reached also when the login that reached it ended in an error', async () => {
      const { db, audit, controller } = setup();
      const broken = new Error('la base de datos no responde');
      const fails = async (username: string) => {
        db.user.findUnique.mockRejectedValueOnce(broken);
        await expect(controller.login({ username, password: 'secreto1' }, IP)).rejects.toBe(broken);
      };

      for (let i = 0; i < MAX_FAILURES; i++) await fails('ana');
      // Whose the name is, nobody knows: its text is in no row.
      const locked = { usernameHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string, usernameLength: 3, failures: MAX_FAILURES };
      const anonymous = { actor: { id: null, username: 'anonymous' }, spaceId: null, detached: true };
      expect(audit.events).toEqual([{ action: 'auth.username_locked', details: locked, ...anonymous }]);

      for (let i = MAX_FAILURES; i < ADDRESS_LIMIT; i++) await fails(`otra-${i}`);
      expect(audit.events.slice(1)).toEqual([{ action: 'auth.address_blocked', details: { failures: ADDRESS_LIMIT }, ...anonymous }]);
      expect((await refusal(controller.login({ username: 'jefa', password: 'secreto1' }, IP))).message).toBe(ADDRESS_LIMIT_MESSAGE);
      now += 60_000;
    });
  });

  // The passwords are compared one at a time (users/credentials.ts), and each address has a number of places.
  describe('too many logins at once', () => {
    it('compares none of the ones that find no place: 429, with nothing counted as a failure', async () => {
      const { audit, controller } = setup();
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const places = [IP, ana.id].flatMap((owner) => Array.from({ length: 50 }, () => passwordWork(owner, () => gate)));

      for (let i = 0; i < ADDRESS_LIMIT; i++) {
        const refused = await refusal(controller.login({ username: 'ana', password: i % 2 ? 'secreto1' : 'mal' }, IP));
        expect(refused).toMatchObject({ message: BUSY_MESSAGE, retryAfter: 5 });
        expect(await refusal(controller.changePassword(ana, { current: 'mal', next: 'secreto9-largo' }))).toMatchObject({ message: BUSY_MESSAGE });
      }
      expect(compareMock).not.toHaveBeenCalled();
      open();
      await Promise.all(places);

      // Neither the username nor the address is locked.
      expect((await controller.login({ username: 'ana', password: 'secreto1' }, IP)).user.id).toBe(5);
      expect(audit.events.map(({ action }) => action)).not.toContain('auth.login_failed');
      expect(audit.events.map(({ action }) => action)).not.toContain('auth.username_locked');
    });
  });

  describe('lock of a username', () => {
    const wrong = (controller: Client, username = 'ana', ip = IP) => controller.login({ username, password: 'mal' }, ip).catch((error: unknown) => error);
    /** An address of its own for the i-th of many logins. */
    const addressNumber = (i: number): string => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;

    it('answers 429 from the fifth failure in a row of an address, even with the right password, for a minute', async () => {
      const { controller } = setup();
      for (let i = 0; i < MAX_FAILURES; i++) expect(await wrong(controller)).toBeInstanceOf(UnauthorizedException);

      const locked = await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP));
      expect(locked.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(locked.message).toBe('Demasiados intentos fallidos con este usuario. Espera un minuto y vuelve a intentarlo.');
      // Not from another computer: whoever fails with the name of somebody else on purpose does not leave them out.
      expect((await controller.login({ username: 'ana', password: 'secreto1' }, '10.0.0.9')).user.id).toBe(5);
      // While locked, the password is not even compared.
      compareMock.mockClear();
      await refusal(controller.login({ username: 'ANA', password: 'secreto1' }, IP));
      expect(compareMock).not.toHaveBeenCalled();

      now += LOCK_MS;
      expect((await controller.login({ username: 'ana', password: 'secreto1' }, IP)).user.id).toBe(5);
    });

    it('starts the count again after a login that works', async () => {
      const { controller } = setup();
      for (let i = 0; i < MAX_FAILURES - 1; i++) await wrong(controller);
      await controller.login({ username: 'ana', password: 'secreto1' }, IP);

      for (let i = 0; i < MAX_FAILURES - 1; i++) await wrong(controller);

      expect((await controller.login({ username: 'ana', password: 'secreto1' }, IP)).user.id).toBe(5);
    });

    // Or failing five times with someone else's username would lock everybody out.
    it('locks that username alone: the others log in as before', async () => {
      const { controller } = setup();
      for (let i = 0; i < MAX_FAILURES; i++) await wrong(controller);

      expect((await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP))).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect((await controller.login({ username: 'jefa', password: 'secreto1' }, IP)).user.id).toBe(8);
      expect(await wrong(controller, 'jefa')).toBeInstanceOf(UnauthorizedException);
    });

    // Each login counts from when it starts: sent all at once, they cannot all pass the check before the
    // first of them has failed. From as many addresses as logins, the limit is the one of all of them.
    it.each([
      ['one address', MAX_FAILURES, () => IP],
      ['as many addresses', MAX_FAILURES_EVERYWHERE, addressNumber],
    ])('compares no more passwords of a username than the lock allows when the logins arrive all at once from %s', async (_case, limit, address) => {
      const { controller } = setup();
      compareMock.mockImplementation(() => new Promise((done) => setTimeout(() => done(false), 5)));

      const answers = await Promise.all(Array.from({ length: limit + 25 }, (_, i) => wrong(controller, 'ana', address(i))));

      compareMock.mockImplementation(mockCompare);
      expect(compareMock).toHaveBeenCalledTimes(limit);
      expect(answers.filter((answer) => answer instanceof UnauthorizedException)).toHaveLength(limit);
      expect(answers.filter((answer) => answer instanceof TooManyAttemptsException)).toHaveLength(25);
    });

    it('is for everybody once the failures from every address are many, and the audit says how many', async () => {
      const { controller, audit } = setup();
      for (let i = 0; i < MAX_FAILURES_EVERYWHERE; i++) await wrong(controller, 'ana', addressNumber(i));

      expect((await refusal(controller.login({ username: 'ana', password: 'secreto1' }, '10.9.9.9'))).message).toBe(LOCKED_MESSAGE);
      expect(audit.events.filter(({ action }) => action === 'auth.username_locked')).toEqual([
        expect.objectContaining({ details: { username: 'ana', failures: MAX_FAILURES_EVERYWHERE } }),
      ]);
      now += LOCK_MS;
    });

    // A home line or a rented server has hundreds of IPv6 networks, and each one is an address here: from
    // one of them, with no password at all, the superadmin was locked out for everybody.
    it('does not leave a user out of where they log in from, however many networks fail with their name', async () => {
      const { controller } = setup();
      const office = '192.0.2.200';
      const right = (ip: string) => controller.login({ username: 'ana', password: 'secreto1' }, ip);
      await right(office);

      for (let i = 0; i < MAX_FAILURES_EVERYWHERE; i++) await wrong(controller, 'ana', `2001:db8:77:${i.toString(16)}::1`);

      expect((await refusal(right('203.0.113.7'))).message).toBe(LOCKED_MESSAGE);
      expect((await right(office)).user.id).toBe(5);
      // Guessing from there is as slow as ever.
      for (let i = 0; i < MAX_FAILURES; i++) expect(await wrong(controller, 'ana', office)).toBeInstanceOf(UnauthorizedException);
      expect((await refusal(right(office))).message).toBe(LOCKED_MESSAGE);
      now += LOCK_MS;
    });

    it('locks a username that does not exist as it locks a real one', async () => {
      const { controller } = setup();
      for (let i = 0; i < MAX_FAILURES; i++) await wrong(controller, 'nadie');

      expect((await refusal(controller.login({ username: 'nadie', password: 'x' }, IP))).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    });

    // Before, the whole map of failures was emptied past 5000 usernames: failures with made-up
    // ones unlocked a real user, and the guessing went on. Each from an address of its own, under
    // the limit of failed logins of each address.
    it('stays through more failed logins with made-up usernames than the map holds', async () => {
      const { controller } = setup();
      for (let i = 0; i < MAX_FAILURES; i++) await wrong(controller);
      // The comparison of so many logins, at once: what is tested here is the map.
      compareMock.mockResolvedValue(false);

      for (let i = 0; i <= MAX_TRACKED; i++) await wrong(controller, `inventado-${i}`, addressNumber(i));

      compareMock.mockImplementation(mockCompare);
      const locked = await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP));
      expect(locked.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(locked.message).toBe(LOCKED_MESSAGE);
      // The addresses were bounded too.
      expect(MAX_TRACKED + 1).toBeGreaterThan(MAX_ADDRESSES);
    });
  });

  describe('failed logins of an address', () => {
    let attempt = 0;
    /** A failed login from `ip`, each with a username of its own: the lock of a username is not what is tested here. */
    const failFrom = (controller: Client, ip = IP) => controller.login({ username: `nadie-${++attempt}`, password: 'mal' }, ip).catch((error: unknown) => error);

    it('refuses every login from the address past LOGIN_RATE_LIMIT failed ones, the right password too, before the database or bcrypt', async () => {
      const { controller, db } = setup();
      for (let i = 0; i < ADDRESS_LIMIT; i++) expect(await failFrom(controller)).toBeInstanceOf(UnauthorizedException);
      compareMock.mockClear();
      db.user.findUnique.mockClear();

      const refused = await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP));

      expect(ADDRESS_LIMIT).toBe(20);
      expect(refused).toBeInstanceOf(TooManyAttemptsException);
      expect(refused.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(refused.message).toBe(ADDRESS_LIMIT_MESSAGE);
      expect(ADDRESS_LIMIT_MESSAGE).toBe('Demasiados intentos de ingreso desde este equipo. Espera un minuto y vuelve a intentarlo.');
      expect(compareMock).not.toHaveBeenCalled();
      expect(db.user.findUnique).not.toHaveBeenCalled();
    });

    it('lets the address in again once the minute of its first failure is over', async () => {
      const { controller } = setup();
      const start = now;
      for (let i = 0; i < ADDRESS_LIMIT; i++) await failFrom(controller);

      now = start + 59_999;
      expect((await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP))).message).toBe(ADDRESS_LIMIT_MESSAGE);
      now = start + 60_000;
      expect((await controller.login({ username: 'ana', password: 'secreto1' }, IP)).user.id).toBe(5);
    });

    it('counts each address apart: another computer still logs in', async () => {
      const { controller } = setup();
      for (let i = 0; i < ADDRESS_LIMIT; i++) await failFrom(controller);

      expect((await controller.login({ username: 'ana', password: 'secreto1' }, '10.0.0.2')).user.id).toBe(5);
      expect(await failFrom(controller, '10.0.0.2')).toBeInstanceOf(UnauthorizedException);
    });

    // Behind Docker Desktop every client reaches the API from one address: the whole team logs in from it.
    it('does not count the logins that work: a team behind one address logs in as often as it wants', async () => {
      const { controller } = setup();
      for (let i = 0; i < ADDRESS_LIMIT - 1; i++) await failFrom(controller);

      for (let i = 0; i < ADDRESS_LIMIT * 5; i++) {
        expect((await controller.login({ username: i % 2 ? 'ana' : 'jefa', password: 'secreto1' }, IP)).token).toBe('token-firmado');
      }

      expect(await failFrom(controller)).toBeInstanceOf(UnauthorizedException);
      expect((await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP))).message).toBe(ADDRESS_LIMIT_MESSAGE);
    });

    // Each login counts from when it starts: sent all at once, they cannot all pass the check
    // before the first of them has failed.
    it('compares no more passwords than the limit when the logins arrive all at once', async () => {
      const { controller } = setup();
      compareMock.mockImplementation(() => new Promise((done) => setTimeout(() => done(false), 5)));

      const answers = await Promise.all(Array.from({ length: ADDRESS_LIMIT + 10 }, () => failFrom(controller)));

      compareMock.mockImplementation(mockCompare);
      expect(compareMock).toHaveBeenCalledTimes(ADDRESS_LIMIT);
      expect(answers.filter((answer) => answer instanceof UnauthorizedException)).toHaveLength(ADDRESS_LIMIT);
      expect(answers.filter((answer) => answer instanceof TooManyAttemptsException)).toHaveLength(10);
    });

    it('takes LOGIN_RATE_LIMIT from the environment', async () => {
      process.env.LOGIN_RATE_LIMIT = '2';
      let controller: Client;
      try {
        controller = setup().controller;
      } finally {
        delete process.env.LOGIN_RATE_LIMIT;
      }
      await failFrom(controller);
      await failFrom(controller);

      expect((await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP))).message).toBe(ADDRESS_LIMIT_MESSAGE);
    });

    // A wrong current password counts for the username only: this limit is for the logins.
    it('does not count the wrong current passwords of a change of the own password', async () => {
      const { controller } = setup();
      for (let i = 0; i < ADDRESS_LIMIT - 1; i++) await failFrom(controller);
      for (let i = 0; i < MAX_FAILURES - 1; i++) await refusal(controller.changePassword(ana, { current: 'mal', next: 'secreto9' }));

      expect((await controller.login({ username: 'jefa', password: 'secreto1' }, IP)).user.id).toBe(8);
    });
  });

  // The whole seconds left, rounded up and at least 1: the client knows when trying again is worth it.
  describe('the time left of a 429', () => {
    const retryAfter = (refused: HttpException): number => {
      expect(refused).toBeInstanceOf(TooManyAttemptsException);
      return (refused as TooManyAttemptsException).retryAfter;
    };

    it('is the rest of the minute of the address, from its first failure', async () => {
      const { controller } = setup();
      const start = now;
      for (let i = 0; i < ADDRESS_LIMIT; i++) await controller.login({ username: `otro-${i}`, password: 'mal' }, IP).catch(() => undefined);

      const at = async (time: number) => {
        now = time;
        return retryAfter(await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP)));
      };

      expect(await at(start)).toBe(60);
      expect(await at(start + 20_500)).toBe(40);
      expect(await at(start + 59_999)).toBe(1);
    });

    it('is the rest of the lock of the username, in the login and in the change of the own password', async () => {
      const { controller } = setup();
      const start = now;
      for (let i = 0; i < MAX_FAILURES; i++) await controller.login({ username: 'ana', password: 'mal' }, IP).catch(() => undefined);

      now = start + 15_200;
      const login = await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP));
      const change = await refusal(controller.changePassword(ana, { current: 'secreto1', next: 'secreto9' }));

      expect(retryAfter(login)).toBe(45);
      expect(retryAfter(change)).toBe(45);
      now = start + LOCK_MS - 1;
      expect(retryAfter(await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP)))).toBe(1);
    });
  });

  // Before, a session left open could try current passwords there with no end: each wrong one a 400.
  describe('guessing the current password in a change of the own password', () => {
    const change = (controller: Client, current: string) => controller.changePassword(ana, { current, next: 'secreto9' });

    it('locks the username at the fifth wrong one in a row, as five failed logins do, for both routes', async () => {
      const { controller, db } = setup();
      for (let i = 0; i < MAX_FAILURES; i++) {
        const wrong = await refusal(change(controller, 'mal'));
        expect(wrong).toBeInstanceOf(BadRequestException);
        expect(wrong.message).toBe('La contraseña actual no es correcta');
      }
      compareMock.mockClear();

      const locked = await refusal(change(controller, 'secreto1'));
      expect(locked).toBeInstanceOf(TooManyAttemptsException);
      expect(locked.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(locked.message).toBe(LOCKED_MESSAGE);
      expect(LOCKED_MESSAGE).toBe('Demasiados intentos fallidos con este usuario. Espera un minuto y vuelve a intentarlo.');
      expect((locked as TooManyAttemptsException).retryAfter).toBe(60);
      // The login of the username is locked too.
      expect((await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP))).message).toBe(LOCKED_MESSAGE);
      // Nothing compared, nothing stored.
      expect(compareMock).not.toHaveBeenCalled();
      expect(db.user.update).not.toHaveBeenCalled();

      now += LOCK_MS;
      expect(await change(controller, 'secreto1')).toEqual({ token: 'token-firmado' });
    });

    it('is locked by failed logins of the username, and counts with them', async () => {
      const { controller } = setup();
      for (let i = 0; i < MAX_FAILURES; i++) await controller.login({ username: 'ana', password: 'mal' }, IP).catch(() => undefined);
      expect((await refusal(change(controller, 'secreto1'))).message).toBe(LOCKED_MESSAGE);

      now += LOCK_MS;
      for (let i = 0; i < 3; i++) await controller.login({ username: 'ANA', password: 'mal' }, IP).catch(() => undefined);
      await refusal(change(controller, 'mal'));
      expect(await refusal(change(controller, 'mal'))).toBeInstanceOf(BadRequestException);

      expect((await refusal(controller.login({ username: 'ana', password: 'secreto1' }, IP))).message).toBe(LOCKED_MESSAGE);
    });

    it('starts the count again after a right one, as a login that works does', async () => {
      const { controller } = setup();
      for (let i = 0; i < MAX_FAILURES - 1; i++) await refusal(change(controller, 'mal'));
      await change(controller, 'secreto1');

      for (let i = 0; i < MAX_FAILURES - 1; i++) await refusal(change(controller, 'mal'));

      expect(await change(controller, 'secreto1')).toEqual({ token: 'token-firmado' });
      expect((await controller.login({ username: 'ana', password: 'secreto1' }, IP)).user.id).toBe(5);
    });

    // Sent all at once, the guesses cannot all pass the check before the first of them has failed.
    it('compares no more current passwords than the lock allows when they arrive all at once', async () => {
      const { controller } = setup();
      compareMock.mockImplementation(() => new Promise((done) => setTimeout(() => done(false), 5)));

      const answers = await Promise.all(Array.from({ length: 30 }, () => change(controller, 'mal').catch((error: unknown) => error)));

      compareMock.mockImplementation(mockCompare);
      expect(compareMock).toHaveBeenCalledTimes(MAX_FAILURES);
      expect(answers.filter((answer) => answer instanceof BadRequestException)).toHaveLength(MAX_FAILURES);
      expect(answers.filter((answer) => answer instanceof TooManyAttemptsException)).toHaveLength(30 - MAX_FAILURES);
    });
  });
});
