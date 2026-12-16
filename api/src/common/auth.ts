import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { SystemRole } from '@prisma/client';
import type { Request } from 'express';
import { SESSION_USER, spaceAccess } from '../spaces/access';
import type { SpaceAccess } from '../spaces/access';
import { fillRequestStore, forUser } from '../spaces/space-context';
import type { RequestSpace, RequestWithStore } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { PermissionKey } from './permissions';
import { sessionStands, verifiedPayload } from './session-token';
import type { TokenPayload } from './session-token';

/**
 * Who is logged in, as the routes and the web know it: the user, the space they work in and what they
 * may do there (`SpaceAccess`).
 */
export interface AuthUser extends SpaceAccess {
  id: number;
  username: string;
  name: string;
  /** May enter any space, with every permission. */
  superadmin: boolean;
}

/** The user of a session, from the user as stored and where they work (`spaceAccess`). */
export function authUser(user: { id: number; username: string; name: string; isSuperadmin: boolean }, access: SpaceAccess): AuthUser {
  const { space, role, spaceRole, permissions, viaSuperadmin } = access;
  return { id: user.id, username: user.username, name: user.name, superadmin: user.isSuperadmin, space, role, spaceRole, permissions, viaSuperadmin };
}

/**
 * Who the session of `token` is for, as stored now, or null when the session is over: the user is gone
 * or inactive, their sessions ended since the token was signed (`sessionStands`), or they have no space
 * left to work in (`spaceAccess`). `JwtGuard` asks it of every request, an open stream of events at
 * each heartbeat, and the login of the session it is about to open. Nothing but the id and the version comes from the token: the role and the
 * permissions are the ones of this moment.
 */
export function sessionUser(prisma: TenantPrisma, token: TokenPayload): Promise<AuthUser | null> {
  return forUser(token.sub, async () => {
    const user = await prisma.user.findUnique({ where: { id: token.sub }, select: SESSION_USER });
    if (!sessionStands(user, token)) return null;
    const access = await spaceAccess(prisma, user);
    return access && authUser(user, access);
  });
}

type AuthedRequest = Request & RequestWithStore & { user?: AuthUser };

/** What somebody without the permission of a route reads. The same text as v1: the MCP guide and the tests quote it. */
export const ADMIN_ONLY_MESSAGE = 'Solo un administrador puede hacer esto.';

/**
 * The 401 of a request without a session that stands: no token, one this API did not sign, one
 * expired, or one of sessions the API has ended. The web goes back to the login screen with it.
 */
export const SESSION_OVER_MESSAGE = 'La sesión terminó o no es válida. Vuelve a ingresar.';

/** The 401 of `SESSION_OVER_MESSAGE`. Nest's own says `Unauthorized`. */
export const sessionOver = (): UnauthorizedException => new UnauthorizedException(SESSION_OVER_MESSAGE);

/** Who may use a route (docs/multi-tenant.md 4), as its decorator says. */
export type RouteAccess =
  | { for: 'public' | 'noSpace' | 'member' | 'spaceAdmin' | 'superadmin' }
  /** `all` the permissions, or `any` of them. */
  | { for: 'all' | 'any'; permissions: readonly PermissionKey[] };

const ROUTE_ACCESS = 'routeAccess';

/**
 * The decorator of a route, or of a whole controller, that says who may use it. The one of a route
 * wins over the one of its controller. Two on the same one throw as the API loads: only one would
 * count, and the other would read as a check that is not there.
 */
function access(requirement: RouteAccess): MethodDecorator & ClassDecorator {
  return (target: object, _key?: string | symbol, descriptor?: PropertyDescriptor) => {
    const route = (descriptor?.value as object | undefined) ?? target;
    if (Reflect.hasOwnMetadata(ROUTE_ACCESS, route)) {
      throw new Error(`${(route as { name?: string }).name} dice dos veces quién puede usarla. Deja un solo decorador de acceso (common/auth.ts).`);
    }
    Reflect.defineMetadata(ROUTE_ACCESS, requirement, route);
  };
}

/** A route that does not need a login token. It gets no space either: one that reads a team's data names it (`withSpace`). */
export const Public = () => access({ for: 'public' });

/** A route for anybody logged in, about the user and not about a space. */
export const NoSpace = () => access({ for: 'noSpace' });

/** A route for everybody who works in the space, whatever their role. */
export const Member = () => access({ for: 'member' });

/** A route for who has every one of these permissions in the space. */
export const Permission = (...permissions: [PermissionKey, ...PermissionKey[]]) => access({ for: 'all', permissions });

/** A route for who has at least one of these permissions in the space. */
export const AnyPermission = (...permissions: [PermissionKey, ...PermissionKey[]]) => access({ for: 'any', permissions });

/**
 * A route for the administrators of the space (the system role) and the superadmins. For what none of
 * the 11 permissions covers, and a role the team makes never gives: the logo (docs/multi-tenant.md, Q3).
 */
export const SpaceAdmin = () => access({ for: 'spaceAdmin' });

/** A route for the superadmins: the console. */
export const Superadmin = () => access({ for: 'superadmin' });

/** What the route of `ctx` says of who may use it, on itself or on its controller; undefined when neither says anything. */
export function routeAccess(reflector: Reflector, ctx: ExecutionContext): RouteAccess | undefined {
  return reflector.getAllAndOverride<RouteAccess | undefined>(ROUTE_ACCESS, [ctx.getHandler(), ctx.getClass()]);
}

/** Whether the route of `ctx` is marked @Public(), on itself or on its controller. */
export const isPublicRoute = (reflector: Reflector, ctx: ExecutionContext): boolean => routeAccess(reflector, ctx)?.for === 'public';

export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthUser => {
  const user = ctx.switchToHttp().getRequest<AuthedRequest>().user;
  if (!user) throw sessionOver();
  return user;
});

/** What the context of a request of `user` says (`fillRequestStore`): where they work, what they may do there, and who they are for the audit. */
export const requestSpace = (user: AuthUser): RequestSpace => ({
  spaceId: user.space?.id ?? null,
  userId: user.id,
  superadmin: user.superadmin,
  permissions: user.permissions,
  actor: { id: user.id, username: user.username, asSuperadmin: user.viaSuperadmin },
});

/**
 * Global guard: every route needs a valid token from an active user with a space to work in, except
 * @Public() ones. The token must also carry the `tokenVersion` the user has now: one signed before the
 * last change of their password, role or active state is refused, and so is one signed before there
 * were versions.
 *
 * Then it fills the context of the request (docs/multi-tenant.md 3.1) with the user, the space they
 * work in and what they may do there (`sessionUser`). It keeps that store on the request
 * (`req[STORE]`), for `SpaceContextInterceptor`. A public route leaves before, with no space and no
 * store.
 */
@Injectable()
export class JwtGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
    private readonly prisma: TenantPrisma,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (isPublicRoute(this.reflector, ctx)) return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const token = await verifiedPayload(this.jwt, req.headers.authorization);
    const user = token && (await sessionUser(this.prisma, token));
    if (!user) throw sessionOver();

    req.user = user;
    fillRequestStore(req, requestSpace(user));
    return true;
  }
}

/** Whether `user` may use a route that asks for `required`. */
function allowed(required: RouteAccess, user: AuthUser): boolean {
  switch (required.for) {
    case 'public':
    case 'noSpace':
      return true;
    case 'member':
      // A superadmin without a space is one of an installation that has no default one: what the
      // route needs of it fails by itself, and the log says why (`currentSpaceId`).
      return user.space !== null || user.superadmin;
    case 'all':
      return required.permissions.every((key) => user.permissions.includes(key));
    case 'any':
      return required.permissions.some((key) => user.permissions.includes(key));
    case 'spaceAdmin':
      return user.superadmin || user.role === SystemRole.ADMIN;
    case 'superadmin':
      return user.superadmin;
  }
}

/**
 * Global guard after `JwtGuard`: each route is for who its decorator says (`Permission`, `Member`...),
 * and the others get a 403. A route that says nothing is for nobody, superadmins included: the
 * inventory of common/auth.spec.ts finds it before it ships. It reads the user `JwtGuard` loaded from
 * the database for this request, so the permissions are the ones of now, with what each implies.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  private readonly logger = new Logger(PermissionsGuard.name);

  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const required = routeAccess(this.reflector, ctx);
    if (required?.for === 'public') return true;
    const user = ctx.switchToHttp().getRequest<AuthedRequest>().user;
    if (!user) throw sessionOver();
    if (!required) {
      this.logger.error(
        `${ctx.getClass().name}.${ctx.getHandler().name} no dice quién puede usarla, y se rechaza a todos: le falta un decorador de acceso (common/auth.ts).`,
      );
    }
    if (!required || !allowed(required, user)) throw new ForbiddenException(ADMIN_ONLY_MESSAGE);
    return true;
  }
}
