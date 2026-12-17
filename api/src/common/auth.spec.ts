import { Body, Controller, ForbiddenException, Get, Logger, Module, Post, RequestMethod, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext, INestApplication, Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuditService } from '../audit/audit.service';
import { SettingsController } from '../settings/settings.controller';
import { SettingsService } from '../settings/settings.service';
import { SESSION_USER } from '../spaces/access';
import type { SessionUser } from '../spaces/access';
import { currentSpaceId } from '../spaces/current-space';
import { STORE, spaceContext } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { SpaceNotFoundException, SpaceRequiredException } from '../spaces/space-errors';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { apiControllers } from '../testing';
import { UsersController } from '../users/users.controller';
import { UsersService } from '../users/users.service';
import {
  ADMIN_ONLY_MESSAGE,
  AnyPermission,
  CurrentSession,
  CurrentUser,
  JwtGuard,
  MAX_ENTRIES,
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
import { OTHER_SITE_MESSAGE } from './own-site';
import { PERMISSION_KEYS } from './permissions';
import { sessionCookieName } from './session-cookie';
import type { RequestSession } from './session-token';
import {
  ADMIN_USER,
  AGENT_USER,
  NO_SPACE,
  asWeb,
  fakeAudit,
  fakeTenantPrisma,
  inRequest,
  memberOf,
  sessionCookie,
  spaceOf,
  spaceTable,
  startedApp,
  storedMembership,
  storedSpace,
  storedUser,
  testStore,
  testUser,
} from './testing';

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

/** A request as the guards see it: its user, its method and its headers, and the session and the store JwtGuard keeps on it. */
interface GuardedRequest {
  user?: AuthUser;
  session?: RequestSession;
  method: string;
  headers: Record<string, string>;
  [STORE]?: SpaceStore;
}

/** What a guard is asked about: one route of one controller, for a request of this user. */
function contextFor(
  controller: Type,
  method: string,
  user?: AuthUser,
  headers: Record<string, string> = {},
  verb = 'GET',
): ExecutionContext & { request: GuardedRequest } {
  const req: GuardedRequest = { user, method: verb, headers };
  return {
    request: req,
    getHandler: () => (controller.prototype as Record<string, unknown>)[method],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext & { request: GuardedRequest };
}

/** JwtGuard over the fake tables of a test, for a token that says `payload`. */
const jwtGuard = (payload: object, tables: object, audit = fakeAudit()): JwtGuard =>
  new JwtGuard({ verifyAsync: () => Promise.resolve(payload) } as unknown as JwtService, new Reflector(), tables as TenantPrisma, audit.service);

/**
 * What JwtGuard answers for `context`, asked as in a request: after spaceContextMiddleware, in a
 * context with no space yet, which the guard fills.
 */
function activate(guard: JwtGuard, context: ExecutionContext): Promise<boolean> {
  return inRequest(() => guard.canActivate(context));
}

/** PermissionsGuard in an installation with the spaces `ids`, which only the text of a refusal looks at. */
const permissionsGuard = (...ids: number[]): PermissionsGuard =>
  new PermissionsGuard(new Reflector(), { space: spaceTable(...ids.map((id) => storedSpace(id))) } as unknown as TenantPrisma);

/** Whether PermissionsGuard lets `user` use this route. */
async function may(user: AuthUser, controller: Type, method: string): Promise<boolean> {
  try {
    return await permissionsGuard(1).canActivate(contextFor(controller, method, user));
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

  const guard = permissionsGuard(1);
  const withPermissions = (...permissions: AuthUser['permissions']): AuthUser => testUser({ role: null, spaceRole: { id: 7, name: 'Consulta', systemKey: null }, permissions });

  afterEach(() => jest.restoreAllMocks());

  it('asks for every permission of @Permission(), and for one of those of @AnyPermission()', async () => {
    expect(await may(withPermissions('casos.ver', 'exportar'), DemoController, 'both')).toBe(true);
    expect(await may(withPermissions('casos.ver'), DemoController, 'both')).toBe(false);
    expect(await may(withPermissions('exportar'), DemoController, 'both')).toBe(false);

    expect(await may(withPermissions('casos.cerrar'), DemoController, 'either')).toBe(true);
    expect(await may(withPermissions('casos.editar'), DemoController, 'either')).toBe(true);
    expect(await may(withPermissions('casos.ver'), DemoController, 'either')).toBe(false);
  });

  it('lets whoever works in the space through @Member(), and whoever is logged in through @NoSpace()', async () => {
    expect(await may(withPermissions(), DemoController, 'member')).toBe(true);
    // Who has not chosen one yet, a superadmin too.
    for (const user of [agent, superadmin]) {
      expect(await may({ ...user, ...NO_SPACE }, DemoController, 'member')).toBe(false);
      expect(await may({ ...user, ...NO_SPACE }, DemoController, 'session')).toBe(true);
    }
  });

  // The logo: a role of the team with the 11 permissions is still not the administrator of the space.
  it('lets only the administrators of the space and the superadmins through @SpaceAdmin()', async () => {
    expect(await may(admin, DemoController, 'spaceAdmin')).toBe(true);
    expect(await may(superadmin, DemoController, 'spaceAdmin')).toBe(true);
    expect(await may(testUser({ superadmin: true, role: 'AGENT' }), DemoController, 'spaceAdmin')).toBe(true);
    expect(await may(agent, DemoController, 'spaceAdmin')).toBe(false);
    expect(await may(withPermissions(...PERMISSION_KEYS), DemoController, 'spaceAdmin')).toBe(false);
    expect(await may({ ...superadmin, ...NO_SPACE }, DemoController, 'spaceAdmin')).toBe(false);
  });

  it('lets only a superadmin through @Superadmin(), in a space or in none', async () => {
    expect(await may(superadmin, DemoController, 'console')).toBe(true);
    expect(await may({ ...superadmin, ...NO_SPACE }, DemoController, 'console')).toBe(true);
    expect(await may(admin, DemoController, 'console')).toBe(false);
  });

  it('takes the decorator of the controller for a route without one, and that of the route first', async () => {
    expect(await may(admin, WholeController, 'inherited')).toBe(false);
    expect(await may(superadmin, WholeController, 'inherited')).toBe(true);
    expect(await may(admin, WholeController, 'own')).toBe(true);
  });

  it('answers 403 with the text of v1 to who has a system role, however many spaces there are', async () => {
    for (const one of [guard, permissionsGuard(1, 2)]) {
      const refused = one.canActivate(contextFor(DemoController, 'spaceAdmin', agent));

      await expect(refused).rejects.toEqual(new ForbiddenException('Solo un administrador puede hacer esto.'));
    }
    expect(ADMIN_ONLY_MESSAGE).toBe('Solo un administrador puede hacer esto.');
  });

  // Not only an administrator may: another role of the team can have the permission.
  it('tells who has a role of the team that they have no permission, and in this space only when there is another one', async () => {
    const refused = (one: PermissionsGuard, method: string): Promise<unknown> => one.canActivate(contextFor(DemoController, method, withPermissions('casos.ver')));

    for (const method of ['both', 'either', 'spaceAdmin']) {
      await expect(refused(guard, method)).rejects.toEqual(new ForbiddenException('No tienes permiso para hacer esto.'));
      await expect(refused(permissionsGuard(1, 2), method)).rejects.toEqual(new ForbiddenException('No tienes permiso para hacer esto en este espacio.'));
    }
    // The console is of no space.
    await expect(refused(permissionsGuard(1, 2), 'console')).rejects.toThrow('Solo un superadministrador puede hacer esto.');
  });

  it('counts no spaces for who it lets in', async () => {
    const count = jest.fn();
    const counting = new PermissionsGuard(new Reflector(), { space: { count } } as unknown as TenantPrisma);

    await expect(counting.canActivate(contextFor(DemoController, 'either', withPermissions('casos.cerrar')))).resolves.toBe(true);

    expect(count).not.toHaveBeenCalled();
  });

  it('tells an administrator of a space that the console is for a superadmin', async () => {
    await expect(guard.canActivate(contextFor(DemoController, 'console', admin))).rejects.toThrow('Solo un superadministrador puede hacer esto.');
  });

  // Forgotten is closed, never open.
  it('refuses a route that does not say who may use it, to everybody, and logs which one', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    for (const user of [agent, admin, superadmin]) expect(await may(user, DemoController, 'forgotten')).toBe(false);

    expect(error).toHaveBeenCalledWith(expect.stringContaining('DemoController.forgotten no dice quién puede usarla'));
  });

  it('asks nothing of a public route, and for a session on any other', async () => {
    await expect(guard.canActivate(contextFor(DemoController, 'open'))).resolves.toBe(true);
    for (const method of ['session', 'member', 'both', 'forgotten']) {
      await expect(guard.canActivate(contextFor(DemoController, method))).rejects.toEqual(SESSION_OVER);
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
    // It takes out the cookie of a session that is over, too.
    'POST /auth/logout': 'public',
    'GET /health': 'public',
    'GET /branding': 'public',
    'GET /branding/logo': 'public',

    // Who they are, and which space they go in to: also while they are in none.
    'GET /auth/me': 'noSpace',
    'GET /auth/spaces': 'noSpace',
    'POST /auth/space': 'noSpace',
    'POST /auth/session': 'noSpace',
    'POST /auth/password': 'noSpace',

    // What every screen needs of the space, and what each user keeps. The list of users too, and the one of
    // who registered a case: the case list names who registered each one, and filters by it.
    'GET /companies': 'member',
    'GET /assignees': 'member',
    'GET /support-types': 'member',
    'GET /modules': 'member',
    'GET /sla': 'member',
    'GET /branding/space': 'member',
    'GET /settings/reminders': 'member',
    'GET /ai/status': 'member',
    'GET /users': 'member',
    'GET /users/creators': 'member',
    'GET /roles': 'member',
    'GET /preferences/:key': 'member',
    'PUT /preferences/:key': 'member',
    'GET /events': 'member',

    'GET /tickets': 'casos.ver',
    'GET /tickets/reminders': 'casos.ver',
    'GET /tickets/by-code/:code': 'casos.ver',
    'GET /tickets/:id': 'casos.ver',
    'GET /attachments/:id': 'casos.ver',
    // The notices of the bell of each person: the cases somebody else gave them.
    'GET /notices': 'casos.ver',
    'PUT /notices/read': 'casos.ver',
    'PUT /notices/:id/read': 'casos.ver',

    'POST /tickets': 'casos.editar',
    'POST /tickets/:id/notes': 'casos.editar',
    'DELETE /tickets/:id/notes/:noteId': 'casos.editar',
    'POST /tickets/:id/timer/start': 'casos.editar',
    'POST /tickets/:id/timer/stop': 'casos.editar',
    'POST /tickets/:id/attachments': 'casos.editar',
    'DELETE /attachments/:id': 'casos.editar',
    'POST /ai/analyze': 'casos.editar',
    // What each field of the case asks for is in ticket-permissions.spec.ts.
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
    'DELETE /users/:id/membership': 'usuarios.gestionar',
    'POST /roles': 'usuarios.gestionar',
    'PATCH /roles/:id': 'usuarios.gestionar',
    'DELETE /roles/:id': 'usuarios.gestionar',
    'PUT /sla': 'config.sla',
    'PUT /settings/reminders': 'config.sla',
    'GET /ai/config': 'config.ia',
    'PUT /ai/config/:provider': 'config.ia',
    'POST /ai/models': 'config.ia',
    'POST /ai/test/:provider': 'config.ia',
    'PUT /branding/logo': 'spaceAdmin',
    'DELETE /branding/logo': 'spaceAdmin',
    'GET /audit': 'spaceAdmin',
    'GET /audit/actors': 'spaceAdmin',
    'GET /alerts': 'spaceAdmin',
    'PUT /alerts/read': 'spaceAdmin',

    // The console, from no space too.
    'GET /admin/spaces': 'superadmin',
    'POST /admin/spaces': 'superadmin',
    'PATCH /admin/spaces/:id': 'superadmin',
    'DELETE /admin/spaces/:id': 'superadmin',
    'GET /admin/spaces/:id/roles': 'superadmin',
    'PUT /admin/spaces/:id/members/:userId': 'superadmin',
    'DELETE /admin/spaces/:id/members/:userId': 'superadmin',
    'PUT /admin/default-space': 'superadmin',
    'GET /admin/users': 'superadmin',
    'POST /admin/users': 'superadmin',
    'PATCH /admin/users/:id': 'superadmin',
    'POST /admin/users/:id/password': 'superadmin',
    'GET /admin/audit': 'superadmin',
    'GET /admin/audit/actors': 'superadmin',
    'GET /admin/alerts': 'superadmin',
    'PUT /admin/alerts/read': 'superadmin',
    'GET /admin/assistants': 'superadmin',
    'POST /admin/spaces/:id/assistant': 'superadmin',
    'POST /admin/spaces/:id/assistant/password': 'superadmin',
    'DELETE /admin/spaces/:id/assistant': 'superadmin',
    'GET /admin/exports': 'superadmin',
    'POST /admin/exports': 'superadmin',
    'GET /admin/exports/:id': 'superadmin',
    'GET /admin/exports/:id/file': 'superadmin',
    'DELETE /admin/exports/:id': 'superadmin',
    'GET /admin/imports': 'superadmin',
    'POST /admin/imports': 'superadmin',
    'GET /admin/imports/files': 'superadmin',
    'POST /admin/imports/uploads': 'superadmin',
    'GET /admin/imports/uploads/:id': 'superadmin',
    'PUT /admin/imports/uploads/:id/parts/:part': 'superadmin',
    'DELETE /admin/imports/uploads/:id': 'superadmin',
    'GET /admin/imports/:id': 'superadmin',
    'POST /admin/imports/:id/passphrase': 'superadmin',
    'POST /admin/imports/:id/start': 'superadmin',
    'DELETE /admin/imports/:id': 'superadmin',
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

  /** The routes that answer 403 to `user`. */
  const closedTo = async (user: AuthUser): Promise<string[]> => {
    const closed: string[] = [];
    for (const { route, controller, method } of all) if (!(await may(user, controller, method))) closed.push(route);
    return closed;
  };

  it('says who may use each one, and has no route that does not', () => {
    const found = Object.fromEntries(all.map((entry) => [entry.route, requirement(entry.controller, entry.method)]));

    expect(found).toEqual(INVENTORY);
    expect(all).toHaveLength(Object.keys(INVENTORY).length);
  });

  // What the screen that asks for a new password needs, and nothing else (docs/multi-tenant.md, phase 3).
  it('leaves three routes to who has to change their password, besides the public ones', () => {
    const open = all.filter(({ controller, method }) => {
      const access = routeAccess(new Reflector(), contextFor(controller, method));
      return access?.for === 'noSpace' && access.passwordPending;
    });

    expect(open.map(({ route }) => route).sort()).toEqual(['GET /auth/me', 'POST /auth/password', 'POST /auth/session']);
    expect(INVENTORY['POST /auth/logout']).toBe('public');
  });

  // With the permissions in place of the two roles of v1, an agent and an administrator find every
  // route as they did: this is the list of what v1 marked @AdminOnly(). The viewer of the audit, the alerts
  // and the console are new.
  it('closes to an agent what v1 closed, and nothing to an administrator but the console', async () => {
    const ofTheConsole = all.filter((entry) => entry.route.includes(' /admin/')).map((entry) => entry.route);

    expect((await closedTo(agent)).sort()).toEqual(
      [
        'POST /users',
        'PATCH /users/:id',
        'DELETE /users/:id/membership',
        'POST /roles',
        'PATCH /roles/:id',
        'DELETE /roles/:id',
        'GET /ai/config',
        'PUT /ai/config/:provider',
        'POST /ai/models',
        'POST /ai/test/:provider',
        'PUT /sla',
        'PUT /branding/logo',
        'DELETE /branding/logo',
        'PUT /settings/reminders',
        'GET /audit',
        'GET /audit/actors',
        'GET /alerts',
        'PUT /alerts/read',
        ...ofTheConsole,
      ].sort(),
    );
    expect(await closedTo(admin)).toEqual(ofTheConsole);
    expect(await closedTo(superadmin)).toEqual([]);
  });

  /** Somebody with a role of the team that has only `permissions`. */
  const withOnly = (...permissions: AuthUser['permissions']): AuthUser => testUser({ role: null, spaceRole: { id: 7, name: 'Consulta', systemKey: null }, permissions });

  it('lets who only sees the cases write nothing but what is their own', async () => {
    const closed = new Set(await closedTo(withOnly('casos.ver')));

    const written = all.map(({ route }) => route).filter((route) => !route.startsWith('GET ') && !closed.has(route));
    expect(written.sort()).toEqual([
      'POST /auth/login',
      'POST /auth/logout',
      'POST /auth/password',
      'POST /auth/session',
      'POST /auth/space',
      'PUT /notices/:id/read',
      'PUT /notices/read',
      'PUT /preferences/:key',
    ]);
  });

  it('gives nothing of a case to who may not see them, whatever else they may do', async () => {
    const without = PERMISSION_KEYS.filter((key) => !['casos.ver', 'casos.editar', 'casos.cerrar', 'casos.archivar', 'importar'].includes(key));
    const open = new Set(all.map(({ route }) => route));
    for (const route of await closedTo(withOnly(...without))) open.delete(route);

    expect([...open].filter((route) => /tickets|attachments|export|import|reply|analyze|dashboard/.test(route)).sort()).toEqual([
      // Only numbers.
      'GET /dashboard',
      'GET /dashboard/export/pdf',
    ]);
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
    const guard = new JwtGuard({ verifyAsync } as unknown as JwtService, new Reflector(), { user: { findUnique } } as unknown as TenantPrisma, fakeAudit().service);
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
    expect(verifyAsync.mock.calls).toEqual([['de-ana', { algorithms: ['HS256'] }]]);
  });
});

// docs/multi-tenant.md 10.2. The browser sends the cookie by itself, also when another site makes it send a request.
describe('JwtGuard and the cookie of the session', () => {
  @Controller('demo')
  class DemoController {
    @Member()
    route(): void {}
  }

  const guard = () => jwtGuard({ sub: 2, ver: 0, iat: 100, exp: 200 }, { user: { findUnique: () => Promise.resolve(storedAgent()) } });
  const ask = (headers: Record<string, string>, verb: string) => {
    const context = contextFor(DemoController, 'route', undefined, headers, verb);
    return { context, result: activate(guard(), context) };
  };
  const cookie = sessionCookie('de-ana');
  const web = { 'x-soporte-client': 'web', origin: 'http://servidor:4300', host: 'servidor:4300' };

  it('takes the session from the cookie, and keeps on the request what its token says', async () => {
    const { context, result } = ask({ cookie }, 'GET');

    await expect(result).resolves.toBe(true);
    expect(context.request.user).toEqual(agent);
    expect(context.request.session).toEqual({ sub: 2, ver: 0, iat: 100, exp: 200, token: 'de-ana' });
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('lets a %s with the cookie change something only from the web of this API', async (verb) => {
    const otherSite = new ForbiddenException(OTHER_SITE_MESSAGE);

    await expect(ask({ cookie, ...web }, verb).result).resolves.toBe(true);
    await expect(ask({ cookie, origin: web.origin, host: web.host }, verb).result).rejects.toEqual(otherSite);
    await expect(ask({ cookie, ...web, 'sec-fetch-site': 'cross-site' }, verb).result).rejects.toEqual(otherSite);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(ask({ cookie, ...web, origin: 'https://malo.example.com' }, verb).result).rejects.toEqual(otherSite);
    jest.restoreAllMocks();
  });

  // No page of another site can send this header: the MCP server and the programs go on as before.
  it('asks nothing of that of a request with its token in the header, nor of one that only reads', async () => {
    await expect(ask({ authorization: 'Bearer de-ana', origin: 'https://malo.example.com' }, 'POST').result).resolves.toBe(true);
    await expect(ask({ authorization: 'Bearer de-ana', cookie }, 'DELETE').result).resolves.toBe(true);
    await expect(ask({ cookie, origin: 'https://malo.example.com', host: web.host }, 'GET').result).resolves.toBe(true);
  });

  it('does not take the cookie of another installation', async () => {
    await expect(ask({ cookie: `${sessionCookieName({ JWT_SECRET: 'otro' })}=de-ana` }, 'GET').result).rejects.toEqual(SESSION_OVER);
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
      mustChangePassword: false,
      space: { id: 1, slug: 'espacio-1', name: 'Espacio 1' },
      role: 'AGENT',
      spaceRole: { id: 2, name: 'Agente', systemKey: 'AGENT' },
      permissions: ['casos.ver', 'casos.editar', 'casos.cerrar', 'casos.archivar', 'catalogos.editar', 'importar', 'exportar', 'dashboard.ver'],
      viaSuperadmin: false,
    });
  });
});

describe('@CurrentUser() and @CurrentSession()', () => {
  /** What a decorator gives a route for a request that carries `user` and `session`. */
  const given = (decorator: () => ParameterDecorator, user?: AuthUser, session?: RequestSession): unknown => {
    class Demo {
      route(): void {}
    }
    decorator()(Demo.prototype, 'route', 0);
    const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, Demo, 'route') as Record<string, { factory: (data: unknown, ctx: ExecutionContext) => unknown }>;
    const [{ factory }] = Object.values(args);
    const context = contextFor(Demo, 'route', user);
    context.request.session = session;
    return factory(undefined, context);
  };
  const session = { sub: 2, ver: 0, token: 'de-ana' };

  it('give the route the user and the session JwtGuard put on the request', () => {
    expect(given(CurrentUser, agent, session)).toBe(agent);
    expect(given(CurrentSession, agent, session)).toBe(session);
  });

  // On a public route by mistake, it must not act for nobody.
  it('answer 401 when the request has none', () => {
    for (const decorator of [CurrentUser, CurrentSession]) expect(thrownBy(() => given(decorator))).toEqual(SESSION_OVER);
  });
});

describe('JwtGuard and the role', () => {
  // The token is one of v1, which carried the role, and still says ADMIN: it was signed before an
  // administrator made this person an agent.
  it('takes the role and the permissions from the database, never from the token', async () => {
    const context = contextFor(UsersController, 'create', undefined, { authorization: 'Bearer viejo' });

    await expect(activate(jwtGuard({ sub: 2, role: 'ADMIN', ver: 0 }, { user: { findUnique: () => Promise.resolve(storedAgent()) } }), context)).resolves.toBe(true);

    expect(context.request.user).toEqual(agent);
    expect(await may(context.request.user!, UsersController, 'create')).toBe(false);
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
    const verifyAsync = jest.fn().mockRejectedValue(new Error('jwt expired'));
    const tables = { user: { findUnique: jest.fn() } } as unknown as TenantPrisma;
    const guard = new JwtGuard({ verifyAsync } as unknown as JwtService, new Reflector(), tables, fakeAudit().service);

    await expect(activate(guard, contextFor(UsersController, 'list', undefined, { authorization: 'Bearer vencido' }))).rejects.toEqual(SESSION_OVER);
    await expect(activate(guard, contextFor(UsersController, 'list', undefined, {}))).rejects.toEqual(SESSION_OVER);
  });
});

// docs/multi-tenant.md, phase 3: whoever gave them the password knows it, until they change it.
describe('JwtGuard and the password the console gave', () => {
  @Controller('demo')
  class DemoController {
    @Public()
    open(): void {}

    @NoSpace({ passwordPending: true })
    changePassword(): void {}

    @NoSpace()
    ofTheUser(): void {}

    @Member()
    ofTheSpace(): void {}

    @Superadmin()
    ofTheConsole(): void {}

    forgotten(): void {}
  }

  const ask = (route: string, stored: SessionUser, headers: Record<string, string> = {}) => {
    const context = contextFor(DemoController, route, undefined, { authorization: 'Bearer token', ...headers });
    const guard = jwtGuard({ sub: stored.id, ver: 0 }, { user: { findUnique: () => Promise.resolve(stored) }, space: spaceTable(storedSpace(1), storedSpace(2)) });
    return { context, result: activate(guard, context) };
  };
  const pending = storedAgent({ mustChangePassword: true });
  const severalSpaces = storedAgent({ mustChangePassword: true, memberships: [memberOf(1), memberOf(2)] });
  const raiz = storedUser({ id: 3, isSuperadmin: true, mustChangePassword: true, memberships: [] });

  it.each([
    ['a member of a space', pending],
    ['a member of several, who has not chosen one', severalSpaces],
    ['a superadmin', raiz],
  ])('lets %s only to what changing it takes, and says why with a code', async (_case, stored) => {
    const { context, result } = ask('changePassword', stored);
    await expect(result).resolves.toBe(true);
    expect(context.request.user).toMatchObject({ id: stored.id, mustChangePassword: true });
    await expect(ask('open', stored).result).resolves.toBe(true);

    for (const route of ['ofTheUser', 'ofTheSpace', 'ofTheConsole', 'forgotten']) {
      const refused = ask(route, stored);
      const error = await refused.result.then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toEqual({
        statusCode: 403,
        error: 'Forbidden',
        message: 'Cambia tu contraseña para continuar.',
        code: 'PASSWORD_CHANGE_REQUIRED',
      });
      // Nothing of the request may take them for somebody who is in.
      expect(refused.context.request.user).toBeUndefined();
      expect(refused.context.request[STORE]).toBeUndefined();
    }
  });

  it('answers the 401 of a session that is over before that, and asks nothing of who has a password of their own', async () => {
    await expect(ask('ofTheSpace', { ...pending, tokenVersion: 1 }).result).rejects.toEqual(SESSION_OVER);
    await expect(ask('ofTheSpace', { ...pending, active: false }).result).rejects.toEqual(SESSION_OVER);
    await expect(ask('ofTheSpace', storedAgent()).result).resolves.toBe(true);
  });
});

// What spaces/access.ts decides, as a request finds it.
describe('JwtGuard and the space of the request', () => {
  @Controller('demo')
  class DemoController {
    @Member()
    ofTheSpace(): void {}

    @NoSpace()
    ofTheUser(): void {}

    @Superadmin()
    ofTheConsole(): void {}

    forgotten(): void {}
  }

  /** An installation with the spaces 1 and 2 in use, the 3 suspended and the 4 deleted. */
  const SPACES = [storedSpace(1), storedSpace(2), storedSpace(3, { status: 'SUSPENDED' }), storedSpace(4, { deletedAt: new Date() })];
  const everywhere = SPACES.map((space) => storedMembership('AGENT', { space }));
  const raiz = (overrides: Partial<SessionUser> = {}) => storedUser({ id: 3, username: 'raiz', name: 'Raíz', isSuperadmin: true, memberships: [], ...overrides });

  const setup = (stored: SessionUser, spaces = SPACES) => {
    const audit = fakeAudit();
    const tables = { user: { findUnique: () => Promise.resolve(stored) }, space: spaceTable(...spaces) };
    const guard = jwtGuard({ sub: stored.id, ver: 0, iat: 100 }, tables, audit);
    const ask = (slug?: string, route = 'ofTheSpace', on = guard) => {
      const context = contextFor(DemoController, route, undefined, { authorization: 'Bearer token', ...(slug === undefined ? {} : { 'x-space': slug }) });
      return { context, result: activate(on, context) };
    };
    return { audit, tables, ask };
  };

  // Deactivated in their space while logged in: the same answer as any other session that is over.
  it.each([
    ['no membership', []],
    ['only a deactivated one', [storedMembership('AGENT', { active: false })]],
    ['only one they were taken out of', [storedMembership('AGENT', { removedAt: new Date() })]],
  ])('answers the 401 of a session that is over to a user with %s, whatever they ask for', async (_case, memberships) => {
    const { ask } = setup(storedAgent({ memberships }));

    for (const [slug, route] of [
      [undefined, 'ofTheSpace'],
      ['espacio-1', 'ofTheSpace'],
      [undefined, 'ofTheUser'],
    ]) {
      const { context, result } = ask(slug, route);
      await expect(result).rejects.toEqual(SESSION_OVER);
      expect(context.request.user).toBeUndefined();
      expect(context.request[STORE]).toBeUndefined();
    }
  });

  it('gives the one X-Space names to who is a member of it, with their role there', async () => {
    const { ask } = setup(storedAgent({ memberships: [memberOf(1, 'ADMIN'), memberOf(2)] }));

    for (const [slug, id, role] of [
      ['espacio-1', 1, 'ADMIN'],
      ['espacio-2', 2, 'AGENT'],
    ] as const) {
      const { context, result } = ask(slug);
      await expect(result).resolves.toBe(true);
      expect(context.request.user).toMatchObject({ space: spaceOf(id), role });
      expect(context.request[STORE]).toMatchObject({ spaceId: id, userId: 2 });
    }
  });

  // The same answer, or somebody would learn which spaces there are by asking.
  it('answers one and the same 404 for a space that does not exist, was deleted, is suspended or is of others', async () => {
    const { ask } = setup(storedAgent({ memberships: everywhere.filter(({ space }) => space.id !== 2) }));
    const refused = [];

    for (const slug of ['no-existe', 'espacio-4', 'espacio-3', 'espacio-2', '', 'ESPACIO-1', ' espacio-1', '1', 'espacio-1, espacio-2']) {
      for (const route of ['ofTheSpace', 'ofTheUser']) {
        const { context, result } = ask(slug, route);
        refused.push(
          await result.then(
            () => slug,
            (error: unknown) => error,
          ),
        );
        expect(context.request[STORE]).toBeUndefined();
      }
    }

    expect(refused).toEqual(refused.map(() => new SpaceNotFoundException()));
    expect((refused[0] as SpaceNotFoundException).getResponse()).toEqual((refused.at(-1) as SpaceNotFoundException).getResponse());
  });

  // A v1 token, the MCP server, and the web while there is one space: none of them names it.
  it('needs no name with only one to go in to: the suspended and the deleted ones do not count', async () => {
    const { context, result } = setup(storedAgent({ memberships: everywhere.filter(({ space }) => space.id !== 1) })).ask();

    await expect(result).resolves.toBe(true);
    expect(context.request.user).toMatchObject({ space: spaceOf(2) });
  });

  it('answers 409 without a name to who has several, in a route of a space and in no other', async () => {
    const { ask } = setup(storedAgent({ memberships: everywhere }));

    const { context, result } = ask();
    await expect(result).rejects.toEqual(new SpaceRequiredException());
    expect(context.request[STORE]).toBeUndefined();

    const own = ask(undefined, 'ofTheUser');
    await expect(own.result).resolves.toBe(true);
    expect(own.context.request.user).toEqual({ ...agent, ...NO_SPACE });
    // Nobody may use these, and the guard after this one says so: not that they have to choose a space.
    for (const route of ['ofTheConsole', 'forgotten']) await expect(ask(undefined, route).result).resolves.toBe(true);
  });

  describe('for a superadmin', () => {
    it('is any one that is not deleted, the suspended ones too, with every permission, and says how they came in', async () => {
      const { ask } = setup(raiz());

      for (const id of [1, 2, 3]) {
        const { context, result } = ask(`espacio-${id}`);
        await expect(result).resolves.toBe(true);
        expect(context.request.user).toEqual({ ...superadmin, space: spaceOf(id) });
        expect(context.request[STORE]).toMatchObject({ spaceId: id, userId: 3, superadmin: true, permissions: PERMISSION_KEYS });
      }
      await expect(ask('espacio-4').result).rejects.toEqual(new SpaceNotFoundException());
      await expect(ask('no-existe').result).rejects.toEqual(new SpaceNotFoundException());
    });

    it('is the one of their membership with their own role there', async () => {
      const { context, result } = setup(raiz({ memberships: [memberOf(2)] })).ask('espacio-2');

      await expect(result).resolves.toBe(true);
      expect(context.request.user).toMatchObject({ role: 'AGENT', viaSuperadmin: false, permissions: PERMISSION_KEYS });
    });

    // docs/multi-tenant.md, Q16.
    it('needs no name only when it is the only one of the installation and they are a member of it', async () => {
      const member = raiz({ memberships: [memberOf(1)] });
      const direct = setup(member, [storedSpace(1), storedSpace(4, { deletedAt: new Date() })]).ask();
      await expect(direct.result).resolves.toBe(true);
      expect(direct.context.request.user).toMatchObject({ space: spaceOf(1) });

      await expect(setup(member).ask().result).rejects.toEqual(new SpaceRequiredException());
      await expect(setup(raiz(), [storedSpace(1)]).ask().result).rejects.toEqual(new SpaceRequiredException());
    });
  });

  // "Auditoría de entradas": nobody goes in to a space as a superadmin without a row, not even with a hand-made request.
  describe('in the audit', () => {
    const entered = (id: number, viaSuperadmin: boolean) => ({
      action: 'auth.space_entered',
      details: { viaSuperadmin },
      dedupeKey: `3:${id}:100`,
      spaceId: id,
      detached: true,
    });

    it('has a row the first time the session of a superadmin asks for something of each space, and only then', async () => {
      const { ask, audit } = setup(raiz({ memberships: [memberOf(2)] }));

      for (const slug of ['espacio-1', 'espacio-1', 'espacio-2', 'espacio-1', 'espacio-2']) await ask(slug).result;
      await ask(undefined, 'ofTheUser').result;
      await ask('no-existe').result.catch(() => undefined);

      expect(audit.events).toEqual([entered(1, true), entered(2, false)]);
    });

    // The `dedupeKey` is unique in the table: a process that forgot it writes no second row.
    it('is told again by a process that does not remember it, with the same key', async () => {
      const { ask, audit, tables } = setup(raiz());

      await ask('espacio-1').result;
      await ask('espacio-1', 'ofTheSpace', jwtGuard({ sub: 3, ver: 0, iat: 100 }, tables, audit)).result;

      expect(audit.events).toEqual([entered(1, true), entered(1, true)]);
    });

    // The database may have refused the row of the first request: the session would go on with none.
    it('is told again by the next request when it could not be written, and only then', async () => {
      const { ask, audit } = setup(raiz());

      await ask('espacio-1').result;
      const [, , lost] = audit.recordDetached.mock.calls[0];
      lost!();
      await ask('espacio-1').result;
      await ask('espacio-1').result;

      expect(audit.events).toEqual([entered(1, true), entered(1, true)]);
    });

    it('remembers a bounded number of them', async () => {
      const { audit, tables } = setup(raiz());
      let iat = 0;
      const guard = new JwtGuard(
        { verifyAsync: () => Promise.resolve({ sub: 3, ver: 0, iat }) } as unknown as JwtService,
        new Reflector(),
        tables as unknown as TenantPrisma,
        audit.service,
      );
      const enter = (at: number) => {
        iat = at;
        return activate(guard, contextFor(DemoController, 'ofTheSpace', undefined, { authorization: 'Bearer token', 'x-space': 'espacio-1' }));
      };

      for (let i = 0; i <= MAX_ENTRIES; i++) await enter(i);
      audit.recordDetached.mockClear();
      await enter(MAX_ENTRIES);
      expect(audit.recordDetached).not.toHaveBeenCalled();
      // The oldest made room.
      await enter(0);
      expect(audit.recordDetached).toHaveBeenCalledTimes(1);
    });

    // Everybody else goes in through the login or the selector, which write their own.
    it('has no row for each member', async () => {
      const { ask, audit } = setup(storedAgent());

      await ask().result;

      expect(audit.events).toEqual([]);
    });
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
        { provide: AuditService, useValue: fakeAudit().service },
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

    @NoSpace()
    @Get('session')
    session(): void {}
  }

  const guardOver = (stored: SessionUser): JwtGuard => jwtGuard({ sub: stored.id, ver: 0 }, { user: { findUnique: () => Promise.resolve(stored) } });
  const guard = guardOver(storedAgent({ memberships: [memberOf(4)] }));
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

  it('leaves the space empty for who has not chosen one: what needs a space fails, and is no one of theirs', async () => {
    const context = contextFor(DemoController, 'session', undefined, withToken);

    await inRequest(async () => {
      await expect(guardOver(storedAgent({ memberships: [memberOf(1), memberOf(2)] })).canActivate(context)).resolves.toBe(true);
      expect(spaceContext.getStore()).toMatchObject({ spaceId: null, userId: 2, permissions: [] });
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
    @Member()
    @Get()
    seen(): { space: number; user: number | null | undefined } {
      return { space: currentSpaceId(), user: spaceContext.getStore()?.userId };
    }

    @Member()
    @Post()
    changed(@Body() body: object): { space: number; body: object } {
      return { space: currentSpaceId(), body };
    }

    @Public()
    @Get('publico')
    open(): { store: boolean; spaceId: number | null | undefined } {
      return { store: spaceContext.getStore() !== undefined, spaceId: spaceContext.getStore()?.spaceId };
    }
  }

  beforeAll(async () => {
    // Each token is the id of its user, and each user is in the space of the same number. The 12 is in the 1 and the 2.
    const inOwnSpace = (id: number): SessionUser => storedAgent({ id, memberships: id === 12 ? [memberOf(1), memberOf(2)] : [memberOf(id)] });
    const moduleRef = await Test.createTestingModule({
      controllers: [ContextController],
      providers: [
        { provide: JwtService, useValue: { verifyAsync: (token: string) => Promise.resolve({ sub: Number(token), ver: 0 }) } },
        {
          provide: TenantPrisma,
          useValue: fakeTenantPrisma({ user: { findUnique: ({ where }: { where: { id: number } }) => Promise.resolve(inOwnSpace(where.id)) } }).client,
        },
        { provide: AuditService, useValue: fakeAudit().service },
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

  // Two tabs of the same browser, each in its space: the same cookie, and only the header tells them apart.
  it('runs each request of a user of several spaces in the one it names, and tells them to choose when it names none', async () => {
    const tab = (space?: string) => asWeb(request(app.getHttpServer()).get('/api/contexto'), '12', space);

    const answers = await Promise.all(['espacio-1', 'espacio-2', 'espacio-1'].map((space) => tab(space)));
    expect(answers.map((answer) => answer.body as unknown)).toEqual([1, 2, 1].map((space) => ({ space, user: 12 })));

    const without = await tab();
    expect(without.status).toBe(409);
    expect(without.body).toEqual({ statusCode: 409, error: 'Conflict', code: 'SPACE_REQUIRED', message: 'Elige un espacio para continuar.' });
    const wrong = await tab('espacio-3');
    expect(wrong.status).toBe(404);
    expect(wrong.body).toEqual({ statusCode: 404, error: 'Not Found', code: 'SPACE_NOT_FOUND', message: 'Ese espacio no existe o no tienes acceso a él.' });
  });

  // docs/multi-tenant.md 3.1: the header, and nothing else of the request.
  it('never takes the space from the address, the query, the body or another header', async () => {
    const url = '/api/contexto?space=espacio-2&spaceId=2&o=espacio-2';
    const named = { space: 'espacio-2', spaceId: 2, slug: 'espacio-2' };

    const without = await asWeb(request(app.getHttpServer()).post(url), '12').set('X-Space-Id', '2').set('Referer', 'http://localhost/o/espacio-2/casos').send(named);
    expect(without.status).toBe(409);
    const other = await asWeb(request(app.getHttpServer()).post(url), '12', 'espacio-1').send(named);
    expect(other.body).toEqual({ space: 1, body: named });
  });

  it('refuses the cookie of the session to a request that changes something and is not of the web', async () => {
    const answer = await request(app.getHttpServer()).post('/api/contexto').set('Cookie', sessionCookie('1')).send({});

    expect(answer.status).toBe(403);
    expect(answer.body).toEqual({ statusCode: 403, error: 'Forbidden', message: OTHER_SITE_MESSAGE });
  });

  it('gives a public route a context without a space', async () => {
    const answer = await request(app.getHttpServer()).get('/api/contexto/publico');

    expect(answer.body).toEqual({ store: true, spaceId: null });
  });
});
