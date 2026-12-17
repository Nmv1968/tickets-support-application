import { HttpClient } from '@angular/common/http';
import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import type { Subscription } from 'rxjs';
import { answer } from './api';
import type { Ticket } from './api';
import { Auth } from './auth';
import { Live } from './live';
import { Latest } from './loading';
import { TicketEvents } from './ticket-events';

/** A case somebody else made the person of the session a responsible of, as the API says it (api/src/notices). */
export interface Notice {
  id: number;
  createdAt: string;
  /** Null while it is new. */
  readAt: string | null;
  /** The name of who assigned it; null when that user is no longer there. */
  actor: string | null;
  /** The case, as a row of the list of cases. */
  ticket: Ticket;
}

export interface NoticeList {
  /** The latest ones, of the last 30 days, the newest first. */
  items: Notice[];
  /** How many are unread, also the ones that are not in `items`. */
  unread: number;
}

/**
 * The cases somebody else assigned to the person of the session, through the responsible linked to
 * their user (Configuración > Responsables): in the bell. Each one is new until it is read, which
 * the server keeps. Asked for again when the stream says they changed (see Live) and when the window
 * gets the focus back, as the alerts are, and shortly after the case of one changes: archived,
 * deleted or taken from the person, it is no longer theirs to see, and the server leaves it out.
 */
@Injectable({ providedIn: 'root' })
export class Notices {
  private readonly http = inject(HttpClient);
  private readonly auth = inject(Auth);
  private readonly ticketEvents = inject(TicketEvents);
  private readonly data = signal<NoticeList | null>(null);
  readonly items = computed(() => this.data()?.items ?? []);
  readonly unread = computed(() => this.data()?.unread ?? 0);
  /** They are of the cases: nothing is asked for who may not see them. */
  private readonly allowed = computed(() => this.auth.can('casos.ver'));

  private readonly turns = new Latest();
  /** The frame that shows them is on screen. */
  private started = false;
  private readonly onFocus = (): void => void this.refresh();
  private soon: ReturnType<typeof setTimeout> | undefined;
  private changes: Subscription | undefined;

  constructor() {
    const live = inject(Live);
    // There is one more or one fewer, or the person may see the cases from now on, or no longer may.
    effect(() => {
      live.notices();
      this.allowed();
      if (this.started) untracked(() => void this.refresh());
    });
  }

  /** Called by the shell while a user is logged in. */
  start(): void {
    this.started = true;
    void this.refresh();
    window.addEventListener('focus', this.onFocus);
    // Only a change to the case of a notice can take it away. One that does not say its case (an
    // import, the stream back after a cut) may be of any of them.
    this.changes = this.ticketEvents.events.subscribe((event) => {
      const id = event.kind === 'saved' ? event.ticket.id : event.id;
      if (id === null || this.items().some(({ ticket }) => ticket.id === id)) this.refreshSoon();
    });
  }

  stop(): void {
    this.started = false;
    clearTimeout(this.soon);
    this.changes?.unsubscribe();
    window.removeEventListener('focus', this.onFocus);
    this.turns.end();
    this.data.set(null);
  }

  async refresh(): Promise<void> {
    const turn = this.turns.next();
    if (!this.allowed()) return this.data.set(null);
    try {
      this.data.set(await answer(this.http.get<NoticeList>('/api/notices'), turn.signal));
    } catch {
      // Keeps what it had; the next refresh tries again.
    }
  }

  /** After changes to the cases of the notices: one refresh shortly after the last one, as Reminders does. */
  private refreshSoon(): void {
    clearTimeout(this.soon);
    this.soon = setTimeout(() => void this.refresh(), 800);
  }

  /** Every one up to `id`, the newest on screen, is read. One that came since is still new. */
  markRead(id: number): Promise<void> {
    return this.mark('/api/notices/read', { id });
  }

  /** The one the person opened is read. */
  markOne(id: number): Promise<void> {
    return this.mark(`/api/notices/${id}/read`, {});
  }

  private async mark(url: string, body: object): Promise<void> {
    const read = await answer(this.http.put<NoticeList>(url, body));
    // Over any answer on its way, which may have been taken before this. Nothing once the shell is gone.
    this.turns.end();
    if (this.started) this.data.set(read);
  }
}
