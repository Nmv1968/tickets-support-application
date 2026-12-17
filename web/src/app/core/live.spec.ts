import { TestBed } from '@angular/core/testing';
import { nextTask } from '../testing/screen';
import { CHANGE_FIRST, GONE, REQUIRED } from '../testing/spaces';
import { Auth } from './auth';
import { CLIENT_ID } from './client-id';
import { Live, parseSse } from './live';
import type { SseEvent } from './live';
import { SpaceSession } from './space';
import { TicketEvents } from './ticket-events';
import type { TicketEvent } from './ticket-events';
import { Toast } from './toast';

const CASE_7 = '{"scope":"tickets","ticketId":7,"created":null,"clientId":"abc"}';
const CASE_8 = '{"scope":"tickets","ticketId":8,"created":{"code":"SOP-00008","by":"Ana"},"clientId":null}';

// Messages as the API writes them (NestJS): `event`, `id` and `data` lines, then a blank line.
const change = (id: number, data: string): string => `event: change\nid: ${id}\ndata: ${data}\n\n`;
const ping = (id: number): string => `event: ping\nid: ${id}\ndata: \n\n`;
/** A message with nothing but its type, as the alerts and the notices come. */
const bare = (type: string, id: number): string => `event: ${type}\nid: ${id}\ndata: \n\n`;

const SESSION = 'event: session\nid: 9\ndata: \n\n';

/** The session and the space of a tab, as Live asks for them. */
interface Tab {
  auth: { opened: jasmine.Spy; renewals: () => number; renewed: jasmine.Spy<(before: number) => Promise<boolean>>; ended: jasmine.Spy; mustChange: jasmine.Spy };
  space: { slug: () => string | null; refresh: jasmine.Spy; lost: jasmine.Spy; name: jasmine.Spy<() => Promise<boolean>> };
}

/** Live in a tab of its own. `slug`: what names its space, when there is more than one. */
function liveIn(slug: string | null): Tab & { live: Live } {
  const auth: Tab['auth'] = {
    opened: jasmine.createSpy('opened').and.returnValue(null),
    renewals: () => 3,
    renewed: jasmine.createSpy<(before: number) => Promise<boolean>>('renewed').and.resolveTo(false),
    ended: jasmine.createSpy('ended'),
    mustChange: jasmine.createSpy('mustChange'),
  };
  const space: Tab['space'] = {
    slug: () => slug,
    refresh: jasmine.createSpy('refresh').and.resolveTo(),
    lost: jasmine.createSpy('lost'),
    name: jasmine.createSpy<() => Promise<boolean>>('name').and.resolveTo(false),
  };
  TestBed.configureTestingModule({
    providers: [
      { provide: Auth, useValue: auth },
      { provide: SpaceSession, useValue: space },
    ],
  });
  return { auth, space, live: TestBed.inject(Live) };
}

/** What opening the stream sent the last time. */
const sentBy = (fetchSpy: jasmine.Spy): { address: string; credentials?: string; headers: Record<string, string> } => {
  const [address, { credentials, headers }] = fetchSpy.calls.mostRecent().args as [string, RequestInit];
  return { address, credentials, headers: headers as Record<string, string> };
};

/** Feeds the chunks one after another, carrying the unfinished block over as Live does. */
function feed(chunks: string[]): { events: SseEvent[]; pending: string } {
  const events: SseEvent[] = [];
  let pending = '';
  for (const chunk of chunks) {
    const parsed = parseSse(chunk, pending);
    events.push(...parsed.events);
    pending = parsed.pending;
  }
  return { events, pending };
}

describe('parseSse', () => {
  it('reads a complete event', () => {
    expect(parseSse(change(1, CASE_7), '')).toEqual({ events: [{ type: 'change', data: CASE_7 }], pending: '' });
  });

  it('reads several events that arrive in one chunk, in order', () => {
    expect(parseSse(change(1, CASE_7) + ping(2) + change(3, CASE_8), '')).toEqual({
      events: [
        { type: 'change', data: CASE_7 },
        { type: 'ping', data: '' },
        { type: 'change', data: CASE_8 },
      ],
      pending: '',
    });
  });

  it('waits for the rest of an event that is split across chunks', () => {
    const text = change(1, CASE_7);
    const first = parseSse(text.slice(0, 30), '');
    expect(first).toEqual({ events: [], pending: text.slice(0, 30) });
    expect(parseSse(text.slice(30), first.pending)).toEqual({ events: [{ type: 'change', data: CASE_7 }], pending: '' });
  });

  it('keeps the start of the next event when a chunk ends in the middle of it', () => {
    const next = change(2, CASE_8);
    const first = parseSse(change(1, CASE_7) + next.slice(0, 12), '');
    expect(first.events).toEqual([{ type: 'change', data: CASE_7 }]);
    expect(parseSse(next.slice(12), first.pending)).toEqual({ events: [{ type: 'change', data: CASE_8 }], pending: '' });
  });

  it('reads a ping as an event without data', () => {
    expect(parseSse(ping(1), '').events).toEqual([{ type: 'ping', data: '' }]);
  });

  // The server writes a lone line feed before its first message.
  it('reads the first event after the line feed that opens the stream', () => {
    expect(feed(['\n', change(1, CASE_7)])).toEqual({ events: [{ type: 'change', data: CASE_7 }], pending: '' });
    expect(parseSse('\n' + ping(1), '').events).toEqual([{ type: 'ping', data: '' }]);
  });

  describe('with CRLF line endings', () => {
    const crlf = (text: string): string => text.replace(/\n/g, '\r\n');

    it('reads the same events', () => {
      expect(parseSse(crlf(change(1, CASE_7) + ping(2) + change(3, CASE_8)), '')).toEqual({
        events: [
          { type: 'change', data: CASE_7 },
          { type: 'ping', data: '' },
          { type: 'change', data: CASE_8 },
        ],
        pending: '',
      });
    });

    // Cut between the CR and the LF of the blank line, the two events must not become one.
    it('reads a line ending that is cut between two chunks', () => {
      const first = crlf(change(1, CASE_7));
      const second = crlf(change(2, CASE_8));
      expect(feed([first.slice(0, -1), first.slice(-1) + second]).events).toEqual([
        { type: 'change', data: CASE_7 },
        { type: 'change', data: CASE_8 },
      ]);
    });
  });

  it('gives the same result wherever the network cuts the stream', () => {
    const unfinished = 'event: change\nid: 5\ndata: {"sco';
    const lf = '\n' + change(1, CASE_7) + ping(2) + ': keep-alive\n\n' + change(4, CASE_8) + unfinished;

    for (const stream of [lf, lf.replace(/\n/g, '\r\n')]) {
      const whole = parseSse(stream, '');
      expect(whole.events.length).toBe(4);
      expect(whole.pending).toBe(unfinished);

      for (let cut = 0; cut <= stream.length; cut++) {
        expect(feed([stream.slice(0, cut), stream.slice(cut)])).withContext(`cut at ${cut}`).toEqual(whole);
      }
      expect(feed(stream.split(''))).withContext('one character at a time').toEqual(whole);
    }
  });

  describe('with malformed input', () => {
    it('passes on data that is not JSON as it came, and keeps reading', () => {
      expect(parseSse(change(1, '{"scope":') + change(2, CASE_8), '').events).toEqual([
        { type: 'change', data: '{"scope":' },
        { type: 'change', data: CASE_8 },
      ]);
    });

    it('names an event without an event line "message"', () => {
      expect(parseSse(`data: ${CASE_7}\n\n`, '').events).toEqual([{ type: 'message', data: CASE_7 }]);
    });

    it('accepts fields written without a space after the colon', () => {
      expect(parseSse(`event:change\ndata:${CASE_7}\n\n`, '').events).toEqual([{ type: 'change', data: CASE_7 }]);
    });

    it('gives no data for comments, unknown fields and lines that are not fields', () => {
      expect(parseSse(': keep-alive\n\nretry: 3000\nid: 9\n\nnot a field\n\n', '').events).toEqual([
        { type: 'message', data: '' },
        { type: 'message', data: '' },
        { type: 'message', data: '' },
      ]);
    });

    it('reads the events on both sides of extra blank lines', () => {
      const events = parseSse(change(1, CASE_7) + '\n\n\n' + change(2, CASE_8), '').events;
      expect(events.filter((event) => event.data)).toEqual([
        { type: 'change', data: CASE_7 },
        { type: 'change', data: CASE_8 },
      ]);
    });

    // A connection that drops in the middle of an event must not deliver half of it.
    it('never gives an event that did not end', () => {
      const half = 'event: change\nid: 1\ndata: {"scope":"tickets"';
      expect(parseSse(half, '')).toEqual({ events: [], pending: half });
      expect(parseSse(half + '\n', '')).toEqual({ events: [], pending: half + '\n' });
    });
  });
});

// Live reads the stream with fetch. Here fetch answers with a stream the test writes to, so each
// event goes through the same reader, parser and filter as in the app.
describe('Live', () => {
  let live: Live;
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let seen: TicketEvent[];

  /** The data of a change to a case, as the API sends it. */
  const caseChange = (ticketId: number, clientId: string | null): string => JSON.stringify({ scope: 'tickets', ticketId, created: null, clientId });

  /**
   * Writes to the stream and waits until Live has gone through it: until it waits for the stream
   * again. Its promises are real ones, so it takes a real turn of the browser.
   */
  async function send(text: string): Promise<void> {
    stream.enqueue(new TextEncoder().encode(text));
    await nextTask();
  }

  beforeEach(async () => {
    ({ live } = liveIn(null));
    const body = new ReadableStream<Uint8Array>({ start: (controller) => void (stream = controller) });
    spyOn(window, 'fetch').and.resolveTo(new Response(body));

    seen = [];
    TestBed.inject(TicketEvents).events.subscribe((event) => seen.push(event));
    live.start();
    await nextTask();
  });

  afterEach(async () => {
    // Stopped first, so the end of the stream is not taken for a drop to reconnect after.
    live.stop();
    stream.close();
    await nextTask();
  });

  it('opens the stream with the cookie of the session, as the web, and names no space with a single one', () => {
    expect(window.fetch).toHaveBeenCalledTimes(1);
    expect(sentBy(window.fetch as jasmine.Spy)).toEqual({
      address: '/api/events',
      credentials: 'same-origin',
      headers: { 'X-Soporte-Client': 'web', 'X-Client-Id': CLIENT_ID, Accept: 'text/event-stream' },
    });
    expect(live.connected()).toBeTrue();
  });

  // Api already announced this tab's own change, with the case as it was stored. Its echo would
  // make every screen read again what it already shows.
  it('skips a change that carries the id of this tab, and passes on the ones made elsewhere', async () => {
    await send(change(1, caseChange(7, CLIENT_ID)) + change(2, caseChange(8, 'otra-pestana')) + change(3, caseChange(9, null)));
    expect(seen).toEqual([
      { kind: 'outdated', id: 8 },
      { kind: 'outdated', id: 9 },
    ]);
  });

  it('skips an event it cannot read, and keeps reading the ones after it', async () => {
    await send(change(1, '{"scope":') + change(2, caseChange(8, null)));
    expect(seen).toEqual([{ kind: 'outdated', id: 8 }]);
    expect(live.connected()).toBeTrue();

    await send(change(3, caseChange(9, null)));
    expect(seen).toEqual([
      { kind: 'outdated', id: 8 },
      { kind: 'outdated', id: 9 },
    ]);
  });

  it('says who registered a case elsewhere', async () => {
    await send(change(1, CASE_8));
    expect(seen).toEqual([{ kind: 'outdated', id: 8 }]);
    expect(TestBed.inject(Toast).items().map((item) => item.text)).toEqual(['Ana registró el caso SOP-00008']);
  });

  it('counts the changes to catalogs and to settings for the screens that watch them, and takes them for no case', async () => {
    const other = (scope: string): string => JSON.stringify({ scope, ticketId: null, created: null, clientId: null });
    await send(change(1, other('catalogs')) + ping(2) + change(3, other('settings')) + change(4, other('catalogs')));
    expect(live.catalogs()).toBe(2);
    expect(live.settings()).toBe(1);
    expect(seen).toEqual([]);
  });

  // The API sends them only to whom they are for, with nothing in them: Notices and Alerts ask for the rest.
  it('counts the notices and the alerts of the person, which carry nothing, and takes them for no case', async () => {
    await send(bare('notices', 1) + change(2, caseChange(8, null)) + bare('notices', 3) + bare('alerts', 4));
    expect(live.notices()).toBe(2);
    expect(live.alerts()).toBe(1);
    expect(seen).toEqual([{ kind: 'outdated', id: 8 }]);
    expect(live.connected()).toBeTrue();
  });
});

// The stream is refused when the session expired or the API ended it, when a change of password has
// just renewed it in this browser, and when the space has to be named or is not there any more.
describe('Live, when the API refuses the stream', () => {
  let live: Live;
  let auth: Tab['auth'];
  let space: Tab['space'];
  const answer = (status: number, body: object): Response => new Response(JSON.stringify(body), { status });
  /** The API's 401 for a session that is over (api/src/common/auth.ts). */
  const refused = (): Response => answer(401, { statusCode: 401, error: 'Unauthorized', message: 'La sesión terminó o no es válida. Vuelve a ingresar.' });
  const opened = (): Response => new Response(new ReadableStream<Uint8Array>());
  /** Until Live has read the answer that refused it, whose body takes the browser some turns, and done what follows. */
  async function answered(): Promise<void> {
    for (let turn = 0; turn < 5; turn++) await nextTask();
  }

  /** A tab of the space `slug`, whose tries to open the stream get `answers`, in turn. */
  async function start(slug: string | null, ...answers: Response[]): Promise<jasmine.Spy> {
    ({ live, auth, space } = liveIn(slug));
    const fetchSpy = spyOn(window, 'fetch').and.returnValues(...answers.map((response) => Promise.resolve(response)));
    live.start();
    await answered();
    return fetchSpy;
  }

  afterEach(() => live.stop());

  it('goes back to the login screen when the session is over, and does not try again', async () => {
    const fetchSpy = await start(null, refused());

    expect(auth.renewed).toHaveBeenCalledOnceWith(3);
    expect(auth.ended).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(live.connected()).toBeFalse();
  });

  it('opens again at once with the cookie a change of password left, and stays logged in', async () => {
    ({ live, auth, space } = liveIn(null));
    auth.renewed.and.resolveTo(true);
    const fetchSpy = spyOn(window, 'fetch').and.returnValues(Promise.resolve(refused()), Promise.resolve(opened()));
    live.start();
    await nextTask();

    expect(auth.ended).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(live.connected()).toBeTrue();
  });

  it('goes to change the password the console gave, when that comes first, and does not try again', async () => {
    const fetchSpy = await start(null, answer(403, CHANGE_FIRST));

    expect(auth.mustChange).toHaveBeenCalledTimes(1);
    expect(auth.ended).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(live.connected()).toBeFalse();
  });

  it('names the space of the tab where there is more than one', async () => {
    const fetchSpy = await start('norte', opened());
    expect(sentBy(fetchSpy).headers['X-Space']).toBe('norte');
  });

  it('leaves the space that is not there any more, with what the API said, and does not try again', async () => {
    const fetchSpy = await start('norte', answer(404, GONE));

    expect(space.lost).toHaveBeenCalledTimes(1);
    const [slug, error] = space.lost.calls.mostRecent().args as [string, { error: unknown }];
    expect(slug).toBe('norte');
    expect(error.error).toEqual(GONE);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('opens again at once when the API needs the space named and the tab can name it', async () => {
    ({ live, auth, space } = liveIn(null));
    space.name.and.callFake(() => {
      space.slug = () => 'norte';
      return Promise.resolve(true);
    });
    const fetchSpy = spyOn(window, 'fetch').and.returnValues(Promise.resolve(answer(409, REQUIRED)), Promise.resolve(opened()));
    live.start();
    await answered();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sentBy(fetchSpy).headers['X-Space']).toBe('norte');
    expect(live.connected()).toBeTrue();
  });

  // The first load after the update: the stream waits for the cookie, as every request.
  it('waits for the token of the version before to be changed for the cookie', async () => {
    ({ live, auth, space } = liveIn(null));
    let ready!: () => void;
    auth.opened.and.returnValue(new Promise<void>((resolve) => (ready = resolve)));
    const fetchSpy = spyOn(window, 'fetch').and.resolveTo(opened());
    live.start();
    await nextTask();
    expect(fetchSpy).not.toHaveBeenCalled();

    ready();
    await nextTask();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  // The API ends an open stream with its session: a new password, the user deactivated, the session
  // expired. Live opens it again after its first wait, and that answer decides.
  describe('after the API ended the stream', () => {
    /** The waits before opening again (the first is two seconds), run when the test says. */
    let retries: (() => void)[];
    /** Writes to the stream that is open first. */
    let write: ReadableStreamDefaultController<Uint8Array>;

    beforeEach(() => {
      retries = [];
      const realSetTimeout = window.setTimeout.bind(window);
      spyOn(window, 'setTimeout').and.callFake(((handler: () => void, ms?: number) => {
        if (ms !== 2_000) return realSetTimeout(handler, ms);
        retries.push(handler);
        return 0;
      }) as typeof setTimeout);
    });

    /** The stream, open. What comes after it gets `next`. */
    async function startOpen(next: Response): Promise<jasmine.Spy> {
      const fetchSpy = await start(null, new Response(new ReadableStream<Uint8Array>({ start: (controller) => void (write = controller) })), next);
      expect(live.connected()).toBeTrue();
      return fetchSpy;
    }

    /** Opens the stream, has the API end it, and lets the first wait go by. */
    async function endThenOpen(next: Response): Promise<jasmine.Spy> {
      const fetchSpy = await startOpen(next);
      write.close();
      await nextTask();
      expect(live.connected()).toBeFalse();
      expect(retries.length).toBe(1);
      expect(auth.ended).not.toHaveBeenCalled();

      retries.shift()!();
      await nextTask();
      return fetchSpy;
    }

    it('goes back to the login screen when opening it again is refused, and does not try again', async () => {
      const fetchSpy = await endThenOpen(refused());

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(auth.ended).toHaveBeenCalledTimes(1);
      expect(retries).toEqual([]);
    });

    it('opens it again, and reads what it missed and who the person is now', async () => {
      const fetchSpy = await endThenOpen(opened());

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(space.refresh).toHaveBeenCalledTimes(1);
      // A notice or an alert that came while it was down is asked for too.
      expect([live.catalogs(), live.settings(), live.alerts(), live.notices()]).toEqual([1, 1, 1, 1]);
      expect(auth.ended).not.toHaveBeenCalled();
      expect(live.connected()).toBeTrue();
    });

    it('tries again later when there are too many streams open, or the server is down', async () => {
      await start(null, answer(429, { message: 'Tienes demasiadas pestañas abiertas' }), opened());
      expect(live.connected()).toBeFalse();
      expect(retries.length).toBe(1);

      retries.shift()!();
      await nextTask();
      expect(live.connected()).toBeTrue();
    });

    // The screens go by what the person may do: read before that is known, a list they lost is refused with an error.
    it('reads who the person is now before what it missed, and reads that too when it could not', async () => {
      await startOpen(opened());
      let read!: () => void;
      space.refresh.and.returnValue(new Promise<void>((_, reject) => (read = () => reject(new Error('503')))));
      write.enqueue(new TextEncoder().encode(ping(1) + SESSION));
      await nextTask();
      expect(space.refresh).toHaveBeenCalledTimes(1);
      expect([live.catalogs(), live.settings()]).toEqual([0, 0]);

      read();
      await nextTask();
      expect([live.catalogs(), live.settings()]).toEqual([1, 1]);
    });

    // Another role, or other permissions: the API says so and ends the stream, and lets the person in again.
    it('opens it again at once when what the person may do in the space changed, and reads it', async () => {
      const fetchSpy = await startOpen(opened());
      expect(space.refresh).not.toHaveBeenCalled();

      write.enqueue(new TextEncoder().encode(ping(1) + SESSION));
      await nextTask();

      expect(retries).toEqual([]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(space.refresh).toHaveBeenCalledTimes(1);
      expect(live.connected()).toBeTrue();
    });
  });
});
