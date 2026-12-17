import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import type { WritableSignal } from '@angular/core';
import type { ComponentFixture } from '@angular/core/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import type { SessionUser, SpaceSummary } from '../core/api';
import { Alerts } from '../core/alerts';
import { Auth } from '../core/auth';
import { Confirm } from '../core/confirm';
import { Live } from '../core/live';
import { Notices } from '../core/notices';
import { Reminders } from '../core/reminders';
import { Theme } from '../core/theme';
import { answerCatalogs } from '../testing/catalogs';
import { httpTestBed } from '../testing/http';
import { toasts } from '../testing/screen';
import { listedSpace } from '../testing/spaces';
import { textOf } from '../testing/text';
import { sessionWith } from '../testing/space';
import { SPACES, memberOf, sessionUser } from '../testing/users';
import { resizeScreen } from '../testing/viewport';
import { Shell } from './shell';

/** The alerts of who administers the space, with `unread` new ones: their own service asks for them. */
function quietAlerts(unread = 0): Partial<Alerts> {
  return { items: signal([]), unread: signal(unread), start: () => undefined, stop: () => undefined };
}

/** The cases somebody else assigned to the person, with `unread` new ones: their own service asks for them. */
function quietNotices(unread = 0): Partial<Notices> {
  return { items: signal([]), unread: signal(unread), start: () => undefined, stop: () => undefined };
}

// Every screen asks through Confirm and counts on the shell to draw the question. Without the
// dialog a question is never answered, and what waits for it (deleting a case, leaving a form
// with unsaved changes) never happens. The dialog itself is in confirm.spec.ts.
// A session stored before an administrator changed its role, or before there were roles, shows
// what that user may use as soon as the shell has read the user again.
describe('Shell, with a session', () => {
  afterEach(() => localStorage.removeItem('st.user'));

  it('reads the user of the session again when it opens', async () => {
    localStorage.setItem('st.user', JSON.stringify(sessionUser()));
    const live: Partial<Live> = { catalogs: signal(0), settings: signal(0), connected: signal(true), start: () => undefined, stop: () => undefined };
    const reminders: Partial<Reminders> = { count: signal(0), start: () => undefined, stop: () => undefined, refresh: () => Promise.resolve(), refreshSoon: () => undefined };
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([]), { provide: Live, useValue: live }, { provide: Alerts, useValue: quietAlerts() }, { provide: Notices, useValue: quietNotices() }, { provide: Reminders, useValue: reminders }],
    });
    const http = TestBed.inject(HttpTestingController);
    const auth = TestBed.inject(Auth);
    expect(auth.can('usuarios.gestionar')).toBeFalse();

    const fixture = TestBed.createComponent(Shell);
    fixture.detectChanges();
    http.expectOne({ method: 'GET', url: '/api/auth/me' }).flush(sessionUser({ role: 'ADMIN' }));
    answerCatalogs(http);
    await fixture.whenStable();

    expect(auth.can('usuarios.gestionar')).toBeTrue();
    http.verify();
  });
});

describe('Shell, the frame around every screen', () => {
  let fixture: ComponentFixture<Shell>;
  let el: HTMLElement;
  let http: HttpTestingController;

  beforeEach(async () => {
    // The live updates and the bell stay quiet: both would open connections of their own.
    const live: Partial<Live> = { catalogs: signal(0), settings: signal(0), connected: signal(true), start: () => undefined, stop: () => undefined };
    const reminders: Partial<Reminders> = { count: signal(0), start: () => undefined, stop: () => undefined, refresh: () => Promise.resolve(), refreshSoon: () => undefined };
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([]), { provide: Live, useValue: live }, { provide: Alerts, useValue: quietAlerts() }, { provide: Notices, useValue: quietNotices() }, { provide: Reminders, useValue: reminders }],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(Shell);
    el = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    // The shell reads the catalogs every screen shares.
    answerCatalogs(http);
    await show();
  });

  afterEach(() => http.verify());

  async function show(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const question = (): HTMLElement | null => el.querySelector('[role=alertdialog]');

  // The shell of these tests has no session: nothing is read again for it.
  it('reads nothing of a session that is not there', () => {
    http.expectNone('/api/auth/me');
  });

  it('has no question on screen until a screen asks one', () => {
    expect(question()).toBeNull();
  });

  it('draws the question a screen asks through Confirm, and gives it the answer of the person', async () => {
    const answer = TestBed.inject(Confirm).ask({ title: '¿Eliminar el caso SOP-00012?', confirmLabel: 'Eliminar', danger: true });
    await show();

    expect(question()?.textContent).toContain('¿Eliminar el caso SOP-00012?');
    const yes = Array.from(question()!.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Eliminar')!;
    yes.click();
    await show();

    expect(await answer).toBeTrue();
    expect(question()).toBeNull();
  });

  // Seven stops of the Tab key (three on a phone) came before the screen itself, with no way past them.
  it('starts with a link past the menu to the screen, hidden until it has the focus', async () => {
    const focusable = el.querySelector<HTMLElement>('a[href], button, input, [tabindex]:not([tabindex="-1"])')!;
    expect(focusable.textContent?.trim()).toBe('Saltar al contenido');
    expect(getComputedStyle(focusable).position).toBe('absolute');
    focusable.focus();
    expect(getComputedStyle(focusable).position).toBe('fixed');

    focusable.click();
    await show();
    const main = el.querySelector('main')!;
    expect(main.id).toBe('contenido');
    expect(main.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(main);
    // Without going to `#contenido`, which would put it in the address of the screen.
    expect(location.hash).toBe('');
  });

  // "Cambiar tema" did not say which theme was on.
  it('names the theme button of a phone by what it does, as the one of the menu', async () => {
    const button = (): HTMLButtonElement => el.querySelector<HTMLButtonElement>('header button[aria-label^="Tema"]')!;
    const theme = TestBed.inject(Theme);
    expect(button().getAttribute('aria-label')).toBe(theme.dark() ? 'Tema claro' : 'Tema oscuro');

    button().click();
    await show();
    expect(button().getAttribute('aria-label')).toBe(theme.dark() ? 'Tema claro' : 'Tema oscuro');
    theme.toggle();
    await show();
  });

  // The name was cut with an ellipsis, the rest of it nowhere, and the username only in its title.
  it('writes the whole name of who is in, on more lines where it needs them, and the username under it', async () => {
    const name = 'José Ñáñez Villavicencio-Quiñónez, agente de pruebas';
    TestBed.inject(Auth).user.set(sessionUser({ username: 'jose.nanez', name }));
    await show();
    const user = el.querySelector<HTMLElement>('aside [data-user]')!;

    expect(Array.from(user.children, (line) => line.textContent?.trim())).toEqual([name, 'jose.nanez']);
    expect(user.querySelector('[title]')).toBeNull();
    for (const line of Array.from(user.children)) expect(getComputedStyle(line).textOverflow).not.toBe('ellipsis');
  });

  // What "En vivo" means, and what to do while it reconnects, was only in its title.
  it('says what the live state of the menu means with its "?"', async () => {
    const help = el.querySelector<HTMLButtonElement>('aside button[aria-label="Ayuda sobre En vivo"]')!;
    const text = el.querySelector<HTMLElement>(`#${help.getAttribute('aria-describedby')}`)!;
    expect(text.textContent?.trim()).toBe('Los cambios de otras personas y del asistente aparecen solos');

    (TestBed.inject(Live).connected as WritableSignal<boolean>).set(false);
    await show();
    expect(help.getAttribute('aria-label')).toBe('Ayuda sobre Reconectando');
    expect(text.textContent?.trim()).toBe('Sin conexión en vivo. Reintentando; mientras tanto recarga para ver cambios');
    help.click();
    await show();
    expect(text.hidden).toBeFalse();
    help.click();
    await show();
  });

  // White on the red of the theme was 3.9:1.
  it('writes the count of the bell in white on a red that holds 4.5:1 with it', async () => {
    TestBed.inject(Auth).user.set(sessionUser());
    (TestBed.inject(Reminders).count as WritableSignal<number>).set(3);
    await show();
    for (const badge of Array.from(el.querySelectorAll<HTMLElement>('.bg-danger-fill'))) {
      expect(badge.textContent?.trim()).toBe('3');
      expect(getComputedStyle(badge).backgroundColor).toBe('rgb(196, 43, 49)');
    }
    expect(el.querySelectorAll('.bg-danger-fill').length).toBe(2);
  });

  // Drawn for real, with the stylesheet of the app, on a screen of the size of each test.
  describe('on the screen', () => {
    const main = (): HTMLElement => el.querySelector('main')!;
    const tabs = (): HTMLElement => el.querySelector('nav.md\\:hidden')!;
    const menuButton = (): HTMLButtonElement => el.querySelector<HTMLButtonElement>('header button[aria-label="Menú"]')!;
    const menu = (): HTMLElement => el.querySelector<HTMLElement>('#short-menu')!;
    /** The frame of the shell. Not at the top of the test page, which has the report of the tests above it. */
    const frame = (): DOMRect => el.querySelector('div')!.getBoundingClientRect();

    /** A screen as long as a list of cases, in the place of the one the router would draw. */
    function fillTheScreen(): void {
      const content = document.createElement('div');
      content.style.height = '1500px';
      main().appendChild(content);
    }

    afterEach(() => window.scrollTo(0, 0));

    // A phone: its bars above and below, the screen scrolling between them.
    it('on a phone keeps its bars in view, and its buttons are of a finger’s size', () => {
      resizeScreen(390, 844);
      fillTheScreen();

      expect(main().scrollHeight).toBeGreaterThan(main().clientHeight);
      expect(frame().height).toBe(844);
      expect(tabs().getBoundingClientRect().bottom).toBe(frame().bottom);
      // The tab bar is the menu: no button for one in the header.
      expect(menuButton().offsetWidth).toBe(0);
      for (const button of Array.from(el.querySelectorAll<HTMLElement>('header button')).filter((shown) => shown.offsetWidth > 0)) {
        expect(button.offsetWidth).withContext(button.getAttribute('aria-label') ?? '').toBeGreaterThanOrEqual(44);
        expect(button.offsetHeight).withContext(button.getAttribute('aria-label') ?? '').toBeGreaterThanOrEqual(44);
      }
    });

    // At 400 % (320 × 200) the header and the tab bar took 117 px of 200, and left the screen 83.
    it('on a short screen lets its header scroll away with the page', () => {
      resizeScreen(320, 200);
      fillTheScreen();

      expect(main().scrollHeight).toBe(main().clientHeight);
      expect(frame().height).toBeGreaterThan(1500);
      main().lastElementChild!.scrollIntoView();
      expect(el.querySelector('header')!.getBoundingClientRect().bottom).toBeLessThanOrEqual(0);
    });

    // After the screen, the tab bar was some 10,000 px down a list of cases at 740 × 360: the four
    // screens are behind a button of the header instead.
    for (const [width, height] of [
      [740, 360],
      [320, 200],
    ]) {
      it(`on a short screen (${width} × ${height}) has the four screens behind "Menú", under the header`, async () => {
        TestBed.inject(Auth).user.set(sessionUser());
        await show();
        resizeScreen(width, height);
        fillTheScreen();

        // No tab bar after the screen.
        expect(tabs().offsetHeight).toBe(0);
        expect(menuButton().offsetWidth).toBeGreaterThanOrEqual(44);
        expect(menuButton().offsetHeight).toBeGreaterThanOrEqual(44);
        expect(menuButton().getAttribute('aria-expanded')).toBe('false');
        expect(menu().offsetHeight).toBe(0);
        expect(menuButton().getAttribute('aria-controls')).toBe(menu().id);
        // The name of the app on one line, beside the four buttons.
        const title = el.querySelector<HTMLElement>('header span.flex-1')!;
        expect(title.offsetHeight).toBeLessThanOrEqual(parseFloat(getComputedStyle(title).lineHeight) + 0.5);

        menuButton().click();
        await show();

        expect(menuButton().getAttribute('aria-expanded')).toBe('true');
        expect(menu().getAttribute('aria-label')).toBe('Principal');
        expect(Array.from(menu().querySelectorAll('a'), (link) => link.textContent!.trim())).toEqual(['Casos', 'Tablero', 'Dashboard', 'Configuración']);
        // Right under the header, in the first screen of the page.
        const header = el.querySelector('header')!.getBoundingClientRect();
        const shown = menu().getBoundingClientRect();
        expect(shown.top).toBeCloseTo(header.bottom, 0);
        expect(shown.bottom - frame().top).toBeLessThanOrEqual(height);
        for (const link of Array.from(menu().querySelectorAll<HTMLElement>('a'))) {
          expect(link.getBoundingClientRect().right).toBeLessThanOrEqual(width);
        }
        // The one menu of the screen: one landmark named "Principal" in sight.
        expect(Array.from(el.querySelectorAll<HTMLElement>('nav[aria-label="Principal"]')).filter((nav) => nav.offsetHeight > 0)).toEqual([menu()]);

        menuButton().click();
        await show();
        expect(menuButton().getAttribute('aria-expanded')).toBe('false');
        expect(menu().offsetHeight).toBe(0);
      });
    }

    it('on a short screen closes the menu with Escape, which goes no further, and leaves the focus on its button', async () => {
      resizeScreen(740, 360);
      let heard = 0;
      const listen = (): void => void heard++;
      document.addEventListener('keydown', listen);
      menuButton().click();
      await show();
      const link = menu().querySelector<HTMLElement>('a')!;
      link.focus();

      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      await show();
      document.removeEventListener('keydown', listen);

      expect(menuButton().getAttribute('aria-expanded')).toBe('false');
      expect(menu().offsetHeight).toBe(0);
      expect(document.activeElement).toBe(menuButton());
      expect(event.defaultPrevented).toBeTrue();
      expect(heard).toBe(0);
    });

    it('keeps the tab bar of a phone of usual height after the screen, and no menu button', () => {
      resizeScreen(375, 812);
      expect(tabs().offsetHeight).toBeGreaterThan(0);
      expect(menuButton().offsetWidth).toBe(0);
      expect(menu().offsetHeight).toBe(0);
    });
  });
});

/** A screen of the menu, in the place of the real one. */
@Component({ changeDetection: ChangeDetectionStrategy.OnPush, template: '' })
class Blank {}

// The link of the screen on was told only by its colours: on the tab bar of a phone, by its hue
// alone (the primary and the muted are as light as each other), and to a screen reader not at all.
describe('Shell, the link of the screen on', () => {
  let fixture: ComponentFixture<Shell>;
  let el: HTMLElement;
  let http: HttpTestingController;

  beforeEach(async () => {
    const live: Partial<Live> = { catalogs: signal(0), settings: signal(0), connected: signal(true), start: () => undefined, stop: () => undefined };
    const reminders: Partial<Reminders> = { count: signal(0), start: () => undefined, stop: () => undefined, refresh: () => Promise.resolve(), refreshSoon: () => undefined };
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([
          { path: 'casos', component: Blank },
          { path: 'tablero', component: Blank },
        ]),
        { provide: Live, useValue: live }, { provide: Alerts, useValue: quietAlerts() }, { provide: Notices, useValue: quietNotices() },
        { provide: Reminders, useValue: reminders },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    TestBed.inject(Auth).user.set(sessionUser());
    fixture = TestBed.createComponent(Shell);
    el = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    http.expectOne('/api/auth/me').flush(sessionUser());
    answerCatalogs(http);
    await TestBed.inject(Router).navigateByUrl('/tablero');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  afterEach(() => {
    localStorage.removeItem('st.user');
    http.verify();
  });

  /** The links of a menu, by the text they show. */
  const links = (menu: string): Map<string, HTMLAnchorElement> =>
    new Map(Array.from(el.querySelectorAll<HTMLAnchorElement>(`${menu} a`), (link) => [link.textContent!.trim(), link]));

  it('says which one is the screen on, in the menu, in the tab bar and in the menu of a short screen', () => {
    for (const menu of ['aside nav', 'nav.md\\:hidden', '#short-menu']) {
      const shown = links(menu);
      expect(shown.get('Tablero')!.getAttribute('aria-current')).withContext(menu).toBe('page');
      for (const other of ['Casos', 'Dashboard', 'Configuración']) {
        expect(shown.get(other)!.hasAttribute('aria-current')).withContext(`${menu}: ${other}`).toBeFalse();
      }
    }
  });

  // A link pressed in the menu of a short screen leaves that screen: the menu closes with it.
  it('closes the menu of a short screen when one of its links is pressed, and leaves the focus on its button', async () => {
    resizeScreen(740, 360);
    const button = el.querySelector<HTMLButtonElement>('header button[aria-label="Menú"]')!;
    button.click();
    fixture.detectChanges();
    const casos = links('#short-menu').get('Casos')!;
    casos.focus();

    casos.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(TestBed.inject(Router).url).toBe('/casos');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector<HTMLElement>('#short-menu')!.offsetHeight).toBe(0);
    expect(document.activeElement).toBe(button);
    // The focus may have scrolled the test page to the shell.
    window.scrollTo(0, 0);
  });

  it('marks the tab of the screen on with a line, besides its colour', () => {
    resizeScreen(390, 844);
    const tabs = links('nav.md\\:hidden');
    expect(getComputedStyle(tabs.get('Tablero')!).boxShadow).not.toBe('none');
    expect(getComputedStyle(tabs.get('Casos')!).boxShadow).toBe('none');
  });
});

// What the person may see here: no link, no bell and no screen that would be empty or refused.
describe('Shell, for who does not have every screen', () => {
  let fixture: ComponentFixture<Shell>;
  let el: HTMLElement;
  let http: HttpTestingController;
  let refreshes: number;

  afterEach(() => {
    localStorage.removeItem('st.user');
    http.verify();
  });

  async function open(url: string, user: SessionUser): Promise<void> {
    refreshes = 0;
    const live: Partial<Live> = { catalogs: signal(0), settings: signal(0), connected: signal(true), start: () => undefined, stop: () => undefined };
    const none = signal([]);
    const reminders: Partial<Reminders> = {
      count: signal(3),
      promises: none,
      stale: none,
      overdue: none,
      staleHours: signal(48),
      promiseSoonDays: signal(2),
      start: () => undefined,
      stop: () => undefined,
      refresh: () => Promise.resolve(void refreshes++),
      refreshSoon: () => undefined,
    };
    const screens = ['casos', 'tablero', 'dashboard', 'configuracion'].map((path) => ({ path, component: Blank }));
    http = httpTestBed(provideRouter([...screens, { path: 'o/:slug', children: screens }]), { provide: Live, useValue: live }, { provide: Alerts, useValue: quietAlerts() }, { provide: Notices, useValue: quietNotices() }, { provide: Reminders, useValue: reminders });
    TestBed.inject(Auth).user.set(user);
    await TestBed.inject(Router).navigateByUrl(url);
    fixture = TestBed.createComponent(Shell);
    el = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    http.expectOne('/api/auth/me').flush(user);
    answerCatalogs(http);
    await show();
    http.match('/api/auth/spaces').forEach((request) => request.flush([]));
    await show();
  }

  async function show(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  /** What the server says the person is now, as it arrives when somebody changes their role (see Live). */
  async function become(user: SessionUser): Promise<void> {
    TestBed.inject(Auth).user.set(user);
    await show();
  }

  const links = (menu: string): string[] => Array.from(el.querySelectorAll(`${menu} a`), (link) => textOf(link));
  const bells = (): number => el.querySelectorAll('button[aria-label^="Avisos"]').length;

  it('has the links of the screens they have, in each menu, and the bell only with the cases', async () => {
    for (const [permissions, names] of [
      [['casos.ver'], ['Casos', 'Tablero', 'Configuración']],
      [['dashboard.ver'], ['Dashboard', 'Configuración']],
      [[], ['Configuración']],
    ] as const) {
      await open('/configuracion', sessionWith(permissions));
      for (const menu of ['aside nav', 'nav.md\\:hidden', '#short-menu']) expect(links(menu)).withContext(`${menu}: ${permissions.join()}`).toEqual([...names]);
      expect(bells()).withContext(permissions.join()).toBe(permissions.some((permission) => permission === 'casos.ver') ? 2 : 0);
      fixture.destroy();
      TestBed.resetTestingModule();
      localStorage.removeItem('st.user');
    }
    await open('/configuracion', sessionUser());
    expect(links('aside nav')).toEqual(['Casos', 'Tablero', 'Dashboard', 'Configuración']);
  });

  // The bell is of the cases for everybody, and says nothing else while there is no alert.
  it('counts in the bell the alerts that are new to who administers the space', async () => {
    const bell = (): HTMLElement => el.querySelector('aside button[aria-label^="Avisos"]')!;
    await open('/casos', sessionUser({ role: 'ADMIN' }));
    expect(bell().getAttribute('aria-label')).toBe('Avisos: 3 casos');
    expect(textOf(bell())).toBe('Avisos 3');

    const { unread } = TestBed.inject(Alerts) as unknown as { unread: WritableSignal<number> };
    unread.set(1);
    await show();
    expect(bell().getAttribute('aria-label')).toBe('Avisos: 4 (3 casos y 1 alerta nueva)');
    unread.set(2);
    await show();
    expect(bell().getAttribute('aria-label')).toBe('Avisos: 5 (3 casos y 2 alertas nuevas)');
    expect(textOf(bell())).toBe('Avisos 5');
    (TestBed.inject(Reminders).count as WritableSignal<number>).set(0);
    await show();
    expect(bell().getAttribute('aria-label')).toBe('Avisos: 2 alertas nuevas');
    expect(textOf(bell())).toBe('Avisos 2');
  });

  // Of everyone who may see the cases. Without any, the bell is named as it was (above).
  it('counts in the bell the cases somebody else assigned to the person, which they have not read', async () => {
    await open('/casos', sessionUser({ role: 'ADMIN' }));
    const unread = (service: unknown): WritableSignal<number> => (service as { unread: WritableSignal<number> }).unread;
    const [cases, notices, alerts] = [TestBed.inject(Reminders).count as WritableSignal<number>, unread(TestBed.inject(Notices)), unread(TestBed.inject(Alerts))];
    const named = (): (string | null)[] => Array.from(el.querySelectorAll('button[aria-label^="Avisos"]'), (button) => button.getAttribute('aria-label'));

    for (const [counts, label] of [
      [[0, 1, 0], 'Avisos: 1 asignación nueva'],
      [[0, 2, 0], 'Avisos: 2 asignaciones nuevas'],
      [[3, 1, 0], 'Avisos: 4 (3 casos y 1 asignación nueva)'],
      [[3, 2, 1], 'Avisos: 6 (3 casos, 2 asignaciones nuevas y 1 alerta nueva)'],
      [[0, 1, 2], 'Avisos: 3 (1 asignación nueva y 2 alertas nuevas)'],
      [[3, 0, 1], 'Avisos: 4 (3 casos y 1 alerta nueva)'],
      [[3, 0, 0], 'Avisos: 3 casos'],
      [[0, 0, 0], 'Avisos: 0 casos'],
    ] as const) {
      [cases, notices, alerts].forEach((unread, index) => unread.set(counts[index]));
      await show();
      // The one of the menu at the side and the one of the header of a phone.
      expect(named()).withContext(counts.join()).toEqual([label, label]);
      const total = counts[0] + counts[1] + counts[2];
      expect(textOf(el.querySelector('aside button[aria-label^="Avisos"]'))).withContext(counts.join()).toBe(total ? `Avisos ${total}` : 'Avisos');
    }
  });

  it('takes the person out of a screen their role no longer has, and says why', async () => {
    const norte = { space: SPACES['norte'], multiSpace: true };
    await open('/o/norte/tablero?caso=SOP-00012', sessionWith(['casos.ver', 'dashboard.ver'], norte));
    await become(sessionWith(['dashboard.ver'], norte));

    expect(TestBed.inject(Router).url).toBe('/o/norte/dashboard');
    expect(toasts()).toEqual(['Tu rol cambió: ya no puedes ver esa pantalla.']);
    expect(links('aside nav')).toEqual(['Dashboard', 'Configuración']);
  });

  it('leaves them where they are when they still have the screen', async () => {
    await open('/dashboard', sessionWith(['casos.ver', 'dashboard.ver']));
    await become(sessionWith(['dashboard.ver']));
    expect(TestBed.inject(Router).url).toBe('/dashboard');
    expect(toasts()).toEqual([]);
  });

  it('closes the reminders with the cases, and asks for them again as they come back', async () => {
    await open('/dashboard', sessionWith(['casos.ver', 'dashboard.ver']));
    el.querySelector<HTMLButtonElement>('aside button[aria-label^="Avisos"]')!.click();
    await show();
    expect(el.querySelector('app-reminders-panel')).not.toBeNull();
    expect(refreshes).toBe(0);

    await become(sessionWith(['dashboard.ver']));
    expect(el.querySelector('app-reminders-panel')).toBeNull();
    expect(refreshes).toBe(1);
    await become(sessionWith(['casos.ver', 'dashboard.ver']));
    expect(refreshes).toBe(2);
    expect(bells()).toBe(2);
  });
});

// Whose cases are on screen, and the way to others, only where there are others. A team alone in its
// installation has the frame it always had: the same words, the same stops of the Tab key.
describe('Shell, the space it is in', () => {
  let fixture: ComponentFixture<Shell>;
  let el: HTMLElement;
  let http: HttpTestingController;

  afterEach(() => {
    http.verify();
    localStorage.removeItem('st.user');
    localStorage.removeItem('st.space.1');
    // The focus may have scrolled the test page to the shell.
    window.scrollTo(0, 0);
  });

  async function show(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  /**
   * The shell at `url`, in the session of `user`, whom the server says is `now`. `spaces`: theirs,
   * where the shell asks for them.
   */
  async function open(url: string, user: SessionUser, { now = user, spaces }: { now?: SessionUser; spaces?: SpaceSummary[] } = {}): Promise<void> {
    const live: Partial<Live> = { catalogs: signal(0), settings: signal(0), connected: signal(true), start: () => undefined, stop: () => undefined };
    const reminders: Partial<Reminders> = { count: signal(0), start: () => undefined, stop: () => undefined, refresh: () => Promise.resolve(), refreshSoon: () => undefined };
    const screens = ['casos', 'tablero', 'configuracion'].map((path) => ({ path, component: Blank }));
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([...screens, { path: 'espacios', component: Blank }, { path: 'consola', component: Blank }, { path: 'o/:slug', children: screens }]),
        { provide: Live, useValue: live }, { provide: Alerts, useValue: quietAlerts() }, { provide: Notices, useValue: quietNotices() },
        { provide: Reminders, useValue: reminders },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    TestBed.inject(Auth).user.set(user);
    await TestBed.inject(Router).navigateByUrl(url);
    fixture = TestBed.createComponent(Shell);
    el = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    http.expectOne('/api/auth/me').flush(now);
    answerCatalogs(http);
    await show();
    if (spaces) http.expectOne('/api/auth/spaces').flush(spaces);
    await show();
  }

  const bothSpaces = [listedSpace('norte'), listedSpace('sur')];
  const banner = (): HTMLElement | null => el.querySelector('section[aria-label="Espacio"]');
  /** What the row of the space says, and what its link is called. */
  const bannerSays = (): string[] => Array.from(banner()!.querySelectorAll('p, a'), textOf);
  const seen = (element: HTMLElement): boolean => element.getClientRects().length > 0;
  /** What the Tab key stops at, in the order it does, by what each one is called. */
  const stops = (): string[] =>
    Array.from(el.querySelectorAll<HTMLElement>('a[href], button, input, [tabindex="0"]'))
      .filter(seen)
      .map((stop) => stop.getAttribute('aria-label') ?? textOf(stop));
  const addresses = (): (string | null)[] => Array.from(el.querySelectorAll('aside nav a'), (link) => link.getAttribute('href'));

  describe('in an installation with a single one', () => {
    for (const user of [sessionUser(), sessionUser({ superadmin: true, role: 'ADMIN' })]) {
      const who = user.superadmin ? 'a superadmin who is a member of it' : 'a member';

      it(`is not named anywhere for ${who}, and nothing is asked about others`, async () => {
        await open('/casos', user);

        expect(textOf(el.querySelector('[data-space]'))).toBe('Casos técnicos');
        expect(banner()).toBeNull();
        expect(el.textContent).not.toContain('Cambiar de espacio');
        expect(addresses()).toEqual(['/casos', '/tablero', '/dashboard', '/configuracion']);
        expect(TestBed.inject(Router).url).toBe('/casos');
      });

      it(`leaves ${who} the same stops of the Tab key`, async () => {
        await open('/casos', user);
        const theme = TestBed.inject(Theme).dark() ? 'Tema claro' : 'Tema oscuro';
        const screens = ['Casos', 'Tablero', 'Dashboard', 'Configuración'];
        // All there is of the spaces for a team alone: only its superadmin has it.
        const console = user.superadmin ? ['Consola'] : [];

        resizeScreen(1280, 720);
        expect(stops()).toEqual(['Saltar al contenido', ...screens, 'Avisos: 0 casos', 'Ayuda sobre En vivo', ...console, theme, 'Salir']);
        resizeScreen(390, 844);
        expect(stops()).toEqual(['Saltar al contenido', ...console, 'Avisos: 0 casos', theme, 'Salir', ...screens]);
        // On its side the header has no room for it: it is with the screens, in the menu.
        resizeScreen(740, 360);
        expect(stops()).toEqual(['Saltar al contenido', 'Avisos: 0 casos', theme, 'Salir', 'Menú']);
        el.querySelector<HTMLButtonElement>('header button[aria-label="Menú"]')!.click();
        await show();
        expect(Array.from(el.querySelectorAll('#short-menu a'), textOf)).toEqual([...screens, ...console]);
      });
    }

    // Somebody created the second one while the tab was closed: the address goes on as the ones of a space do.
    it('goes on in the one it was in when there is a second one now', async () => {
      await open('/casos?caso=SOP-00012', memberOf('norte', { multiSpace: false }), { now: memberOf('norte'), spaces: bothSpaces });

      expect(TestBed.inject(Router).url).toBe('/o/norte/casos?caso=SOP-00012');
      expect(textOf(el.querySelector('[data-space]'))).toBe('Equipo Norte');
      expect(addresses()[0]).toBe('/o/norte/casos');
    });
  });

  describe('in an installation with several', () => {
    it('is named in the menu, whose links stay in it, with the way to another one', async () => {
      await open('/o/norte/tablero', memberOf('norte'), { spaces: bothSpaces });
      resizeScreen(1280, 720);

      expect(textOf(el.querySelector('[data-space]'))).toBe('Equipo Norte');
      expect(addresses()).toEqual(['/o/norte/casos', '/o/norte/tablero', '/o/norte/dashboard', '/o/norte/configuracion']);
      expect(el.querySelector('aside nav a[aria-current=page]')?.textContent?.trim()).toBe('Tablero');
      // Said once: the row of a phone is not in the page.
      expect(seen(banner()!)).toBeFalse();
      expect(stops().slice(-3)[0]).toBe('Cambiar de espacio');

      el.querySelector<HTMLAnchorElement>('aside a[href="/espacios"]')!.click();
      await show();
      expect(TestBed.inject(Router).url).toBe('/espacios');
    });

    it('is named under the header of a phone, with the way to another one at hand', async () => {
      await open('/o/norte/casos', memberOf('norte'), { spaces: bothSpaces });
      resizeScreen(390, 844);

      expect(seen(banner()!)).toBeTrue();
      expect(bannerSays()).toEqual(['Equipo Norte', 'Cambiar de espacio']);
      expect(banner()!.querySelector('a')!.getAttribute('href')).toBe('/espacios');
    });

    it('offers no other one to a member of this one only', async () => {
      await open('/o/norte/casos', memberOf('norte'), { spaces: [listedSpace('norte')] });

      expect(bannerSays()).toEqual(['Equipo Norte']);
      expect(el.textContent).not.toContain('Cambiar de espacio');
    });
  });

  // They may be in a space that is not theirs: it is said on every screen, whatever its width.
  describe('for a superadmin', () => {
    const superadmin = memberOf('sur', { superadmin: true, viaSuperadmin: true, role: 'ADMIN', spaceRole: null });

    it('has the way to the console in the menu, and once on a phone, where it is said they are there as one', async () => {
      await open('/o/sur/casos', superadmin);
      const links = (): HTMLAnchorElement[] => Array.from(el.querySelectorAll<HTMLAnchorElement>('a[href="/consola"]')).filter(seen);

      resizeScreen(1280, 720);
      expect(links().map(textOf)).toEqual(['Consola', 'Ir a la consola']);
      resizeScreen(390, 844);
      expect(links().map(textOf)).toEqual(['Ir a la consola']);
      links()[0].click();
      await show();
      expect(TestBed.inject(Router).url).toBe('/consola');
    });

    for (const width of [320, 1280]) {
      it(`says where they are, and the way out, on a screen of ${width} px`, async () => {
        await open('/o/sur/casos', superadmin);
        resizeScreen(width, 844);

        expect(seen(banner()!)).toBeTrue();
        expect(bannerSays()).toEqual(['Estás en Equipo Sur como superadmin', 'Ir a la consola', 'Salir del espacio']);
        const out = Array.from(banner()!.querySelectorAll('a'));
        expect(out.map((link) => link.getAttribute('href'))).toEqual(['/consola', '/espacios']);
        for (const link of out) expect(link.offsetHeight).toBeGreaterThanOrEqual(24);
      });
    }

    it('also in the only space of the installation, when they are not a member of it', async () => {
      await open('/o/espacio-1/casos', sessionUser({ superadmin: true, viaSuperadmin: true, role: 'ADMIN', spaceRole: null }));
      expect(bannerSays()).toEqual(['Estás en Espacio 1 como superadmin', 'Ir a la consola', 'Salir del espacio']);
      expect(addresses()[0]).toBe('/o/espacio-1/casos');
    });
  });

  // 400 % of zoom, and the smallest phones: the longest name there can be takes more lines, and nothing runs off.
  it('fits the width of the smallest screen with a name that does not break by itself', async () => {
    const name = 'CorporaciónÑanduríQuíntupleZafiroDeLaSierraYDeLaCosta';
    const space = { id: 11, slug: 'norte', name };
    for (const user of [memberOf('norte', { space }), memberOf('norte', { space, superadmin: true, role: 'ADMIN' })]) {
      await open('/o/norte/casos', user, user.superadmin ? {} : { spaces: bothSpaces });
      for (const [width, height] of [
        [320, 200],
        [320, 568],
        [768, 600],
      ]) {
        resizeScreen(width, height);
        const where = `${width} × ${height}`;
        for (const part of Array.from(el.querySelectorAll<HTMLElement>('section[aria-label="Espacio"], section[aria-label="Espacio"] *, [data-space]')).filter(seen)) {
          expect(part.getBoundingClientRect().right).withContext(where).toBeLessThanOrEqual(width);
        }
        const box = el.querySelector<HTMLElement>('[data-space]')!;
        if (seen(box)) expect(box.getBoundingClientRect().right).withContext(where).toBeLessThanOrEqual(224);
      }
      http.verify();
      TestBed.resetTestingModule();
    }
    await open('/casos', sessionUser());
  });
});
