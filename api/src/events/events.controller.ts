import { Controller, Logger, Req, Sse, UseFilters } from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import type { Request } from 'express';
import { SystemRole } from '@prisma/client';
import { EMPTY, NEVER, defer, exhaustMap, filter, finalize, map, merge, switchMap, takeUntil, takeWhile, timer } from 'rxjs';
import type { Observable } from 'rxjs';
import { CurrentSession, CurrentUser, Member, sessionUser } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { RetryAfterFilter } from '../common/retry-after';
import type { RequestSession, TokenPayload } from '../common/session-token';
import { currentSpaceId } from '../spaces/current-space';
import { requireStore } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { SpaceNotFoundException } from '../spaces/space-errors';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { EventsService } from './events.service';
import type { ChangeEvent, MembershipEvent, SpaceEvent } from './events.service';
import { DEFAULT_MAX_STREAMS, OpenStreams, maxStreamsValue } from './open-streams';

export const HEARTBEAT_MS = 25_000;

/** The longest a timer of Node waits: given more, it fires at once (about 24.8 days). */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

const PING: MessageEvent = { type: 'ping', data: '' };

/**
 * What the user may do in the space is not what it was when the stream opened. The last message of its
 * stream: the browser asks again who is logged in, and opens another one, which JwtGuard fills anew.
 */
const SESSION: MessageEvent = { type: 'session', data: '' };

/** There is an alert more of the space: the browser asks for them again. It says nothing else. */
const ALERTS: MessageEvent = { type: 'alerts', data: '' };

/**
 * The notices of the user of the stream changed (`EventsService.noticesChanged`): one more, fewer, or read. The
 * browser asks for them again (`GET /api/notices`). It says nothing else either.
 */
const NOTICES: MessageEvent = { type: 'notices', data: '' };

/** A change as a stream sends it: what the browsers read. Its space (`SpaceEvent`) is not in it: only the server uses it. */
function changeMessage({ scope, ticketId, created, clientId }: ChangeEvent): MessageEvent {
  return { type: 'change', data: { scope, ticketId, created, clientId } };
}

/**
 * Who a stream is for, as the context of its request said when it opened (docs/multi-tenant.md 3.1):
 * its space, its user and what that user may do there, with which role. A copy, taken once: what the
 * stream does later (a heartbeat, a change made by another request) runs outside its request, and never
 * reads the context. A stream never goes on with a copy that is no longer true: it ends, and the next
 * one takes its own.
 */
interface StreamViewer extends Pick<SpaceStore, 'permissions'> {
  spaceId: number;
  userId: number;
  /** Null for a superadmin who is not a member: no role of the space changes what they may do. */
  roleId: number | null;
  /** They may read the alerts of the space (`@SpaceAdmin()`). */
  administrator: boolean;
}

/** The `StreamViewer` of the request in progress. Throws outside one: JwtGuard fills it before any stream opens. */
function streamViewer(user: AuthUser): StreamViewer {
  const { permissions } = requireStore('El flujo de eventos');
  return {
    spaceId: currentSpaceId(),
    userId: user.id,
    roleId: user.spaceRole?.id ?? null,
    administrator: user.superadmin || user.role === SystemRole.ADMIN,
    permissions: [...permissions],
  };
}

/** Whether a stream passes on a change: only the ones of its space and, if it is of a case, only to who may see the cases. */
function sees({ spaceId, permissions }: StreamViewer, change: SpaceEvent): boolean {
  return change.spaceId === spaceId && (change.event.scope !== 'tickets' || permissions.includes('casos.ver'));
}

/** Whether the user, read again, may do in the space what they could when the stream opened. */
function unchanged({ roleId, permissions }: StreamViewer, now: AuthUser): boolean {
  return (now.spaceRole?.id ?? null) === roleId && now.permissions.length === permissions.length && now.permissions.every((key) => permissions.includes(key));
}

/** Emits once, when the clock reaches `time` (milliseconds since 1970), however far ahead it is. */
function at(time: number): Observable<unknown> {
  return defer(() => {
    const left = time - Date.now();
    return left > LONGEST_TIMER_MS ? timer(LONGEST_TIMER_MS).pipe(switchMap(() => at(time))) : timer(Math.max(left, 0));
  });
}

@Controller('events')
@UseFilters(RetryAfterFilter)
export class EventsController {
  private readonly logger = new Logger(EventsController.name);
  private readonly open = new OpenStreams(maxStreamsValue(process.env) ?? DEFAULT_MAX_STREAMS);

  constructor(
    private readonly events: EventsService,
    private readonly prisma: TenantPrisma,
  ) {}

  /**
   * Server-Sent Events stream of the changes of the space. The browser keeps it open and refreshes its
   * lists when something arrives, so a case registered from another screen or by an assistant through
   * MCP shows up without reloading. Needs a session and a space like every other route of a team, and
   * passes on only what its user may see there (`sees`); who administers the space hears of its alerts
   * too, and who may see the cases, of the notices for them. The periodic `ping` keeps proxies from closing
   * an idle connection. One user has a number of them at most (`OpenStreams`): 429 to one more.
   *
   * JwtGuard looks at the token and the space only when the stream opens, so the stream itself ends
   * with them. At once when the API ends the sessions of the user, takes them out of the space or closes
   * it (`EventsService`), and when the token expires. With a last `session` message when what the user
   * may do in the space changes: another role, or other permissions in the one they have. And at a
   * heartbeat that finds any of that by itself, as after a change made straight in the database; the
   * first one comes as the stream opens, for what changed since JwtGuard looked. The browser opens it
   * again, and JwtGuard answers: 401 to a session that is over, 404 to a space that is not there for
   * them any more. Every stream ends too when the API closes (`EventsService.closing$`): the server
   * could not close while one is open.
   */
  @Member()
  @Sse()
  stream(@CurrentUser() user: AuthUser, @CurrentSession() token: RequestSession, @Req() { socket }: Request): Observable<MessageEvent> {
    // Taken as the stream opens, never inside the pipes below.
    const viewer = streamViewer(user);
    const itsOwn = ({ userId, spaceId }: MembershipEvent): boolean => userId === viewer.userId && spaceId === viewer.spaceId;

    const ended = merge(
      this.events.sessionsEnded$.pipe(filter((userId) => userId === viewer.userId)),
      this.events.membershipEnded$.pipe(filter(itsOwn)),
      this.events.spaceClosed$.pipe(filter((spaceId) => spaceId === viewer.spaceId)),
      token.exp === undefined ? NEVER : at(token.exp * 1000),
      this.events.closing$,
    );
    const changes = this.events.changes$.pipe(
      filter((change) => sees(viewer, change)),
      map(({ event }) => changeMessage(event)),
    );
    const alerts = this.events.alerts$.pipe(
      filter(({ spaceId }) => viewer.administrator && spaceId === viewer.spaceId),
      map(() => ALERTS),
    );
    const notices = this.events.notices$.pipe(
      filter((notice) => itsOwn(notice) && viewer.permissions.includes('casos.ver')),
      map(() => NOTICES),
    );
    const another = merge(
      this.events.membershipChanged$.pipe(filter(itsOwn)),
      this.events.rolesChanged$.pipe(filter(({ roleId, spaceId }) => roleId === viewer.roleId && spaceId === viewer.spaceId)),
    ).pipe(map(() => SESSION));
    // The first at once, with the stream already listening: what was told after JwtGuard read and before
    // there was a stream to hear it, the database says. A check still waiting for the database when the
    // next one is due: that one is skipped.
    const heartbeat = timer(0, HEARTBEAT_MS).pipe(exhaustMap(() => this.check(token, user, viewer)));
    const messages = merge(changes, alerts, notices, another, heartbeat).pipe(
      takeWhile((message): message is MessageEvent => message !== null),
      takeWhile((message) => message !== SESSION, true),
      takeUntil(ended),
    );
    // Counted from the moment Nest reads it until it ends, whoever ends it: the API or the browser. One
    // whose browser left while JwtGuard was still reading is over before it starts: Nest, which listens
    // for the connection to close only from now on, would never hear of it.
    return defer(() => (socket.destroyed ? EMPTY : messages.pipe(finalize(this.open.claim(viewer.userId)))));
  }

  /**
   * What a heartbeat says: a ping while JwtGuard would let the session of the token in, to the space of
   * the stream and to do there the same; `SESSION` when it is no longer the same; null when it would not
   * let it in. The same question, with the same query (`sessionUser`). It names the space, whether the
   * request of the stream did or not: the one that needed no choice then may need one now. A timer runs
   * it, outside the request.
   */
  private async check(token: TokenPayload, { space }: AuthUser, viewer: StreamViewer): Promise<MessageEvent | null> {
    try {
      const user = await sessionUser(this.prisma, token, space?.slug);
      if (user?.space?.id !== viewer.spaceId) return null;
      return unchanged(viewer, user) ? PING : SESSION;
    } catch (error) {
      if (error instanceof SpaceNotFoundException) return null;
      // Unknown is not standing: the stream ends, and opening it again goes through JwtGuard.
      this.logger.warn(`No se pudo comprobar la sesión de un flujo de eventos, que se cierra: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
}
