import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Auth, passwordPending } from './auth';
import { CLIENT_ID } from './client-id';
import { SPACE_HEADER, WEB_HEADERS } from './headers';
import { SpaceSession, spaceProblem } from './space';
import { TicketEvents } from './ticket-events';
import { Toast } from './toast';

interface ChangeEvent {
  scope: 'tickets' | 'catalogs' | 'settings';
  ticketId: number | null;
  created: { code: string; by: string } | null;
  clientId: string | null;
}

/** One block of a Server-Sent Events stream. `data` is empty when the block has no `data:` line, as in a keep-alive comment. */
export interface SseEvent {
  type: string;
  data: string;
}

/**
 * Parses Server-Sent Events text: blocks separated by a blank line, each with `event:` and
 * `data:` lines. Takes the text that just arrived and the unfinished block the previous call
 * left; returns the complete blocks and what is left for the next call. Line ends are
 * normalised over the joined text, so the result does not depend on where the network cut it.
 */
export function parseSse(chunk: string, pending: string): { events: SseEvent[]; pending: string } {
  const events: SseEvent[] = [];
  let buffer = (pending + chunk).replace(/\r\n/g, '\n');

  let end: number;
  while ((end = buffer.indexOf('\n\n')) >= 0) {
    const block = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);

    let type = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) type = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    events.push({ type, data });
  }
  return { events, pending: buffer };
}

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;

/**
 * Live updates. Keeps a Server-Sent Events stream open to the API and passes on each change made
 * elsewhere in the space (another person, another tab, an assistant through MCP): changes to cases
 * go to TicketEvents, one by one; the rest are signals the screens watch to reload themselves.
 *
 * The API ends the stream when what it was opened with is no longer so: the session, the space, or
 * what the person may do there. It opens again, and the answer to that says how things are now.
 *
 * The stream is read with `fetch` instead of `EventSource` because `EventSource` cannot send
 * headers, and the space of this tab goes in one.
 */
@Injectable({ providedIn: 'root' })
export class Live {
  private readonly auth = inject(Auth);
  private readonly space = inject(SpaceSession);
  private readonly toast = inject(Toast);
  private readonly ticketEvents = inject(TicketEvents);

  /** A catalog changed: users, responsibles, companies, support types, modules or the AI setup. */
  readonly catalogs = signal(0);
  /** App settings (reminders) changed. */
  readonly settings = signal(0);
  /** There is a new alert for who administers the space (see Alerts). The stream says no more of it, and only to them. */
  readonly alerts = signal(0);
  /** The notices of this person changed: one more, fewer, or read elsewhere (see Notices). Only their streams hear of it. */
  readonly notices = signal(0);
  readonly connected = signal(false);

  private abort: AbortController | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryMs = RETRY_MIN_MS;
  private everConnected = false;

  /** Called by the shell while a user is logged in. */
  start(): void {
    this.stop();
    void this.run();
  }

  stop(): void {
    clearTimeout(this.retryTimer);
    this.abort?.abort();
    this.abort = undefined;
    this.connected.set(false);
  }

  private async run(): Promise<void> {
    const controller = new AbortController();
    this.abort = controller;
    try {
      await this.auth.opened();
      const renewals = this.auth.renewals();
      const slug = this.space.slug();
      const response = await fetch('/api/events', {
        credentials: 'same-origin',
        headers: { ...WEB_HEADERS, ...(slug && { [SPACE_HEADER]: slug }), Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const next = await this.refused(response, renewals, slug);
        if (controller.signal.aborted) return;
        this.connected.set(false);
        if (next === 'over') return;
        if (next === 'again') return void this.run();
        throw new Error(`HTTP ${response.status}`);
      }

      this.connected.set(true);
      this.retryMs = RETRY_MIN_MS;
      if (this.everConnected) {
        // The API ends the stream when the role of the person changes: it is read again. Then everything, once, for
        // the changes missed while the stream was down: not before, or a screen would ask for what they may no longer see.
        void this.space
          .refresh()
          .catch(() => undefined)
          .then(() => this.reloadAll());
      }
      this.everConnected = true;

      if ((await this.read(response.body)) === 'again' && !controller.signal.aborted) return void this.run();
    } catch {
      // Network drop, server restart or abort: handled below.
    }

    this.connected.set(false);
    if (controller.signal.aborted) return;
    this.retryTimer = setTimeout(() => void this.run(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }

  /**
   * What follows a stream the API did not open: another try at once (`again`: the session was renewed
   * meanwhile, or the tab did not name its space and does now), one later, or none, with the person on
   * their way to the login, to another space or to change their password.
   */
  private async refused(response: Response, renewals: number, slug: string | null): Promise<'again' | 'later' | 'over'> {
    if (response.status === 401) {
      if (await this.auth.renewed(renewals)) return 'again';
      this.auth.ended();
      return 'over';
    }
    const error = new HttpErrorResponse({ status: response.status, error: await response.json().catch(() => null) });
    if (passwordPending(error)) {
      this.auth.mustChange();
      return 'over';
    }
    const problem = spaceProblem(error);
    if (problem === 'SPACE_NOT_FOUND' && slug) {
      this.space.lost(slug, error);
      return 'over';
    }
    if (problem === 'SPACE_REQUIRED' && (await this.space.name())) return 'again';
    return 'later';
  }

  /** Until the stream ends. `again` when the API ended it for what the person may do there, which changed: it lets them in again at once. */
  private async read(body: ReadableStream<Uint8Array>): Promise<'again' | 'later'> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return 'later';
      const parsed = parseSse(decoder.decode(value, { stream: true }), pending);
      pending = parsed.pending;
      for (const event of parsed.events) {
        if (event.type === 'session') {
          void reader.cancel().catch(() => undefined);
          return 'again';
        }
        if (event.type === 'alerts') this.alerts.update((version) => version + 1);
        if (event.type === 'notices') this.notices.update((version) => version + 1);
        if (event.type !== 'change' || !event.data) continue;
        let change: ChangeEvent;
        try {
          change = JSON.parse(event.data) as ChangeEvent;
        } catch {
          // One unreadable event is skipped; it must not take the whole stream down.
          continue;
        }
        this.handle(change);
      }
    }
  }

  private handle(event: ChangeEvent): void {
    // This tab made the change: Api already announced it with the stored case.
    if (event.clientId === CLIENT_ID) return;

    if (event.scope === 'tickets') {
      this.ticketEvents.outdated(event.ticketId);
      if (event.created) this.toast.ok(`${event.created.by || 'Alguien'} registró el caso ${event.created.code}`);
    } else if (event.scope === 'catalogs') {
      this.catalogs.update((version) => version + 1);
    } else {
      this.settings.update((version) => version + 1);
    }
  }

  private reloadAll(): void {
    this.ticketEvents.outdated(null);
    this.catalogs.update((version) => version + 1);
    this.settings.update((version) => version + 1);
    this.alerts.update((version) => version + 1);
    this.notices.update((version) => version + 1);
  }
}
