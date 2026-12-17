import type { HttpTestingController } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ticket } from '../testing/fixtures';
import { httpTestBed } from '../testing/http';
import { nextTask } from '../testing/screen';
import { sessionWith } from '../testing/space';
import { sessionUser } from '../testing/users';
import { Auth } from './auth';
import { Live } from './live';
import { Notices } from './notices';
import type { Notice, NoticeList } from './notices';
import { TicketEvents } from './ticket-events';

function notice(id: number, read = false): Notice {
  return { id, createdAt: '2026-12-17T15:00:00.000Z', readAt: read ? '2026-12-17T16:00:00.000Z' : null, actor: 'Luis', ticket: ticket({ id: id + 10, code: `SOP-000${id + 10}` }) };
}

const list = (...items: Notice[]): NoticeList => ({ items, unread: items.filter(({ readAt }) => !readAt).length });

// The cases somebody else assigned to the person of the session, in the bell. Who gets one is the
// API's to say (api/src/notices); here, when the web asks for them and what it does with the answer.
describe('The notices', () => {
  let http: HttpTestingController;
  const news = signal(0);

  beforeEach(() => {
    http = httpTestBed(provideRouter([]), { provide: Live, useValue: { notices: news } });
  });
  afterEach(() => http.verify());

  it('are asked for by who may see the cases, and again as there are more and on coming back, while the frame is on screen', async () => {
    TestBed.inject(Auth).user.set(sessionUser());
    const notices = TestBed.inject(Notices);
    TestBed.tick();
    http.expectNone('/api/notices');

    notices.start();
    TestBed.tick();
    http.match('/api/notices').at(-1)!.flush(list(notice(3)));
    await nextTask();
    expect(notices.items().map(({ id }) => id)).toEqual([3]);

    news.update((count) => count + 1);
    TestBed.tick();
    http.expectOne('/api/notices').flush(list(notice(4), notice(3)));
    await nextTask();
    expect(notices.unread()).toBe(2);

    window.dispatchEvent(new Event('focus'));
    // The answer does not come: what there was stays.
    http.expectOne('/api/notices').flush(null, { status: 503, statusText: 'Service Unavailable' });
    await nextTask();
    expect(notices.unread()).toBe(2);

    notices.stop();
    expect(notices.items()).toEqual([]);
    expect(notices.unread()).toBe(0);
    news.update((count) => count + 1);
    TestBed.tick();
    window.dispatchEvent(new Event('focus'));
    http.expectNone('/api/notices');
  });

  it('are nobody else’s: who may not see the cases asks for none, and who no longer may has none left', async () => {
    const auth = TestBed.inject(Auth);
    auth.user.set(sessionWith(['dashboard.ver']));
    const notices = TestBed.inject(Notices);
    notices.start();
    TestBed.tick();
    http.expectNone('/api/notices');

    auth.user.set(sessionWith(['dashboard.ver', 'casos.ver']));
    TestBed.tick();
    http.expectOne('/api/notices').flush(list(notice(3)));
    await nextTask();
    expect(notices.unread()).toBe(1);

    auth.user.set(sessionWith(['dashboard.ver']));
    TestBed.tick();
    expect(notices.unread()).toBe(0);
    http.expectNone('/api/notices');
    notices.stop();
  });

  describe('once on screen', () => {
    let notices: Notices;

    beforeEach(async () => {
      TestBed.inject(Auth).user.set(sessionUser());
      notices = TestBed.inject(Notices);
      notices.start();
      TestBed.tick();
      http.match('/api/notices').at(-1)!.flush(list(notice(5), notice(4), notice(3)));
      await nextTask();
    });
    afterEach(() => notices.stop());

    it('are read up to the one given, and one that came since is still new', async () => {
      const read = notices.markRead(5);
      const sent = http.expectOne({ method: 'PUT', url: '/api/notices/read' });
      expect(sent.request.body).toEqual({ id: 5 });
      sent.flush(list(notice(6), notice(5, true), notice(4, true), notice(3, true)));
      await read;
      expect(notices.items().map(({ id, readAt }) => [id, !readAt])).toEqual([
        [6, true],
        [5, false],
        [4, false],
        [3, false],
      ]);
      expect(notices.unread()).toBe(1);
    });

    it('are read one by one, as each is opened', async () => {
      const read = notices.markOne(4);
      http.expectOne({ method: 'PUT', url: '/api/notices/4/read' }).flush(list(notice(5), notice(4, true), notice(3)));
      await read;
      expect(notices.items().filter(({ readAt }) => readAt).map(({ id }) => id)).toEqual([4]);
      expect(notices.unread()).toBe(2);
    });

    // The list asked for before the mark still had it as new.
    it('are not new again by an answer taken before they were read', async () => {
      news.update((count) => count + 1);
      TestBed.tick();
      const before = http.expectOne('/api/notices');
      const read = notices.markRead(5);
      http.expectOne('/api/notices/read').flush(list(notice(5, true), notice(4, true), notice(3, true)));
      await read;
      expect(before.cancelled).toBeTrue();
      expect(notices.unread()).toBe(0);
    });

    // Archived, deleted or taken from the person, its case is no longer theirs to see: the server leaves the notice out.
    it('are asked for again shortly after the case of one changes, once for changes in a row', fakeAsync(() => {
      const events = TestBed.inject(TicketEvents);
      events.outdated(14);
      tick(500);
      events.removed(14);
      events.saved(ticket({ id: 13, code: 'SOP-00013', archivedAt: '2026-12-17T16:00:00.000Z' }), { archiving: true });
      tick(799);
      http.expectNone('/api/notices');

      tick(1);
      http.expectOne('/api/notices').flush(list(notice(5)));
      flushMicrotasks();
      expect(notices.items().map(({ id }) => id)).toEqual([5]);
    }));

    it('are not asked for again for a change to another case, and are for one that may be of any', fakeAsync(() => {
      const events = TestBed.inject(TicketEvents);
      events.outdated(99);
      events.removed(98);
      events.saved(ticket({ id: 97, code: 'SOP-00097' }), { created: true });
      tick(800);
      http.expectNone('/api/notices');

      // An import, or the stream back after a cut.
      events.outdated(null);
      tick(800);
      http.expectOne('/api/notices').flush(list(notice(5), notice(4), notice(3)));
      flushMicrotasks();
      expect(notices.unread()).toBe(3);
    }));

    it('are not asked for once the frame is gone, also for a change heard just before', fakeAsync(() => {
      const events = TestBed.inject(TicketEvents);
      events.removed(14);
      notices.stop();
      events.outdated(null);
      tick(800);
      http.expectNone('/api/notices');
    }));

    it('are still new when they could not be marked', async () => {
      const read = notices.markOne(4);
      http.expectOne('/api/notices/4/read').flush({ message: 'El servidor está ocupado' }, { status: 503, statusText: 'Service Unavailable' });
      await expectAsync(read).toBeRejected();
      expect(notices.unread()).toBe(3);
    });
  });
});
