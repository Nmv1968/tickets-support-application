import { Injectable } from '@nestjs/common';
import type { BeforeApplicationShutdown } from '@nestjs/common';
import { BehaviorSubject, Subject, filter, take } from 'rxjs';

/** Something changed on the server. Open browsers use it to refresh what they show: this is what a stream sends them. */
export interface ChangeEvent {
  /** What kind of data changed: cases, the catalogs behind the selects, or app settings. */
  scope: 'tickets' | 'catalogs' | 'settings';
  /** The case that changed, when the change was on a single case. */
  ticketId: number | null;
  /** Set only when a case was created, for the "X registró SOP-00012" notice. */
  created: { code: string; by: string } | null;
  /** Browser tab that made the change (header `X-Client-Id`). That tab already shows it and skips the event. */
  clientId: string | null;
}

/**
 * A change and the space it was made in: the one of the request that made it, taken as the request came
 * in. The space stays on the server: a stream is of one space, and sends only the events of that one.
 */
export interface SpaceEvent {
  spaceId: number;
  event: ChangeEvent;
}

/** A user in a space: what their membership of it was about. */
export interface MembershipEvent {
  userId: number;
  spaceId: number;
}

/** An alert was stored (docs/multi-tenant.md 10.9): of a space, or of none. Nothing of it is here. */
export interface AlertNotice {
  spaceId: number | null;
}

/** The notices of the bell of one person, in one space, changed (src/notices/): one more, fewer, or read. Nothing of them is here. */
export interface NoticeEvent {
  spaceId: number;
  userId: number;
}

/** A role of a space whose permissions, or whose name, changed. */
export interface RoleEvent {
  roleId: number;
  spaceId: number;
}

/**
 * In-memory fan-out to the open streams of events (`EventsController`): the changes, for the browsers
 * of their space; the alerts, for who may read them; a change of the notices of a person, for that person;
 * what makes a stream end or open again, for the streams it is about (the end of the sessions of a user, a
 * change of what they may do in a space, the end of a space); and the end of the API, for all of them. One
 * API instance, no broker.
 *
 * Whoever writes what one of these methods is about calls it once the write is committed, never inside
 * its transaction: a stream that hears of it reads the database again.
 */
@Injectable()
export class EventsService implements BeforeApplicationShutdown {
  private readonly changes = new Subject<SpaceEvent>();
  readonly changes$ = this.changes.asObservable();

  private readonly ended = new Subject<number>();
  /** The ids of the users whose sessions the API has just ended. */
  readonly sessionsEnded$ = this.ended.asObservable();

  private readonly membershipsChanged = new Subject<MembershipEvent>();
  readonly membershipChanged$ = this.membershipsChanged.asObservable();

  private readonly membershipsEnded = new Subject<MembershipEvent>();
  readonly membershipEnded$ = this.membershipsEnded.asObservable();

  private readonly roles = new Subject<RoleEvent>();
  readonly rolesChanged$ = this.roles.asObservable();

  private readonly closed = new Subject<number>();
  /** The ids of the spaces that have just closed. */
  readonly spaceClosed$ = this.closed.asObservable();

  private readonly alerts = new Subject<AlertNotice>();
  readonly alerts$ = this.alerts.asObservable();

  private readonly notices = new Subject<NoticeEvent>();
  readonly notices$ = this.notices.asObservable();

  private readonly stopping = new BehaviorSubject(false);
  /**
   * Emits once, when the API starts to close, and at once to whoever subscribes after that: the
   * streams end, as the server waits for every answer in progress before it closes and a stream
   * never finishes by itself. The browsers open them again, on the API that starts next.
   */
  readonly closing$ = this.stopping.pipe(filter(Boolean), take(1));

  /** Nest calls it as the application closes (a stop signal, `app.close()`), before the server stops taking requests. */
  beforeApplicationShutdown(): void {
    this.stopping.next(true);
  }

  /** A change made in a space. The one caller is `ChangeEventsInterceptor`. */
  emit(event: SpaceEvent): void {
    this.changes.next(event);
  }

  /**
   * Called by every write of `END_SESSIONS`, once it is committed: the streams open with the
   * sessions of that user end at once, as each of their other requests is refused from then on.
   */
  sessionsEnded(userId: number): void {
    this.ended.next(userId);
  }

  /**
   * A user goes on in a space with something else to do there: another role, or a membership opened
   * again. Without `END_SESSIONS`: each request reads the role anew, and only an open stream has to be
   * told.
   */
  membershipChanged(membership: MembershipEvent): void {
    this.membershipsChanged.next(membership);
  }

  /** A user is out of a space: their membership was deactivated or ended. Their sessions go on, in the other spaces they are in. */
  membershipEnded(membership: MembershipEvent): void {
    this.membershipsEnded.next(membership);
  }

  /** A role of a space lets do something else than before, to everybody who has it. */
  rolesChanged(role: RoleEvent): void {
    this.roles.next(role);
  }

  /** A space is closed for its members: it was suspended or deleted. */
  spaceClosed(spaceId: number): void {
    this.closed.next(spaceId);
  }

  /** There is an alert more. The one caller is `AlertService`. */
  alertAdded(spaceId: number | null): void {
    this.alerts.next({ spaceId });
  }

  /**
   * What the bell of `userId` shows in the space changed: somebody else made them a responsible of a case, an
   * edit took them off one whose notice they had not read, or the case of one of their notices was archived,
   * brought back or deleted; or the responsible they were stopped being them, and with it the notices of its
   * cases they had not read went; or they marked some read, in this tab or in another one. Their streams say
   * only that: the browser asks again. The callers are `TicketsService`, once for each person,
   * `AssigneesService`, for the user of that responsible, and `NoticesService`, for who marked them.
   */
  noticesChanged(notice: NoticeEvent): void {
    this.notices.next(notice);
  }
}
