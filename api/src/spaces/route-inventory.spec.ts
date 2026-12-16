import { RequestMethod } from '@nestjs/common';
import type { ExecutionContext, Type } from '@nestjs/common';
import { INTERCEPTORS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { isPublicRoute } from '../common/auth';
import { apiControllers } from '../testing';
import { SpaceContextInterceptor } from './space-context.interceptor';

// The routes of the API as the context of the spaces sees them (docs/multi-tenant.md 3.1): which
// ones take files, whose callbacks lose the context (spike S5), and which ones are public, where
// JwtGuard gives no space.

// @nestjs/config is published as ES modules only (see app.module.spec.ts); loading AppModule loads it.
jest.mock('@nestjs/config', () => ({ ConfigModule: { forRoot: () => ({ module: class ConfigModule {} }) } }));

/** One route: its controller, its method, and how a client reaches it (`POST /tickets/:id/attachments`). */
interface Route {
  controller: Type;
  handler: string;
  route: string;
  interceptors: unknown[];
}

/** The paths of a controller or of a method: one, several, or none. */
const paths = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : [typeof value === 'string' ? value : '']);

/** Every route the API mounts, once per path. */
function routes(): Route[] {
  return apiControllers().flatMap((controller) =>
    Object.getOwnPropertyNames(controller.prototype)
      .filter((handler) => handler !== 'constructor')
      .flatMap((handler) => {
        const method = (controller.prototype as Record<string, unknown>)[handler];
        if (typeof method !== 'function' || Reflect.getMetadata(PATH_METADATA, method) === undefined) return [];
        const verb = RequestMethod[Reflect.getMetadata(METHOD_METADATA, method) as RequestMethod];
        const interceptors = (Reflect.getMetadata(INTERCEPTORS_METADATA, method) as unknown[] | undefined) ?? [];
        return paths(Reflect.getMetadata(PATH_METADATA, controller)).flatMap((base) =>
          paths(Reflect.getMetadata(PATH_METADATA, method)).map((path) => ({
            controller,
            handler,
            route: `${verb} /${[base, path].filter(Boolean).join('/')}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1'),
            interceptors,
          })),
        );
      }),
  );
}

/** Whether an interceptor class is the one of multer that FileInterceptor or FilesInterceptor make. */
function isMulter(interceptor: unknown): boolean {
  if (typeof interceptor !== 'function' || interceptor === SpaceContextInterceptor) return false;
  try {
    return 'multer' in new (interceptor as new () => object)();
  } catch {
    return false;
  }
}

describe('the routes that take files', () => {
  const taking = routes().filter((entry) => entry.interceptors.some(isMulter));

  // The callbacks of multer (fileFilter, storage) run where the context of the request was lost, and
  // what the route does after them would run without its space: @Uploads(...) enters it again.
  it('end their interceptors with SpaceContextInterceptor, right after multer, through @Uploads', () => {
    const wrong = taking
      .filter((entry) => {
        const { interceptors } = entry;
        const last = interceptors.length - 1;
        return interceptors[last] !== SpaceContextInterceptor || !isMulter(interceptors[last - 1]) || interceptors.length !== 3;
      })
      .map((entry) => `${entry.route} (${entry.controller.name}.${entry.handler})`);

    expect(wrong).toEqual([]);
  });

  // The search above is only as good as what it finds.
  it('are the four the API has', () => {
    expect(taking.map((entry) => entry.route).sort()).toEqual(['POST /ai/analyze', 'POST /import', 'POST /tickets/:id/attachments', 'PUT /branding/logo'].sort());
  });
});

describe('the public routes', () => {
  /** Whether @Public() marks this route, on itself or on its controller, as JwtGuard reads it. */
  const isPublic = (entry: Route): boolean =>
    isPublicRoute(new Reflector(), {
      getHandler: () => (entry.controller.prototype as Record<string, unknown>)[entry.handler],
      getClass: () => entry.controller,
    } as unknown as ExecutionContext);

  // A public route runs without a space: JwtGuard leaves before it gives one, so a tenant model
  // there throws (fail-closed). Only the branding reads a space, which it names itself with withSpace:
  // the only one in use, for the login screen, and the one whose logo has the hash of the address. A
  // route added to this list is a decision of security: what it reads, and of which space.
  // The logout reads nothing: it takes the cookie out of the browser.
  const READ_GLOBAL_ONLY = ['GET /health', 'POST /auth/login', 'POST /auth/logout'];
  const READ_A_SPACE = ['GET /branding', 'GET /branding/logo'];

  it('are the login, the logout, the health check and the branding of the login screen, and no other', () => {
    const open = routes()
      .filter(isPublic)
      .map((entry) => entry.route)
      .sort();

    expect(open).toEqual([...READ_GLOBAL_ONLY, ...READ_A_SPACE].sort());
  });
});
