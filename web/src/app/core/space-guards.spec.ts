import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, RouterOutlet, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { nextTask, toasts } from '../testing/screen';
import { sessionWith } from '../testing/space';
import { GONE, NOT_FOUND } from '../testing/spaces';
import { SPACES, memberOf, sessionAnswer, sessionUser, withoutSpace } from '../testing/users';
import type { SessionUser } from './api';
import { RELOAD_TAB } from './auth';
import { authInterceptor } from './auth-interceptor';
import { OPEN_URL } from './space';
import { changePasswordGuard, homeRedirect, legacySpaceRedirect, permissionGuard, spaceGuard, spacesGuard, superadminGuard } from './space-guards';

@Component({ imports: [RouterOutlet], changeDetection: ChangeDetectionStrategy.OnPush, template: '<router-outlet />' })
class Frame {}

@Component({ changeDetection: ChangeDetectionStrategy.OnPush, template: '' })
class Screen {}

// The addresses of the app with its guards, as app.routes.ts has them, and nothing on its screens.
describe('The guards of the spaces', () => {
  let router: Router;
  let http: HttpTestingController;
  let opened: jasmine.Spy<(url: string) => void>;

  /** A browser in the session of `user`, on no screen yet. */
  async function start(user: SessionUser | null): Promise<void> {
    if (user) localStorage.setItem('st.user', JSON.stringify(user));
    opened = jasmine.createSpy('openUrl');
    const screens = [
      { path: 'casos', canActivate: [permissionGuard('casos.ver')], component: Screen },
      { path: 'tablero', canActivate: [permissionGuard('casos.ver')], component: Screen },
      { path: 'dashboard', canActivate: [permissionGuard('dashboard.ver')], component: Screen },
      { path: 'configuracion', component: Screen },
    ];
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        provideRouter([
          { path: 'login', component: Screen },
          { path: 'espacios', canActivate: [spacesGuard], component: Screen },
          { path: 'cambiar-contrasena', canActivate: [changePasswordGuard], component: Screen },
          { path: 'consola', canActivate: [superadminGuard], component: Frame, children: [{ path: 'usuarios', component: Screen }] },
          { path: 'o/:slug', canActivate: [spaceGuard], component: Frame, children: [{ path: '', pathMatch: 'full', redirectTo: 'casos' }, ...screens] },
          { path: '', pathMatch: 'full', canActivate: [homeRedirect], children: [] },
          { path: '', canActivate: [legacySpaceRedirect], component: Frame, children: screens },
        ]),
        { provide: OPEN_URL, useValue: opened },
        { provide: RELOAD_TAB, useValue: () => undefined },
      ],
    });
    router = TestBed.inject(Router);
    http = TestBed.inject(HttpTestingController);
    await RouterTestingHarness.create();
  }

  afterEach(() => {
    http.verify();
    for (const key of ['st.user', 'st.token', 'st.session', 'st.space.1']) localStorage.removeItem(key);
  });

  /** Goes to `url`, and returns where that ends once `answer` has answered what it asks on the way. */
  async function goTo(url: string, answer: () => void = () => undefined): Promise<string> {
    const arrived = router.navigateByUrl(url);
    await nextTask();
    answer();
    await arrived;
    await nextTask();
    return router.url;
  }

  /** What the last navigation carried, for the screen it arrived at. */
  const carried = (): unknown => router.lastSuccessfulNavigation?.extras.state;

  /** The answer to who the person is in the space `slug`. */
  const visit = (slug: string, user: SessionUser | null) => (): void => {
    const read = http.expectOne({ method: 'GET', url: '/api/auth/me' });
    expect(read.request.headers.get('X-Space')).toBe(slug);
    if (user) read.flush(user);
    else read.flush(GONE, NOT_FOUND);
  };

  // Not a single address of a team alone in its installation changes, and nothing is asked on the way.
  describe('in an installation with a single space', () => {
    beforeEach(() => start(sessionUser()));

    it('leave the addresses without a space as they always were', async () => {
      expect(await goTo('/casos?caso=SOP-00012')).toBe('/casos?caso=SOP-00012');
      expect(await goTo('/tablero')).toBe('/tablero');
      expect(await goTo('/')).toBe('/casos');
      expect(await goTo('/?olvidados=1')).toBe('/casos?olvidados=1');
    });

    it('have no spaces to choose from', async () => {
      expect(await goTo('/espacios')).toBe('/casos');
    });

    // From an installation that had more, or from somebody else's.
    it('take the space out of an address that names the only one', async () => {
      expect(await goTo('/o/espacio-1/tablero?promesa=due')).toBe('/tablero?promesa=due');
    });

    it('say that the one of an address is not there, and stay in the only one', async () => {
      expect(await goTo('/o/norte/casos', visit('norte', null))).toBe('/casos');
      expect(toasts()).toEqual([GONE.message]);
    });
  });

  describe('in an installation with several', () => {
    it('show the screens of the space the address names', async () => {
      await start(memberOf('norte'));
      expect(await goTo('/o/norte/tablero')).toBe('/o/norte/tablero');
      expect(await goTo('/o/norte')).toBe('/o/norte/casos');
      expect(localStorage.getItem('st.space.1')).toBe('norte');
    });

    // A link saved, or sent, before there were several.
    it('take an address without a space to the one the person is in, with the rest as it was', async () => {
      await start(memberOf('norte'));
      expect(await goTo('/casos?caso=SOP-00012')).toBe('/o/norte/casos?caso=SOP-00012');
      expect(await goTo('/')).toBe('/o/norte/casos');
    });

    it('take it to the one they last used in this browser when they are in none', async () => {
      localStorage.setItem('st.space.1', 'sur');
      await start(withoutSpace());
      expect(await goTo('/tablero?promesa=due', visit('sur', memberOf('sur')))).toBe('/o/sur/tablero?promesa=due');
    });

    it('have them choose when they used none, or it is not there any more, and say where they were going', async () => {
      await start(withoutSpace());
      expect(await goTo('/casos?caso=SOP-00012')).toBe('/espacios');
      expect(carried()).toEqual({ returnUrl: '/casos?caso=SOP-00012' });

      localStorage.setItem('st.space.1', 'sur');
      expect(await goTo('/tablero', visit('sur', null))).toBe('/espacios');
      expect(localStorage.getItem('st.space.1')).toBeNull();
      // They did not ask for that one: nothing is said of it.
      expect(toasts()).toEqual([]);
    });

    it('have them choose after the login, and at the start', async () => {
      localStorage.setItem('st.space.1', 'sur');
      await start(withoutSpace());
      expect(await goTo('/')).toBe('/espacios');
    });

    it('take the person to the space of an address they were not in', async () => {
      await start(memberOf('norte'));
      expect(await goTo('/o/sur/casos?caso=SOP-00001', visit('sur', memberOf('sur')))).toBe('/o/sur/casos?caso=SOP-00001');
      expect(opened).not.toHaveBeenCalled();
    });

    // The Back button, from the space the document is of to one before: its catalogs are of the first.
    it('open another document for another space than the one on screen', async () => {
      await start(memberOf('norte'));
      await goTo('/o/norte/casos');
      void router.navigateByUrl('/o/sur/tablero');
      await nextTask();
      visit('sur', memberOf('sur'))();
      await nextTask();

      expect(opened).toHaveBeenCalledOnceWith('/o/sur/tablero');
      expect(router.url).toBe('/o/norte/casos');
    });

    it('say that the space of an address is not there, the same for one that never was, and have them choose', async () => {
      await start(memberOf('norte'));
      expect(await goTo('/o/nadie/casos', visit('nadie', null))).toBe('/espacios');
      expect(toasts()).toEqual([GONE.message]);
    });

    it('have them choose, and remember the address, when the server does not say', async () => {
      await start(memberOf('norte'));
      const url = await goTo('/o/sur/casos', () => http.expectOne('/api/auth/me').flush(null, { status: 503, statusText: 'Service Unavailable' }));
      expect(url).toBe('/espacios');
      expect(carried()).toEqual({ returnUrl: '/o/sur/casos' });
    });
  });

  // Who may not see what a screen shows lands on the first one they have: no screen asks for data it will not get.
  describe('for a role that does not open every screen', () => {
    const NO_CASE = 'No tienes permiso para ver los casos de este enlace. Un administrador puede dártelo.';

    it('take the person to the first screen they have, and say nothing: they asked for nothing in particular', async () => {
      await start(sessionWith(['dashboard.ver']));
      for (const url of ['/', '/casos', '/tablero', '/espacios', '/casos?olvidados=1']) expect(await goTo(url)).withContext(url).toBe('/dashboard');
      expect(await goTo('/configuracion')).toBe('/configuracion');
      expect(toasts()).toEqual([]);
    });

    it('have Configuración for who has no other, where their account is', async () => {
      await start(sessionWith([]));
      for (const url of ['/', '/casos', '/dashboard']) expect(await goTo(url)).withContext(url).toBe('/configuracion');
      expect(toasts()).toEqual([]);
    });

    it('say why to who follows the link of a case', async () => {
      await start(sessionWith(['dashboard.ver'], { space: SPACES['norte'], multiSpace: true }));
      expect(await goTo('/casos?caso=SOP-00012')).toBe('/o/norte/dashboard');
      expect(toasts()).toEqual([NO_CASE]);
    });

    it('let them into the ones they have', async () => {
      await start(sessionWith(['casos.ver']));
      expect(await goTo('/tablero')).toBe('/tablero');
      expect(await goTo('/')).toBe('/casos');
      expect(await goTo('/dashboard')).toBe('/casos');
    });

    // Their role is another one in each space: what counts is the one of the space of the address.
    it('go by the role they have in the space of the address', async () => {
      await start(memberOf('norte'));
      expect(await goTo('/o/sur/casos', visit('sur', sessionWith(['dashboard.ver'], { space: SPACES['sur'], multiSpace: true })))).toBe('/o/sur/dashboard');
    });
  });

  describe('of the console', () => {
    it('let a superadmin in, in a space, in the only one or in none, and ask nothing', async () => {
      for (const user of [memberOf('norte', { superadmin: true }), sessionUser({ superadmin: true }), withoutSpace({ superadmin: true })]) {
        await start(user);
        expect(await goTo('/consola/usuarios')).toBe('/consola/usuarios');
        http.verify();
        TestBed.resetTestingModule();
      }
      await start(null);
    });

    it('send anybody else to where they work', async () => {
      await start(memberOf('norte', { role: 'ADMIN' }));
      expect(await goTo('/consola/usuarios')).toBe('/o/norte/casos');
      TestBed.resetTestingModule();
      await start(sessionUser());
      expect(await goTo('/consola')).toBe('/casos');
    });
  });

  // Until they do, the API answers nothing else to them.
  describe('for who has to change the password the console gave them', () => {
    for (const url of ['/casos?caso=SOP-00012', '/o/norte/tablero', '/espacios', '/', '/consola/usuarios']) {
      it(`go to change it from ${url}, with nothing asked, and remember it`, async () => {
        await start(memberOf('norte', { mustChangePassword: true, superadmin: true }));
        expect(await goTo(url)).toBe('/cambiar-contrasena');
        expect(carried()).toEqual({ returnUrl: url, userId: null });
        // A reload lands there again.
        expect(await goTo('/cambiar-contrasena')).toBe('/cambiar-contrasena');
      });
    }

    it('have nobody else change it there', async () => {
      await start(memberOf('norte'));
      expect(await goTo('/cambiar-contrasena')).toBe('/o/norte/casos');
    });
  });

  describe('without a session', () => {
    for (const url of ['/casos?caso=SOP-00012', '/o/norte/tablero', '/espacios', '/', '/consola/usuarios', '/cambiar-contrasena']) {
      it(`go to the login from ${url}, and remember it`, async () => {
        await start(null);
        expect(await goTo(url)).toBe('/login');
        expect(carried()).toEqual({ returnUrl: url, userId: null });
      });
    }

    it('go to the login when it turns out to be over on the way, and remember the address', async () => {
      await start(memberOf('norte'));
      const url = await goTo('/o/sur/casos', () => http.expectOne('/api/auth/me').flush({ message: 'La sesión terminó' }, { status: 401, statusText: 'Unauthorized' }));
      expect(url).toBe('/login');
      expect(carried()).toEqual({ returnUrl: '/o/sur/casos', userId: 1 });
    });
  });

  // The first load after the update: the cookie comes first, and says which spaces there are.
  describe('with the session of the version before', () => {
    beforeEach(() => localStorage.setItem('st.token', 'token-viejo'));
    const old = { id: 1, username: 'ana', name: 'Ana', role: 'AGENT' } as unknown as SessionUser;

    it('wait for the cookie, and go where that session is', async () => {
      await start(old);
      const answer = (user: SessionUser) => (): void => http.expectOne('/api/auth/session').flush(sessionAnswer(user));
      expect(await goTo('/casos', answer(sessionUser()))).toBe('/casos');

      localStorage.setItem('st.token', 'token-viejo');
      TestBed.resetTestingModule();
      await start(old);
      expect(await goTo('/casos?caso=12', answer(memberOf('norte')))).toBe('/o/norte/casos?caso=12');
    });

    // As always without a server: the screen opens, and says what fails.
    it('open the screen when the server does not answer', async () => {
      await start(old);
      const url = await goTo('/casos', () => http.expectOne('/api/auth/session').error(new ProgressEvent('error')));
      expect(url).toBe('/casos');
      expect(localStorage.getItem('st.token')).toBe('token-viejo');
    });

    it('go to the login when it is over', async () => {
      await start(old);
      const url = await goTo('/tablero', () => http.expectOne('/api/auth/session').flush({ message: 'La sesión terminó' }, { status: 401, statusText: 'Unauthorized' }));
      expect(url).toBe('/login');
      expect(carried()).toEqual({ returnUrl: '/tablero', userId: 1 });
    });
  });
});
