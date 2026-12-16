import type { HttpTestingController } from '@angular/common/http/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import type { SessionUser, SpaceSummary } from '../../core/api';
import { Auth, RELOAD_TAB } from '../../core/auth';
import { OPEN_URL } from '../../core/space';
import { STATUS_DELAY_MS } from '../../core/status';
import { httpTestBed } from '../../testing/http';
import { buttonIn, isDisabled, said } from '../../testing/screen';
import { GONE, NOT_FOUND, listedSpace } from '../../testing/spaces';
import { textOf } from '../../testing/text';
import { memberOf, withoutSpace } from '../../testing/users';
import { resizeScreen } from '../../testing/viewport';
import { SpaceSelectorPage } from './space-selector';

const DOWN = { status: 503, statusText: 'Service Unavailable' };

describe('SpaceSelectorPage', () => {
  let http: HttpTestingController;
  let opened: jasmine.Spy<(url: string) => void>;
  let fixture: ComponentFixture<SpaceSelectorPage>;
  let el: HTMLElement;

  beforeEach(() => {
    opened = jasmine.createSpy('openUrl');
    http = httpTestBed(provideRouter([]), { provide: OPEN_URL, useValue: opened }, { provide: RELOAD_TAB, useValue: () => undefined });
  });

  afterEach(() => {
    http.verify();
    localStorage.removeItem('st.user');
  });

  function render(): void {
    fixture.detectChanges();
    flushMicrotasks();
    fixture.detectChanges();
  }

  /** The page, with its list still on its way. */
  function create(user: SessionUser = withoutSpace()): void {
    TestBed.inject(Auth).user.set(user);
    fixture = TestBed.createComponent(SpaceSelectorPage);
    el = fixture.nativeElement as HTMLElement;
    render();
    tick(STATUS_DELAY_MS);
    render();
  }

  const listRead = () => http.expectOne({ method: 'GET', url: '/api/auth/spaces' });

  function open(spaces: SpaceSummary[], user?: SessionUser): void {
    create(user);
    listRead().flush(spaces);
    tick();
    render();
  }

  const items = (): HTMLElement[] => Array.from(el.querySelectorAll<HTMLElement>('ul[aria-label="Espacios"] > li'));
  const entry = (name: string): HTMLButtonElement => {
    const button = items()
      .find((item) => textOf(item).includes(name))
      ?.querySelector('button');
    if (!button) throw new Error(`"${name}" cannot be entered`);
    return button;
  };
  /** The lines of what an element says: each one on its own in the page. */
  const linesOf = (element: HTMLElement): string[] =>
    Array.from(element.querySelectorAll<HTMLElement>('div, p, span'))
      .filter((part) => !part.childElementCount)
      .map(textOf);
  const toConsole = (): HTMLAnchorElement | null => el.querySelector('a[href="/consola"]');
  const status = (): string => textOf(el.querySelector('[role=status]'));
  function click(target: HTMLElement): void {
    target.click();
    render();
  }

  it('lists the spaces of the person by name, with their role in each one, and says who they are', fakeAsync(() => {
    open([listedSpace('norte'), listedSpace('sur', { role: 'Administrador' })]);

    expect(textOf(el.querySelector('main h1'))).toBe('Elige un espacio');
    expect(el.textContent).toContain('Entraste como Ana');
    expect(items().map(linesOf)).toEqual([
      ['Equipo Norte', 'Agente'],
      ['Equipo Sur', 'Administrador'],
    ]);
  }));

  // The form of the login, or the menu, had the focus, and is gone.
  it('starts with the focus on its heading, and says that it is loading', fakeAsync(() => {
    create();
    expect(document.activeElement).toBe(el.querySelector('h1'));
    expect(status()).toBe('Cargando los espacios…');

    listRead().flush([listedSpace('norte')]);
    tick();
    render();
    expect(status()).toBe('');
    expect(document.activeElement).toBe(el.querySelector('h1'));
  }));

  it('leaves the space the person was in, in this tab', fakeAsync(() => {
    open([listedSpace('norte'), listedSpace('sur')], memberOf('norte'));
    expect(TestBed.inject(Auth).user()?.space).toBeNull();
  }));

  it('enters the one that is pressed, as a document of its own, once', fakeAsync(() => {
    open([listedSpace('norte'), listedSpace('sur')]);
    const button = entry('Equipo Sur');
    button.focus();
    click(button);

    expect(status()).toBe('Entrando…');
    expect(isDisabled(entry('Equipo Norte'))).toBeTrue();
    expect(document.activeElement).toBe(button);
    click(entry('Equipo Norte'));
    const sent = http.expectOne({ method: 'POST', url: '/api/auth/space' });
    expect(sent.request.body).toEqual({ slug: 'sur' });
    sent.flush(memberOf('sur'));
    tick();
    render();

    expect(opened).toHaveBeenCalledOnceWith('/o/sur/casos');
    // While the new document comes nothing can be pressed again.
    expect(isDisabled(button)).toBeTrue();
  }));

  it('goes on to the screen the person was going to', fakeAsync(() => {
    // The navigation that brought the person here.
    Object.assign(TestBed.inject(Router), { currentNavigation: () => ({ extras: { state: { returnUrl: '/casos?caso=SOP-00012' } } }) });
    open([listedSpace('norte'), listedSpace('sur')]);
    click(entry('Equipo Norte'));
    http.expectOne('/api/auth/space').flush(memberOf('norte'));
    tick();

    expect(opened).toHaveBeenCalledOnceWith('/o/norte/casos?caso=SOP-00012');
  }));

  it('says why it could not enter, and reads the list again', fakeAsync(() => {
    open([listedSpace('norte'), listedSpace('sur')]);
    const button = entry('Equipo Sur');
    button.focus();
    click(button);
    http.expectOne('/api/auth/space').flush(GONE, NOT_FOUND);
    tick();
    render();

    expect(said()).toEqual([GONE.message]);
    expect(textOf(el.querySelector('.alert-error'))).toBe(GONE.message);
    expect(isDisabled(entry('Equipo Norte'))).toBeFalse();
    listRead().flush([listedSpace('norte')]);
    tick();
    render();
    expect(items().map(linesOf)).toEqual([['Equipo Norte', 'Agente']]);
    // The one that had the focus is gone.
    expect(document.activeElement).toBe(el.querySelector('h1'));
  }));

  describe('a suspended space', () => {
    it('says so to a member, who cannot go in', fakeAsync(() => {
      open([listedSpace('norte'), listedSpace('sur', { status: 'SUSPENDED', enter: false })]);
      const suspended = items()[1];

      expect(linesOf(suspended)).toEqual(['Equipo Sur', 'Agente', 'Suspendido', 'No puedes entrar mientras esté suspendido.']);
      expect(suspended.querySelector('button, a')).toBeNull();
    }));

    it('lets a superadmin in, and says so too', fakeAsync(() => {
      open([listedSpace('sur', { status: 'SUSPENDED', role: null })], withoutSpace({ superadmin: true }));

      expect(linesOf(entry('Equipo Sur'))).toEqual(['Equipo Sur', 'Como superadmin', 'Suspendido']);
    }));
  });

  describe('with no space', () => {
    it('tells a superadmin that there is none yet, and has the way to make the first one', fakeAsync(() => {
      open([], withoutSpace({ superadmin: true }));
      expect(el.textContent).toContain('Todavía no hay espacios. Crea el primero en la consola.');
      expect(toConsole()?.classList).toContain('btn-primary');
    }));

    it('tells anyone else that they are in none, and who can help', fakeAsync(() => {
      open([]);
      expect(el.textContent).toContain('Tu usuario no pertenece a ningún espacio. Pide a un administrador que te agregue a uno.');
      expect(toConsole()).toBeNull();
    }));
  });

  it('has the way to the console for a superadmin, whatever spaces there are, and for nobody else', fakeAsync(() => {
    open([listedSpace('norte')], withoutSpace({ superadmin: true }));
    expect(textOf(toConsole())).toBe('Consola de superadmin');
    expect(toConsole()?.getAttribute('href')).toBe('/consola');

    TestBed.inject(Auth).user.set(withoutSpace());
    render();
    expect(toConsole()).toBeNull();
  }));

  it('offers to try again when the list cannot be read, and keeps the focus on the way', fakeAsync(() => {
    create();
    listRead().flush(null, DOWN);
    tick();
    render();
    const message = 'No se pudieron cargar tus espacios: El servidor no está disponible. Intenta de nuevo en un momento.';
    expect(textOf(el.querySelector('.alert-error'))).toBe(message);
    expect(said()).toEqual([message]);

    const retry = buttonIn(el, 'Reintentar');
    retry.focus();
    click(retry);
    expect(isDisabled(retry)).toBeTrue();
    expect(el.querySelector('.alert-error')).toBeNull();
    listRead().flush(null, DOWN);
    tick();
    render();
    expect(document.activeElement).toBe(retry);
    expect(said()).toEqual([message]);

    click(retry);
    listRead().flush([listedSpace('norte')]);
    tick();
    render();
    expect(items().length).toBe(1);
    expect(document.activeElement).toBe(el.querySelector('h1'));
  }));

  it('lets the person log out instead', fakeAsync(() => {
    spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    open([listedSpace('norte')]);
    click(buttonIn(el, 'Salir'));
    tick();
    http.expectOne({ method: 'POST', url: '/api/auth/logout' }).flush(null);
    tick();

    expect(TestBed.inject(Auth).user()).toBeNull();
  }));

  // Drawn for real, with the stylesheet of the app, and names that do not break by themselves.
  describe('on the screen', () => {
    const long = 'CorporaciónÑanduríQuíntupleZafiroDeLaSierraYDeLaCosta';
    const many = Array.from({ length: 12 }, (_, index) => listedSpace('norte', { id: 100 + index, name: `${long} ${index}`, role: 'Supervisor de la mesa de ayuda' }));

    for (const [width, height] of [
      [320, 200],
      [390, 844],
      [1280, 720],
    ]) {
      it(`fits a screen of ${width} × ${height}, and every space can be reached`, fakeAsync(() => {
        resizeScreen(width, height);
        open([...many, listedSpace('sur', { status: 'SUSPENDED', enter: false, name: long })]);

        const main = el.querySelector('main')!;
        expect(main.scrollWidth).toBeLessThanOrEqual(width);
        for (const item of items()) {
          const box = item.getBoundingClientRect();
          expect(box.left).toBeGreaterThanOrEqual(0);
          expect(box.right).toBeLessThanOrEqual(width);
          expect(item.scrollWidth).toBeLessThanOrEqual(item.clientWidth);
        }
        // A finger can hit each one (44 px), and the page scrolls to the last.
        for (const button of Array.from(el.querySelectorAll<HTMLElement>('li button'))) expect(button.offsetHeight).toBeGreaterThanOrEqual(44);
        expect(main.scrollHeight).toBe(main.clientHeight);
      }));
    }
  });
});
