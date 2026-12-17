import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { SystemRole } from '@prisma/client';
import type { Request } from 'express';
import type { AuditEventOf } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { SESSION_USER, hasSeveralSpaces, spaceAccess, spaceSummaries } from '../spaces/access';
import type { SessionUser, SpaceAccess, SpaceSummary } from '../spaces/access';
import { fillRequestStore, forUser } from '../spaces/space-context';
import type { RequestSpace, RequestWithStore } from '../spaces/space-context';
import { SpaceNotFoundException, SpaceRequiredException } from '../spaces/space-errors';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedClient } from '../spaces/tenant-prisma';
import { changesSomething, requireOwnSite } from './own-site';
import { PasswordChangeRequiredException } from './password-change';
import type { PermissionKey } from './permissions';
import { credentialOf, sessionCookieName } from './session-cookie';
import { sessionStands, verifiedPayload } from './session-token';
import type { RequestSession, TokenPayload } from './session-token';
import { trustedProxyHops } from './throttle';

/**
 * Who is logged in, as the routes and the web know it: the user, the space they work in and what they
 * may do there (`SpaceAccess`). Without a space, only who they are: they have to choose one.
 */
export interface AuthUser extends SpaceAccess {
  id: number;
  username: string;
  name: string;
  /** May enter any space, with every permission. */
  superadmin: boolean;
  /**
   * The console gave them the password they have: until they change it, their sessions do nothing else
   * (`PasswordChangeRequiredException`).
   */
  mustChangePassword: boolean;
}

type StoredAccount = Pick<SessionUser, 'id' | 'username' | 'name' | 'isSuperadmin' | 'mustChangePassword'>;

/** The user of a session, from the user as stored and where they work (`spaceAccess`). */
export function authUser(user: StoredAccount, access: SpaceAccess): AuthUser {
  const { space, role, spaceRole, permissions, viaSuperadmin } = access;
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    superadmin: user.isSuperadmin,
    mustChangePassword: user.mustChangePassword,
    space,
    role,
    spaceRole,
    permissions,
    viaSuperadmin,
  };
}

/**
 * Who the session of `token` is for, as stored now, or null when the session is over: the user is gone
 * or inactive, their sessions ended since the token was signed (`sessionStands`), or they have no space
 * left to work in (`spaceAccess`). `JwtGuard` asks it of every request, an open stream of events at
 * each heartbeat, and the login of the session it is about to open. Nothing but the id and the version
 * comes from the token: the role and the permissions are the ones of this moment.
 *
 * They work in the space called `slug`, or throws the 404 of a space that is not there for them
 * (`SpaceNotFoundException`); without one, in the only space they need not choose, or in none.
 */
export function sessionUser(prisma: TenantPrisma, token: TokenPayload, slug?: string): Promise<AuthUser | null> {
  return forUser(token.sub, async () => {
    const user = await prisma.user.findUnique({ where: { id: token.sub }, select: SESSION_USER });
    if (!sessionStands(user, token)) return null;
    const access = await spaceAccess(prisma, user, slug);
    return access && authUser(user, access);
  });
}

/** The spaces the user `userId` may choose from (`spaceSummaries`). */
export function userSpaces(prisma: TenantPrisma, userId: number): Promise<SpaceSummary[]> {
  return forUser(userId, async () => {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: SESSION_USER });
    return user ? spaceSummaries(prisma, user) : [];
  });
}

type AuthedRequest = Request & RequestWithStore & { user?: AuthUser; session?: RequestSession };

/** What somebody with a system role reads when theirs does not let them do something. The same text as v1: the tests quote it. */
export const ADMIN_ONLY_MESSAGE = 'Solo un administrador puede hacer esto.';

/**
 * The same for a role the team made, where it is not only an administrator who may: some other role can have the
 * permission. The space is named only where there is more than one.
 */
const NO_PERMISSION_MESSAGE = 'No tienes permiso para hacer esto.';
const NO_PERMISSION_IN_SPACE_MESSAGE = 'No tienes permiso para hacer esto en este espacio.';

/** The same, on a route of the console: the administrator of a space is told who may, not that they are not one. */
export const SUPERADMIN_ONLY_MESSAGE = 'Solo un superadministrador puede hacer esto.';

type RoleKind = { systemKey: SystemRole | null } | null;

/** Whether `role` is one the team made: neither Administrador nor Agente, nor none. */
export const isTeamRole = (role: RoleKind): boolean => role !== null && role.systemKey === null;

/** The 403 of who lacks a permission of the space and has `role` there. The one text of the guard and of what checks again later. */
export async function noPermission(db: Pick<ScopedClient, 'space'>, role: RoleKind): Promise<ForbiddenException> {
  if (!isTeamRole(role)) return new ForbiddenException(ADMIN_ONLY_MESSAGE);
  return new ForbiddenException((await hasSeveralSpaces(db)) ? NO_PERMISSION_IN_SPACE_MESSAGE : NO_PERMISSION_MESSAGE);
}

/** Refuses, with the 403 of the guard, what asks for a permission of `needed` that `user` lacks: for what the decorator of a route cannot say. */
export async function requirePermissions(
  db: Pick<ScopedClient, 'space'>,
  user: Pick<AuthUser, 'permissions' | 'spaceRole'>,
  needed: readonly PermissionKey[],
): Promise<void> {
  if (!needed.every((key) => user.permissions.includes(key))) throw await noPermission(db, user.spaceRole);
}

/**
 * The 401 of a request without a session that stands: no token, one this API did not sign, one
 * expired, or one of sessions the API has ended. The web goes back to the login screen with it.
 */
export const SESSION_OVER_MESSAGE = 'La sesión terminó o no es válida. Vuelve a ingresar.';

/** The 401 of `SESSION_OVER_MESSAGE`. Nest's own says `Unauthorized`. */
export const sessionOver = (): UnauthorizedException => new UnauthorizedException(SESSION_OVER_MESSAGE);

/** Who may use a route (docs/multi-tenant.md 4), as its decorator says. */
export type RouteAccess =
  | { for: 'public' | 'member' | 'spaceAdmin' | 'superadmin' }
  /** `passwordPending`: also for who has to change their password before anything else (`AuthUser.mustChangePassword`). */
  | { for: 'noSpace'; passwordPending: boolean }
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

/**
 * A route for anybody logged in, about the user and not about a space: also while they have not chosen
 * one. With `{ passwordPending: true }`, also while they have to change the password the console gave
 * them: only what that needs, the same list as docs/multi-tenant.md (phase 3).
 */
export const NoSpace = ({ passwordPending = false } = {}) => access({ for: 'noSpace', passwordPending });

/** A route for everybody who works in the space, whatever their role. */
export const Member = () => access({ for: 'member' });

/** A route for who has every one of these permissions in the space. */
export const Permission = (...permissions: [PermissionKey, ...PermissionKey[]]) => access({ for: 'all', permissions });

/** A route for who has at least one of these permissions in the space. */
export const AnyPermission = (...permissions: [PermissionKey, ...PermissionKey[]]) => access({ for: 'any', permissions });

/**
 * A route for the administrators of the space (the system role) and the superadmins. For what none of
 * the 11 permissions covers, and a role the team makes never gives: the logo, the audit and the alerts of
 * the space (docs/multi-tenant.md, Q3).
 */
export const SpaceAdmin = () => access({ for: 'spaceAdmin' });

/** A route for the superadmins: the console. In a space or in none. */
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

/** The session of the request: what its token says, and the token. As `JwtGuard` read it, from the header or from the cookie. */
export const CurrentSession = createParamDecorator((_data: unknown, ctx: ExecutionContext): RequestSession => {
  const session = ctx.switchToHttp().getRequest<AuthedRequest>().session;
  if (!session) throw sessionOver();
  return session;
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
 * The row of the audit that says that `user` went in their space, with the session `session`: for who
 * logs in to it or chooses it, and for a superadmin the first time a session asks for something of it.
 * The one of a superadmin is written once for each session and space, however many times it is
 * recorded: its `dedupeKey` is the one of the first.
 */
export function spaceEntered(user: AuthUser & { space: object }, { iat }: TokenPayload): AuditEventOf<'auth.space_entered'> {
  const details = { viaSuperadmin: user.viaSuperadmin };
  return { action: 'auth.space_entered', details, dedupeKey: user.superadmin ? `${user.id}:${user.space.id}:${iat ?? 0}` : undefined };
}

/** Whether `user` is in a space. */
export const inASpace = (user: AuthUser): user is AuthUser & { space: NonNullable<AuthUser['space']> } => user.space !== null;

/** The routes that work without a space: the ones about the user and the ones of the console. One that says nothing is for nobody, and `PermissionsGuard` says so. */
const worksWithoutSpace = (required: RouteAccess | undefined): boolean => !required || required.for === 'noSpace' || required.for === 'superadmin';

/** The routes of who has to change their password before anything else. The public ones leave before. */
const worksWithPasswordPending = (required: RouteAccess | undefined): boolean => required?.for === 'noSpace' && required.passwordPending;

/** The space a request names in `X-Space`, undefined without the header. An empty one names none that exists. */
function namedSpace(req: Request): string | undefined {
  const named = req.headers['x-space'];
  return Array.isArray(named) ? named.join(', ') : named;
}

/** The entries of superadmins to a space that a process remembers to have recorded (`JwtGuard`). The oldest ones go first: the audit still writes no second row of one. */
export const MAX_ENTRIES = 5000;

/**
 * Global guard: every route needs a valid token from an active user with a space to work in, except
 * @Public() ones. The token comes in `Authorization: Bearer …` or, from a browser, in the cookie of the
 * session (`credentialOf`); one that comes in the cookie lets change something only to the web of this
 * API (`requireOwnSite`). It must also carry the `tokenVersion` the user has now: one signed before the
 * last change of their password is refused, and so is one signed before there were versions. Their
 * role, and whether they are active in the space, are read on each request: changing them ends nothing.
 *
 * Who has to change the password the console gave them gets a 403 (`PasswordChangeRequiredException`) of
 * every route but the ones that takes (`@NoSpace({ passwordPending: true })`).
 *
 * Then it fills the context of the request (docs/multi-tenant.md 3.1) with the user, the space they
 * work in and what they may do there (`sessionUser`). The space is the one `X-Space` names, and nothing
 * else of the request chooses it, or the one that needs no choice; with neither, a route of a space
 * answers 409 (`SpaceRequiredException`). It keeps that store on the request (`req[STORE]`), for
 * `SpaceContextInterceptor`. A public route leaves before, with no space and no store.
 *
 * The first request of each session of a superadmin to each space leaves a row in the audit, however
 * they got there (`spaceEntered`).
 */
@Injectable()
export class JwtGuard implements CanActivate {
  // Read once ConfigModule has loaded the .env files, which it does before any provider is created.
  private readonly cookie = sessionCookieName(process.env);
  private readonly proxies = trustedProxyHops(process.env);

  /** The `dedupeKey` of the entries already recorded, or on their way, the oldest first. */
  private readonly entries = new Set<string>();

  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
    private readonly prisma: TenantPrisma,
    private readonly audit: AuditService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const required = routeAccess(this.reflector, ctx);
    if (required?.for === 'public') return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const credential = credentialOf(req, this.cookie);
    if (!credential) throw sessionOver();
    if (credential.from === 'cookie' && changesSomething(req.method)) requireOwnSite(req, this.proxies);
    const token = await verifiedPayload(this.jwt, credential.token);
    const user = token && (await sessionUser(this.prisma, token, namedSpace(req)));
    if (!user) throw sessionOver();
    // Before the space: they have nothing to choose yet.
    if (user.mustChangePassword && !worksWithPasswordPending(required)) throw new PasswordChangeRequiredException();
    if (!inASpace(user) && !worksWithoutSpace(required)) throw new SpaceRequiredException();

    req.user = user;
    req.session = { ...token, token: credential.token };
    fillRequestStore(req, requestSpace(user));
    if (user.superadmin) this.recordEntry(user, token);
    return true;
  }

  /**
   * Records that a superadmin is in a space, the first time this session is. After the context is filled:
   * the row is of that space. One that could not be written is recorded by the next request.
   */
  private recordEntry(user: AuthUser, token: TokenPayload): void {
    if (!inASpace(user)) return;
    const entry = spaceEntered(user, token);
    const key = entry.dedupeKey!;
    if (this.entries.has(key)) return;
    if (this.entries.size >= MAX_ENTRIES) {
      const [oldest] = this.entries;
      this.entries.delete(oldest);
    }
    this.entries.add(key);
    this.audit.recordDetached(entry, undefined, () => this.entries.delete(key));
  }
}

/** Whether `user` may use a route that asks for `required`. */
function allowed(required: RouteAccess, user: AuthUser): boolean {
  switch (required.for) {
    case 'public':
    case 'noSpace':
      return true;
    case 'member':
      return inASpace(user);
    case 'all':
      return required.permissions.every((key) => user.permissions.includes(key));
    case 'any':
      return required.permissions.some((key) => user.permissions.includes(key));
    case 'spaceAdmin':
      return inASpace(user) && (user.superadmin || user.role === SystemRole.ADMIN);
    case 'superadmin':
      return user.superadmin;
  }
}

/**
 * Who asked for a work that waits for its turn (`Turns`), with their session and what the route asks of
 * them: what `stillAllowed` needs to look at them again when the turn comes.
 */
export interface Asker {
  user: AuthUser;
  session: TokenPayload;
  required: RouteAccess;
  /** Whether they closed the connection, or nginx did for them: nobody waits for the answer. */
  left: () => boolean;
}

const reflector = new Reflector();

/** The `Asker` of the request: what its route asks comes from the decorator of the route, so it is never written twice. */
export const Asking = createParamDecorator((_data: unknown, ctx: ExecutionContext): Asker => {
  const { user, session, socket } = ctx.switchToHttp().getRequest<AuthedRequest>();
  const required = routeAccess(reflector, ctx);
  if (!user || !session || !required) throw sessionOver();
  return { user, session, required, left: () => socket.destroyed };
});

/**
 * What the two guards checked when the request came, checked again now, with their same answers: 401 to a
 * session that is over, 404 to who is no longer in the space or to a suspended one, 403 to who lost what
 * the route asks. Answers who they are now: their role may have changed. Not inside `tenantTransaction`.
 */
export async function stillAllowed(prisma: TenantPrisma, { user, session, required }: Asker): Promise<AuthUser> {
  const now = await sessionUser(prisma, session, user.space?.slug);
  if (!now) throw sessionOver();
  if (now.mustChangePassword) throw new PasswordChangeRequiredException();
  // Another space may have taken the slug of theirs meanwhile.
  if (now.space?.id !== user.space?.id) throw new SpaceNotFoundException();
  if (!allowed(required, now)) throw await noPermission(prisma, now.spaceRole);
  return now;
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

  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: TenantPrisma,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const required = routeAccess(this.reflector, ctx);
    if (required?.for === 'public') return true;
    const user = ctx.switchToHttp().getRequest<AuthedRequest>().user;
    if (!user) throw sessionOver();
    if (!required) {
      this.logger.error(
        `${ctx.getClass().name}.${ctx.getHandler().name} no dice quién puede usarla, y se rechaza a todos: le falta un decorador de acceso (common/auth.ts).`,
      );
    }
    if (required && allowed(required, user)) return true;
    throw required?.for === 'superadmin' ? new ForbiddenException(SUPERADMIN_ONLY_MESSAGE) : await noPermission(this.prisma, user.spaceRole);
  }
}
