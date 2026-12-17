import type { HttpTestingController } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { httpTestBed } from '../testing/http';
import { buttonIn, nextTask, said, toasts } from '../testing/screen';
import { textOf } from '../testing/text';
import { memberOf, sessionUser, withoutSpace } from '../testing/users';
import { AlertItems, Alerts, ConsoleAlerts } from './alerts';
import type { Alert, AlertList } from './alerts';
import { Auth } from './auth';
import { Live } from './live';

function alert(id: number, unread = true, text = `Alerta ${id}`): Alert {
  return { id, createdAt: '2026-12-16T15:00:00.000Z', kind: 'space.entered', text, space: null, unread };
}

describe('The alerts', () => {
  let http: HttpTestingController;
  const news = signal(0);

  beforeEach(() => {
    http = httpTestBed(provideRouter([]), { provide: Live, useValue: { alerts: news } });
  });
  afterEach(() => http.verify());

  describe('of a space', () => {
    it('are asked for by who administers it, and again as there are more, while its frame is on screen', async () => {
      TestBed.inject(Auth).user.set(sessionUser({ role: 'ADMIN' }));
      const alerts = TestBed.inject(Alerts);
      TestBed.tick();
      http.expectNone('/api/alerts');

      alerts.start();
      TestBed.tick();
      http.match('/api/alerts').at(-1)!.flush({ items: [alert(3)], unread: 1 });
      await nextTask();
      expect(alerts.items().map(({ id }) => id)).toEqual([3]);

      news.update((count) => count + 1);
      TestBed.tick();
      http.expectOne('/api/alerts').flush({ items: [alert(4), alert(3)], unread: 2 });
      await nextTask();
      expect(alerts.unread()).toBe(2);

      window.dispatchEvent(new Event('focus'));
      // The answer does not come: what there was stays.
      http.expectOne('/api/alerts').flush(null, { status: 503, statusText: 'Service Unavailable' });
      await nextTask();
      expect(alerts.unread()).toBe(2);

      alerts.stop();
      expect(alerts.items()).toEqual([]);
      news.update((count) => count + 1);
      TestBed.tick();
      window.dispatchEvent(new Event('focus'));
      http.expectNone('/api/alerts');
    });

    it('are nobody else’s: an agent asks for none, and who becomes one has none left', async () => {
      const auth = TestBed.inject(Auth);
      auth.user.set(sessionUser());
      const alerts = TestBed.inject(Alerts);
      alerts.start();
      TestBed.tick();
      http.expectNone('/api/alerts');

      auth.user.set(sessionUser({ role: 'ADMIN' }));
      TestBed.tick();
      http.expectOne('/api/alerts').flush({ items: [alert(3)], unread: 1 });
      await nextTask();
      expect(alerts.unread()).toBe(1);

      auth.user.set(sessionUser());
      TestBed.tick();
      expect(alerts.unread()).toBe(0);
      alerts.stop();
    });
  });

  it('of the console are of the superadmins, who may be in no space', async () => {
    const auth = TestBed.inject(Auth);
    auth.user.set(memberOf('norte', { role: 'ADMIN' }));
    const alerts = TestBed.inject(ConsoleAlerts);
    alerts.start();
    http.expectNone('/api/admin/alerts');
    auth.user.set(withoutSpace({ superadmin: true }));
    alerts.start();
    http.expectOne('/api/admin/alerts').flush({ items: [alert(3)], unread: 1 });
    await nextTask();
    expect(alerts.unread()).toBe(1);
    alerts.stop();
  });

  describe('on screen', () => {
    let fixture: ComponentFixture<AlertItems>;
    let el: HTMLElement;

    async function open(list: AlertList): Promise<void> {
      TestBed.inject(Auth).user.set(withoutSpace({ superadmin: true }));
      const feed = TestBed.inject(ConsoleAlerts);
      void feed.refresh();
      http.expectOne('/api/admin/alerts').flush(list);
      fixture = TestBed.createComponent(AlertItems);
      fixture.componentRef.setInput('feed', feed);
      el = fixture.nativeElement as HTMLElement;
      await show();
    }
    async function show(): Promise<void> {
      await nextTask();
      fixture.detectChanges();
      await nextTask();
    }
    const texts = (list: string): string[] => Array.from(el.querySelectorAll(`${list} p`), textOf);

    it('are the new ones, and the rest closed under them', async () => {
      await open({ items: [alert(5), alert(4, false), alert(3)], unread: 6 });
      expect(texts('ul[aria-label="Alertas nuevas"]')).toEqual(['Alerta 5', 'Alerta 3']);
      expect(textOf(el)).toContain('Hay 4 más sin leer.');
      expect(el.querySelector('details')!.open).toBeFalse();
      expect(textOf(el.querySelector('summary'))).toBe('Ya leídas (1)');
      expect(texts('details')).toEqual(['Alerta 4']);
    });

    it('are read up to the newest on screen, which is said, and the focus goes with them', async () => {
      await open({ items: [alert(5), alert(3)], unread: 2 });
      const read = buttonIn(el, 'Marcar como leídas');
      read.focus();
      read.click();
      const sent = http.expectOne({ method: 'PUT', url: '/api/admin/alerts/read' });
      expect(sent.request.body).toEqual({ id: 5 });
      // One came meanwhile: it is still new.
      sent.flush({ items: [alert(6), alert(5, false), alert(3, false)], unread: 1 });
      await show();
      expect(texts('ul[aria-label="Alertas nuevas"]')).toEqual(['Alerta 6']);
      expect(said()).toEqual(['Alertas marcadas como leídas']);

      buttonIn(el, 'Marcar como leídas').focus();
      buttonIn(el, 'Marcar como leídas').click();
      http.expectOne('/api/admin/alerts/read').flush({ items: [alert(6, false), alert(5, false), alert(3, false)], unread: 0 });
      await show();
      expect(el.querySelector('button')).toBeNull();
      expect(document.activeElement).toBe(el.querySelector('summary'));
    });

    it('mark them with a button that points at the title they go under, when they are given one', async () => {
      await open({ items: [alert(5)], unread: 1 });
      expect(buttonIn(el, 'Marcar como leídas').hasAttribute('aria-describedby')).toBeFalse();

      fixture.componentRef.setInput('describedBy', 'console-alerts-title');
      await show();
      expect(buttonIn(el, 'Marcar como leídas').getAttribute('aria-describedby')).toBe('console-alerts-title');
    });

    it('are still new when they could not be marked', async () => {
      await open({ items: [alert(5)], unread: 1 });
      buttonIn(el, 'Marcar como leídas').click();
      http.expectOne('/api/admin/alerts/read').flush({ message: 'El servidor está ocupado' }, { status: 503, statusText: 'Service Unavailable' });
      await show();
      expect(toasts()).toEqual(['El servidor está ocupado']);
      expect(texts('ul')).toEqual(['Alerta 5']);
      expect(buttonIn(el, 'Marcar como leídas').getAttribute('aria-disabled')).not.toBe('true');
    });
  });
});
