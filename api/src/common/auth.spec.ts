import { Controller, ForbiddenException, Get, Logger, Module, RequestMethod, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext, INestApplication, Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { SettingsController } from '../settings/settings.controller';
import { SettingsService } from '../settings/settings.service';
import { SESSION_USER } from '../spaces/access';
import type { SessionUser } from '../spaces/access';
import { currentSpaceId, setDefaultSpaceId } from '../spaces/current-space';
import { STORE, spaceContext } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { apiControllers } from '../testing';
import { UsersController } from '../users/users.controller';
import { UsersService } from '../users/users.service';
import {
  ADMIN_ONLY_MESSAGE,
  AnyPermission,
  CurrentUser,
  JwtGuard,
  Member,
  NoSpace,
  Permission,
  PermissionsGuard,
  Public,
  SESSION_OVER_MESSAGE,
  SpaceAdmin,
  Superadmin,
  authUser,
  isPublicRoute,
  routeAccess,
} from './auth';
import type { AuthUser } from './auth';
import { PERMISSION_KEYS } from './permissions';
import { ADMIN_USER, AGENT_USER, fakeTenantPrisma, inRequest, startedApp, storedMembership, storedUser, testStore, testUser } from './testing';

// @nestjs/config is published as ES modules only, which Jest does not load here, and the real one
// would read the .env files of whoever runs the tests (see app.module.spec.ts). The tokens of these
// tests are names: the stand-in of JwtService says whose each one is.
jest.mock('@nestjs/config', () => ({ ConfigModule: { forRoot: () => ({ module: class ConfigModule {} }) } }));

const admin = ADMIN_USER;
const agent = AGENT_USER;
/** A superadmin who is a member of no space: in this one only for being a superadmin. */
const superadmin = testUser({ id: 3, username: 'raiz', name: 'Raíz', superadmin: true, viaSuperadmin: true, spaceRole: null });

/** Ana as the database keeps her: the agent of AGENT_USER. */
const storedAgent = (overrides: Partial<SessionUser> = {}): SessionUser =>
  storedUser({ id: 2, username: 'ana', name: 'Ana', memberships: [storedMembership('AGENT')], ...overrides });

/** Every 401 of the guards: in Spanish, where Nest's own says `Unauthorized`. The web goes back to the login with it. */
const SESSION_OVER = new UnauthorizedException(SESSION_OVER_MESSAGE);

/** What `attempt` throws. */
function thrownBy(attempt: () => unknown): unknown {
  try {
    attempt();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** A request as the guards see it: its user, its headers, and the store JwtGuard keeps on it. */
interface GuardedRequest {
  user?: AuthUser;
  headers: Record<string, string>;
  [STORE]?: SpaceStore;
}

/** What a guard is asked about: one route of one controller, for a request of this user. */
function contextFor(controller: Type, method: string, user?: AuthUser, headers: Record<string, string> = {}): ExecutionContext & { request: GuardedRequest } {
  const req: GuardedRequest = { user, headers };
  return {
    request: req,
    getHandler: () => (controller.prototype as Record<string, unknown>)[method],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext & { request: GuardedRequest };
}

/** JwtGuard over the fake tables of a test, for a token that says `payload`. */
const jwtGuard = (payload: object, tables: object): JwtGuard =>
  new JwtGuard({ verifyAsync: () => Promise.resolve(payload) } as unknown as JwtService, new Reflector(), tables as TenantPrisma);

/**
 * What JwtGuard answers for `context`, asked as in a request: after spaceContextMiddleware, in a
 * context with no space yet, which the guard fills.
 */
function activate(guard: JwtGuard, context: ExecutionContext): Promise<boolean> {
  return inRequest(() => guard.canActivate(context));
}

/** Whether PermissionsGuard lets `user` use this route. */
function may(user: AuthUser, controller: Type, method: string): boolean {
  try {
    return new PermissionsGuard(new Reflector()).canActivate(contextFor(controller, method, user));
  } catch (error) {
    if (error instanceof ForbiddenException) return false;
    throw error;
  }
}

describe('PermissionsGuard', () => {
  @Controller('demo')
  class DemoController {
    @Public()
    open(): void {}

    @NoSpace()
    session(): void {}

    @Member()
    member(): void {}

    @Permission('casos.ver', 'exportar')
    both(): void {}

    @AnyPermission('casos.editar', 'casos.cerrar')
    either(): void {}

    @SpaceAdmin()
    spaceAdmin(): void {}

    @Superadmin()
    console(): void {}

    forgotten(): void {}
  }

  @Superadmin()
  @Controller('whole')
  class WholeController {
    inherited(): void {}

    @Member()
    own(): void {}
  }

  const guard = new PermissionsGuard(new Reflector());
  const withPermissions = (...permissions: AuthUser['permissions']): AuthUser => testUser({ role: null, permissions });

  afterEach(() => jest.restoreAllMocks());

  it('asks for every permission of @Permission(), and for one of those of @AnyPermission()', () => {
    expect(may(withPermissions('casos.ver', 'exportar'), DemoController, 'both')).toBe(true);
    expect(may(withPermissions('casos.ver'), DemoController, 'both')).toBe(false);
    expect(may(withPermissions('exportar'), DemoController, 'both')).toBe(false);

    expect(may(withPermissions('casos.cerrar'), DemoController, 'either')).toBe(true);
    expect(may(withPermissions('casos.editar'), DemoController, 'either')).toBe(true);
    expect(may(withPermissions('casos.ver'), DemoController, 'either')).toBe(false);
  });

  it('lets whoever works in the space through @Member(), and whoever is logged in through @NoSpace()', () => {
    expect(may(withPermissions(), DemoController, 'member')).toBe(true);
    expect(may(testUser({ role: null, space: null }), DemoController, 'member')).toBe(false);
    expect(may(testUser({ role: null, space: null }), DemoController, 'session')).toBe(true);
    // An installation without a default space: what fails then says what is missing, not that they are no administrator.
    expect(may({ ...superadmin, space: null }, DemoController, 'member')).toBe(true);
  });

  // The logo: a role of the team with the 11 permissions is still not the administrator of the space.
  it('lets only the administrators of the space and the superadmins through @SpaceAdmin()', () => {
    expect(may(admin, DemoController, 'spaceAdmin')).toBe(true);
    expect(may(superadmin, DemoController, 'spaceAdmin')).toBe(true);
    expect(may(testUser({ superadmin: true, role: 'AGENT' }), DemoController, 'spaceAdmin')).toBe(true);
    expect(may(agent, DemoController, 'spaceAdmin')).toBe(false);
    expect(may(withPermissions(...PERMISSION_KEYS), DemoController, 'spaceAdmin')).toBe(false);
  });

  it('lets only a superadmin through @Superadmin()', () => {
    expect(may(superadmin, DemoController, 'console')).toBe(true);
    expect(may(admin, DemoController, 'console')).toBe(false);
  });

  it('takes the decorator of the controller for a route without one, and that of the route first', () => {
    expect(may(admin, WholeController, 'inherited')).toBe(false);
    expect(may(superadmin, WholeController, 'inherited')).toBe(true);
    expect(may(admin, WholeController, 'own')).toBe(true);
  });

  it('answers 403 with the text of v1', () => {
    const attempt = (): boolean => guard.canActivate(contextFor(DemoController, 'spaceAdmin', agent));

    expect(attempt).toThrow(ForbiddenException);
    expect(attempt).toThrow(ADMIN_ONLY_MESSAGE);
    expect(ADMIN_ONLY_MESSAGE).toBe('Solo un administrador puede hacer esto.');
  });

  // Forgotten is closed, never open.
  it('refuses a route that does not say who may use it, to everybody, and logs which one', () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    for (const user of [agent, admin, superadmin]) expect(may(user, DemoController, 'forgotten')).toBe(false);

    expect(error).toHaveBeenCalledWith(expect.stringContaining('DemoController.forgotten no dice quién puede usarla'));
  });

  it('asks nothing of a public route, and for a session on any other', () => {
    expect(guard.canActivate(contextFor(DemoController, 'open'))).toBe(true);
    for (const method of ['session', 'member', 'both', 'forgotten']) {
      expect(thrownBy(() => guard.canActivate(contextFor(DemoController, method)))).toEqual(SESSION_OVER);
    }
  });

  // Only one of them would count, and the code would read as if both did.
  it('lets no route say it twice', () => {
    expect(() => {
      class Twice {
        @Member()
        @Permission('config.ia')
        route(): void {}
      }
      return Twice;
    }).toThrow('route dice dos veces quién puede usarla');
  });
});

// Who may use each route of the API, all of them: the matrix of docs/multi-tenant.md 4, as "Aplicación
// en 1D" limits it. A route added to the API is added here on purpose, with who it is for; one that
// loses its decorator by mistake, or never got it, fails this test.
describe('the inventory of the routes', () => {
  const INVENTORY: Record<string, string> = {
    // Nobody has a session yet there, and the health check never does.
    'POST /auth/login': 'public',
    'GET /health': 'public',
    'GET /branding': 'public',
    'GET /branding/logo': 'public',

    'GET /auth/me': 'noSpace',
    'POST /auth/password': 'noSpace',

    // What every screen needs of the space, and what each user keeps. The list of users too: the case
    // list names who registered each case.
    'GET /companies': 'member',
    'GET /assignees': 'member',
    'GET /support-types': 'member',
    'GET /modules': 'member',
    'GET /sla': 'member',
    'GET /settings/reminders': 'member',
    'GET /ai/status': 'member',
    'GET /users': 'member',
    'GET /roles': 'member',
    'GET /preferences/:key': 'member',
    'PUT /preferences/:key': 'member',
    'GET /events': 'member',

    'GET /tickets': 'casos.ver',
    'GET /tickets/reminders': 'casos.ver',
    'GET /tickets/by-code/:code': 'casos.ver',
    'GET /tickets/:id': 'casos.ver',
    'GET /attachments/:id': 'casos.ver',

    'POST /tickets': 'casos.editar',
    'POST /tickets/:id/notes': 'casos.editar',
    'DELETE /tickets/:id/notes/:noteId': 'casos.editar',
    'POST /tickets/:id/timer/start': 'casos.editar',
    'POST /tickets/:id/timer/stop': 'casos.editar',
    'POST /tickets/:id/attachments': 'casos.editar',
    'DELETE /attachments/:id': 'casos.editar',
    'POST /ai/analyze': 'casos.editar',
    // What each field of the case asks for comes in phase 4.
    'PATCH /tickets/:id': 'casos.editar | casos.cerrar | casos.archivar',
    'POST /ai/reply/:ticketId': 'casos.editar | casos.cerrar',
    'DELETE /tickets/:id': 'casos.archivar',

    // The case forms and the MCP server add entries to the catalogs as they go.
    'POST /companies': 'catalogos.editar',
    'PATCH /companies/:id': 'catalogos.editar',
    'DELETE /companies/:id': 'catalogos.editar',
    'POST /assignees': 'catalogos.editar',
    'PATCH /assignees/:id': 'catalogos.editar',
    'DELETE /assignees/:id': 'catalogos.editar',
    'POST /support-types': 'catalogos.editar',
    'PATCH /support-types/:id': 'catalogos.editar',
    'DELETE /support-types/:id': 'catalogos.editar',
    'POST /modules': 'catalogos.editar',
    'PATCH /modules/:id': 'catalogos.editar',

    'POST /import': 'importar + casos.editar',
    'GET /import/template': 'importar',
    'GET /export/xlsx': 'casos.ver + exportar',
    'GET /export/pdf': 'casos.ver + exportar',
    'GET /dashboard': 'dashboard.ver',
    // The spreadsheet has every case in it; the PDF, only numbers.
    'GET /dashboard/export/xlsx': 'dashboard.ver + exportar + casos.ver',
    'GET /dashboard/export/pdf': 'dashboard.ver + exportar',

    // What an agent may not do, as in v1.
    'POST /users': 'usuarios.gestionar',
    'PATCH /users/:id': 'usuarios.gestionar',
    'PUT /sla': 'config.sla',
    'PUT /settings/reminders': 'config.sla',
    'GET /ai/config': 'config.ia',
    'PUT /ai/config/:provider': 'config.ia',
    'POST /ai/models': 'config.ia',
    'POST /ai/test/:provider': 'config.ia',
    'PUT /branding/logo': 'spaceAdmin',
    'DELETE /branding/logo': 'spaceAdmin',
  };

  /** "METHOD /path" of every route of a controller, with its method name. */
  const routes = (controller: Type): { route: string; method: string }[] => {
    const base = String(Reflect.getMetadata(PATH_METADATA, controller) ?? '').replace(/^\/|\/$/g, '');
    return Object.getOwnPropertyNames(controller.prototype)
      .filter((method) => Reflect.hasMetadata(METHOD_METADATA, (controller.prototype as Record<string, object>)[method]))
      .map((method) => {
        const handler = (controller.prototype as Record<string, object>)[method];
        const verb = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod];
        const path = String(Reflect.getMetadata(PATH_METADATA, handler) ?? '').replace(/^\/|\/$/g, '');
        return { route: `${verb} /${[base, path].filter(Boolean).join('/')}`, method };
      });
  };

  const all = apiControllers().flatMap((controller) => routes(controller).map((entry) => ({ ...entry, controller })));

  /** Who a route says it is for, as INVENTORY writes it. */
  const requirement = (controller: Type, method: string): string => {
    const access = routeAccess(new Reflector(), contextFor(controller, method));
    if (!access) return 'nobody: it has no decorator of access';
    return 'permissions' in access ? access.permissions.join(access.for === 'all' ? ' + ' : ' | ') : access.for;
  };

  it('says who may use each one, and has no route that does not', () => {
    const found = Object.fromEntries(all.map((entry) => [entry.route, requirement(entry.controller, entry.method)]));

    expect(found).toEqual(INVENTORY);
    expect(all).toHaveLength(Object.keys(INVENTORY).length);
  });

  // With the permissions in place of the two roles of v1, an agent and an administrator find every
  // route as they did: this is the list of what v1 marked @AdminOnly().
  it('closes to an agent what v1 closed, and nothing to an administrator', () => {
    const closedTo = (user: AuthUser): string[] => all.filter((entry) => !may(user, entry.controller, entry.method)).map((entry) => entry.route);

    expect(closedTo(agent).sort()).toEqual(
      [
        'POST /users',
        'PATCH /users/:id',
        'GET /ai/config',
        'PUT /ai/config/:provider',
        'POST /ai/models',
        'POST /ai/test/:provider',
        'PUT /sla',
        'PUT /branding/logo',
        'DELETE /branding/logo',
        'PUT /settings/reminders',
      ].sort(),
    );
    expect(closedTo(admin)).toEqual([]);
    expect(closedTo(superadmin)).toEqual([]);
  });
});

describe('JwtGuard and @Public()', () => {
  @Controller('demo')
  class DemoController {
    @Public()
    @Get('open')
    open(): void {}

    @Get('closed')
    closed(): void {}
  }

  @Public()
  @Controller('whole')
  class WholeController {
    @Get()
    any(): void {}
  }

  /** The guard over a database where `ana` is an active agent, with what it was asked about. */
  const guarded = () => {
    const verifyAsync = jest.fn((token: string) => (token === 'de-ana' ? Promise.resolve({ sub: 2, ver: 0 }) : Promise.reject(new Error('firma'))));
    const findUnique = jest.fn().mockResolvedValue(storedAgent());
    const guard = new JwtGuard({ verifyAsync } as unknown as JwtService, new Reflector(), { user: { findUnique } } as unknown as TenantPrisma);
    return { guard, verifyAsync, findUnique };
  };

  // The login and the logo of the login page: nobody has a token yet.
  it('lets a request through a route marked @Public(), or of a controller marked so, without a token and without reading anything', async () => {
    const { guard, verifyAsync, findUnique } = guarded();

    await expect(activate(guard, contextFor(DemoController, 'open'))).resolves.toBe(true);
    await expect(activate(guard, contextFor(WholeController, 'any'))).resolves.toBe(true);

    expect(verifyAsync).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('answers 401 without a token on the route next to it, which is not marked', async () => {
    const { guard } = guarded();

    await expect(activate(guard, contextFor(DemoController, 'closed'))).rejects.toEqual(SESSION_OVER);
    await expect(activate(guard, contextFor(DemoController, 'closed', undefined, { authorization: 'Bearer de-ana' }))).resolves.toBe(true);
  });

  // Whatever else the header holds is never taken for a token, nor checked as one.
  it('checks only the token after "Bearer "', async () => {
    const { guard, verifyAsync } = guarded();

    for (const authorization of ['de-ana', 'Basic de-ana', 'Token: de-ana', 'Bearerde-ana', '']) {
      await expect(activate(guard, contextFor(DemoController, 'closed', undefined, { authorization }))).rejects.toEqual(SESSION_OVER);
    }
    expect(verifyAsync).not.toHaveBeenCalled();

    await activate(guard, contextFor(DemoController, 'closed', undefined, { authorization: 'Bearer de-ana' }));
    expect(verifyAsync.mock.calls).toEqual([['de-ana']]);
  });
});

// The login answers it, and JwtGuard puts it on each request: the hash, the state and the version stay in the database.
describe('the user of a session', () => {
  it('is who the stored user is, where they work and what they may do there, and nothing else', () => {
    const stored = { ...storedAgent({ id: 5, tokenVersion: 3 }), passwordHash: 'hash' };
    const { space, role, spaceRole, permissions, viaSuperadmin } = agent;

    expect(authUser(stored, { space, role, spaceRole, permissions, viaSuperadmin })).toEqual({
      id: 5,
      username: 'ana',
      name: 'Ana',
      superadmin: false,
      space: { id: 1, slug: 'espacio-1', name: 'Espacio 1' },
      role: 'AGENT',
      spaceRole: { id: 2, name: 'Agente', systemKey: 'AGENT' },
      permissions: ['casos.ver', 'casos.editar', 'casos.cerrar', 'casos.archivar', 'catalogos.editar', 'importar', 'exportar', 'dashboard.ver'],
      viaSuperadmin: false,
    });
  });
});

describe('@CurrentUser()', () => {
  /** What the decorator gives a route for a request that carries `user`. */
  const currentUserOf = (user?: AuthUser): AuthUser => {
    class Demo {
      route(@CurrentUser() user: AuthUser): AuthUser {
        return user;
      }
    }
    const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, Demo, 'route') as Record<string, { factory: (data: unknown, ctx: ExecutionContext) => AuthUser }>;
    const [{ factory }] = Object.values(args);
    return factory(undefined, contextFor(Demo, 'route', user));
  };

  it('gives the route the user JwtGuard loaded for the request', () => {
    expect(currentUserOf(agent)).toBe(agent);
  });

  // On a public route by mistake, it must not act for nobody.
  it('answers 401 when the request has no user', () => {
    expect(thrownBy(() => currentUserOf())).toEqual(SESSION_OVER);
  });
});

describe('JwtGuard and the role', () => {
  // The token is one of v1, which carried the role, and still says ADMIN: it was signed before an
  // administrator made this person an agent.
  it('takes the role and the permissions from the database, never from the token', async () => {
    const context = contextFor(UsersController, 'create', undefined, { authorization: 'Bearer viejo' });

    await expect(activate(jwtGuard({ sub: 2, role: 'ADMIN', ver: 0 }, { user: { findUnique: () => Promise.resolve(storedAgent()) } }), context)).resolves.toBe(true);

    expect(context.request.user).toEqual(agent);
    expect(may(context.request.user!, UsersController, 'create')).toBe(false);
  });

  // One question to the database per request, and only about the user of the token.
  it('reads the user, the memberships, the roles and the spaces in one query, under forUser', async () => {
    let store: SpaceStore | undefined;
    const findUnique = jest.fn((query: object) => {
      store = spaceContext.getStore();
      return Promise.resolve(query && storedAgent());
    });

    await activate(jwtGuard({ sub: 2, ver: 0 }, { user: { findUnique } }), contextFor(UsersController, 'list', undefined, { authorization: 'Bearer token' }));

    expect(findUnique.mock.calls).toEqual([[{ where: { id: 2 }, select: SESSION_USER }]]);
    expect(store).toMatchObject({ userId: 2, ownUser: true, spaceId: null, allSpaces: false });
  });
});

// A password changed or reset, a role changed, a user deactivated: one more in the version of the
// user, and every token signed before is refused, wherever it is kept.
describe('JwtGuard and the version of the sessions', () => {
  /** The guard over a user stored with this version and state, asked about a token that says `payload`. */
  const check = (payload: object, stored: Partial<SessionUser> | null) => {
    const findUnique = jest.fn().mockResolvedValue(stored && storedAgent(stored));
    const context = contextFor(UsersController, 'list', undefined, { authorization: 'Bearer token' });
    return { findUnique, context, result: activate(jwtGuard(payload, { user: { findUnique } }), context) };
  };

  it('lets through the token that carries the version the user has now', async () => {
    const { result, context } = check({ sub: 2, ver: 3 }, { tokenVersion: 3 });

    await expect(result).resolves.toBe(true);
    expect(context.request.user).toEqual(agent);
  });

  // The update from v1 ends no session: whoever was working goes on.
  it('lets through a token of v1, which also carries the role', async () => {
    await expect(check({ sub: 2, role: 'AGENT', ver: 3 }, { tokenVersion: 3 }).result).resolves.toBe(true);
  });

  it('answers 401 to a token signed before the last change, and to one of a version not reached yet', async () => {
    await expect(check({ sub: 2, ver: 2 }, { tokenVersion: 3 }).result).rejects.toEqual(SESSION_OVER);
    await expect(check({ sub: 2, ver: 4 }, { tokenVersion: 3 }).result).rejects.toEqual(SESSION_OVER);
  });

  // Signed for seven days by the version before this one, and nothing could end them.
  it('answers 401 to a token without a version, even for a user who never changed anything', async () => {
    const { result, findUnique } = check({ sub: 2, role: 'AGENT' }, { tokenVersion: 0 });

    await expect(result).rejects.toEqual(SESSION_OVER);
    // Refused on what the token says, before the database is asked.
    expect(findUnique).not.toHaveBeenCalled();
    await expect(check({ sub: 2, ver: '0' }, { tokenVersion: 0 }).result).rejects.toEqual(SESSION_OVER);
    await expect(check({ sub: '2', ver: 0 }, { tokenVersion: 0 }).result).rejects.toEqual(SESSION_OVER);
  });

  it('answers 401 to an inactive user and to one that no longer exists, whatever the version', async () => {
    await expect(check({ sub: 2, ver: 0 }, { tokenVersion: 0, active: false }).result).rejects.toEqual(SESSION_OVER);
    await expect(check({ sub: 2, ver: 0 }, null).result).rejects.toEqual(SESSION_OVER);
  });

  it('answers 401 to a token whose signature or date does not hold, and to a request without one', async () => {
    const guard = new JwtGuard({ verifyAsync: jest.fn().mockRejectedValue(new Error('jwt expired')) } as unknown as JwtService, new Reflector(), {
      user: { findUnique: jest.fn() },
    } as unknown as TenantPrisma);

    await expect(activate(guard, contextFor(UsersController, 'list', undefined, { authorization: 'Bearer vencido' }))).rejects.toEqual(SESSION_OVER);
    await expect(activate(guard, contextFor(UsersController, 'list', undefined, {}))).rejects.toEqual(SESSION_OVER);
  });
});

// What spaces/access.ts decides, as a request finds it.
describe('JwtGuard and the space of the user', () => {
  afterEach(() => setDefaultSpaceId(undefined));

  const check = (stored: SessionUser) => {
    const findFirst = jest.fn().mockResolvedValue({ id: 1, slug: 'espacio-1', name: 'Espacio 1' });
    const context = contextFor(UsersController, 'list', undefined, { authorization: 'Bearer token' });
    const guard = jwtGuard({ sub: stored.id, ver: 0 }, { user: { findUnique: () => Promise.resolve(stored) }, space: { findFirst } });
    return { context, result: activate(guard, context) };
  };

  // Deactivated in their space while logged in: the same answer as any other session that is over.
  it.each([
    ['no membership', []],
    ['only a deactivated one', [storedMembership('AGENT', { active: false })]],
    ['only one they were taken out of', [storedMembership('AGENT', { removedAt: new Date() })]],
  ])('answers the 401 of a session that is over to a user with %s', async (_case, memberships) => {
    setDefaultSpaceId(1);
    const { context, result } = check(storedAgent({ memberships }));

    await expect(result).rejects.toEqual(SESSION_OVER);
    expect(context.request.user).toBeUndefined();
    expect(context.request[STORE]).toBeUndefined();
  });

  it('lets a superadmin without a membership in the default space, with every permission, and says how they came in', async () => {
    setDefaultSpaceId(1);
    const { context, result } = check(storedUser({ id: 3, username: 'raiz', name: 'Raíz', isSuperadmin: true, memberships: [] }));

    await expect(result).resolves.toBe(true);
    expect(context.request.user).toEqual(superadmin);
    expect(context.request[STORE]).toMatchObject({ spaceId: 1, userId: 3, superadmin: true, permissions: PERMISSION_KEYS });
  });

  it('gives a superadmin who is a member their own role there', async () => {
    const { context, result } = check(storedUser({ isSuperadmin: true }));

    await expect(result).resolves.toBe(true);
    expect(context.request.user).toEqual(testUser({ superadmin: true }));
  });
});

// The two guards as the API registers them, over real controllers: what a client gets back.
describe('an agent and an administrator, through HTTP', () => {
  let app: INestApplication<App>;
  const people: Record<string, SessionUser> = { admin: storedUser(), agent: storedAgent() };
  const updated = { id: 2, username: 'ana', name: 'Ana', active: true, canLogin: true, role: 'AGENT' };

  beforeAll(async () => {
    @Module({
      controllers: [UsersController, SettingsController],
      providers: [
        // The token is the name of whose session it is.
        {
          provide: JwtService,
          useValue: { verifyAsync: (token: string) => (people[token] ? Promise.resolve({ sub: people[token].id, ver: 0 }) : Promise.reject(new Error('firma'))) },
        },
        {
          provide: TenantPrisma,
          useValue: fakeTenantPrisma({
            user: { findUnique: ({ where }: { where: { id: number } }) => Promise.resolve(Object.values(people).find((person) => person.id === where.id)) },
          }).client,
        },
        { provide: SettingsService, useValue: { saveReminders: () => Promise.resolve() } },
        // What the routes do past the guards is not what this is about.
        { provide: UsersService, useValue: { list: () => Promise.resolve([updated]), update: () => Promise.resolve(updated) } },
        { provide: APP_GUARD, useClass: JwtGuard },
        { provide: APP_GUARD, useClass: PermissionsGuard },
      ],
    })
    class TestModule {}

    const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
    app = await startedApp(moduleRef);
  });

  afterAll(() => app.close());

  const as = (who: string) => ({
    get: (path: string) => request(app.getHttpServer()).get(`/api/${path}`).set('Authorization', `Bearer ${who}`),
    patch: (path: string, body: object) => request(app.getHttpServer()).patch(`/api/${path}`).set('Authorization', `Bearer ${who}`).send(body),
    put: (path: string, body: object) => request(app.getHttpServer()).put(`/api/${path}`).set('Authorization', `Bearer ${who}`).send(body),
  });

  it('answers 403 to the agent, with the message in Spanish, and does nothing', async () => {
    for (const response of [await as('agent').patch('users/2', { password: 'secreto2' }), await as('agent').put('settings/reminders', { staleHours: 1 })]) {
      expect(response.status).toBe(403);
      expect(response.body).toEqual({ statusCode: 403, error: 'Forbidden', message: 'Solo un administrador puede hacer esto.' });
    }
  });

  it('lets the agent read the users, and the administrator change them', async () => {
    expect((await as('agent').get('users')).status).toBe(200);
    expect((await as('admin').patch('users/2', { name: 'Ana María' })).status).toBe(200);
    expect((await as('admin').put('settings/reminders', { staleHours: 1 })).status).toBe(204);
  });

  // The login check runs first: without a session the answer is 401, not 403.
  it('answers 401 without a valid session, to an administrator route too, in Spanish', async () => {
    const answer = await as('nadie').put('settings/reminders', { staleHours: 1 });

    expect(answer.status).toBe(401);
    expect(answer.body).toEqual({ statusCode: 401, error: 'Unauthorized', message: 'La sesión terminó o no es válida. Vuelve a ingresar.' });
  });
});

// The context of the spaces (docs/multi-tenant.md 3.1): JwtGuard gives each request the space of its
// user, with what they may do there, and keeps the store on the request; a public route gets neither.
describe('JwtGuard and the context of the request', () => {
  @Controller('demo')
  class DemoController {
    @Public()
    @Get('open')
    open(): void {}

    @Get('closed')
    closed(): void {}
  }

  const inSpaceFour = storedMembership('AGENT', { space: { id: 4, slug: 'espacio-4', name: 'Espacio 4', status: 'ACTIVE', deletedAt: null } });
  const guardOver = (stored: SessionUser): JwtGuard => jwtGuard({ sub: stored.id, ver: 0 }, { user: { findUnique: () => Promise.resolve(stored) } });
  const guard = guardOver(storedAgent({ memberships: [inSpaceFour] }));
  const withToken = { authorization: 'Bearer de-ana' };

  it('fills the store of the request with the space, the user and the permissions, and keeps it on the request', async () => {
    const context = contextFor(DemoController, 'closed', undefined, withToken);

    const seen = await inRequest(async () => {
      await guard.canActivate(context);
      return { store: spaceContext.getStore(), space: currentSpaceId() };
    }, '10.0.0.7');

    expect(seen.space).toBe(4);
    // With who they are, for the audit.
    const actor = { id: 2, username: 'ana', asSuperadmin: false };
    expect(seen.store).toEqual(testStore(4, { userId: 2, permissions: agent.permissions, ip: '10.0.0.7', actor }));
    // The very store of the context: SpaceContextInterceptor enters it again from there.
    expect(context.request[STORE]).toBe(seen.store);
  });

  it('leaves the space empty for a superadmin of no space in an installation without a default one: only what needs a space fails', async () => {
    const context = contextFor(DemoController, 'closed', undefined, withToken);

    await inRequest(async () => {
      await expect(guardOver(storedUser({ isSuperadmin: true, memberships: [] })).canActivate(context)).resolves.toBe(true);
      expect(spaceContext.getStore()).toMatchObject({ spaceId: null, userId: 1 });
      expect(() => currentSpaceId()).toThrow('El contexto no tiene un espacio');
    });
  });

  it('gives a public route no space and no store', async () => {
    const context = contextFor(DemoController, 'open');

    await inRequest(async () => {
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(spaceContext.getStore()).toMatchObject({ spaceId: null, userId: null });
    });
    expect(context.request[STORE]).toBeUndefined();
    expect(isPublicRoute(new Reflector(), context)).toBe(true);
    expect(isPublicRoute(new Reflector(), contextFor(DemoController, 'closed'))).toBe(false);
  });

  // Without the middleware, nothing the request does could be given a space: a 500, logged.
  it('fails a request that did not go through spaceContextMiddleware', async () => {
    await expect(guard.canActivate(contextFor(DemoController, 'closed', undefined, withToken))).rejects.toThrow('spaceContextMiddleware no corrió');
  });
});

// The middleware of configureApp and JwtGuard, as a request goes through them.
describe('the context of the spaces, through HTTP', () => {
  let app: INestApplication<App>;

  @Controller('contexto')
  class ContextController {
    @Get()
    seen(): { space: number; user: number | null | undefined } {
      return { space: currentSpaceId(), user: spaceContext.getStore()?.userId };
    }

    @Public()
    @Get('publico')
    open(): { store: boolean; spaceId: number | null | undefined } {
      return { store: spaceContext.getStore() !== undefined, spaceId: spaceContext.getStore()?.spaceId };
    }
  }

  beforeAll(async () => {
    // Each token is the id of its user, and each user is in the space of the same number.
    const inOwnSpace = (id: number): SessionUser =>
      storedAgent({ id, memberships: [storedMembership('AGENT', { space: { id, slug: `espacio-${id}`, name: `Espacio ${id}`, status: 'ACTIVE', deletedAt: null } })] });
    const moduleRef = await Test.createTestingModule({
      controllers: [ContextController],
      providers: [
        { provide: JwtService, useValue: { verifyAsync: (token: string) => Promise.resolve({ sub: Number(token), ver: 0 }) } },
        {
          provide: TenantPrisma,
          useValue: fakeTenantPrisma({ user: { findUnique: ({ where }: { where: { id: number } }) => Promise.resolve(inOwnSpace(where.id)) } }).client,
        },
        { provide: APP_GUARD, useClass: JwtGuard },
      ],
    }).compile();
    app = await startedApp(moduleRef);
  });

  afterAll(() => app.close());

  it('runs each request in the space of its user, as that user', async () => {
    const answers = await Promise.all([1, 2, 3].map((id) => request(app.getHttpServer()).get('/api/contexto').set('Authorization', `Bearer ${id}`)));

    expect(answers.map((answer) => answer.body as unknown)).toEqual([1, 2, 3].map((id) => ({ space: id, user: id })));
  });

  it('gives a public route a context without a space', async () => {
    const answer = await request(app.getHttpServer()).get('/api/contexto/publico');

    expect(answer.body).toEqual({ store: true, spaceId: null });
  });
});
