import { Location } from '@angular/common';
import { HttpErrorResponse, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { nextTask, toasts } from '../testing/screen';
import { sessionWith } from '../testing/space';
import { GONE, NOT_FOUND, listedSpace } from '../testing/spaces';
import { SPACES, memberOf, sessionUser, withoutSpace as choosing } from '../testing/users';
import type { SessionUser } from './api';
import { Auth, RELOAD_TAB } from './auth';
import { authInterceptor } from './auth-interceptor';
import { OPEN_URL, SpaceSession, spaceProblem, withoutSpace } from './space';

describe('withoutSpace', () => {
  it('is the address as it is in a single space, with everything that follows', () => {
    expect(withoutSpace('/o/norte/casos?caso=SOP-00012')).toBe('/casos?caso=SOP-00012');
    expect(withoutSpace('/o/norte/tablero#hoy')).toBe('/tablero#hoy');
    expect(withoutSpace('/casos?olvidados=1')).toBe('/casos?olvidados=1');
    // Only the address of a space names one.
    expect(withoutSpace('/otros/norte')).toBe('/otros/norte');
  });

  it('is the list of cases for the home of a space, or of the app', () => {
    for (const home of ['/o/norte', '/', '']) expect(withoutSpace(home)).withContext(home).toBe('/casos');
    for (const home of ['/o/norte?promesa=due', '/?promesa=due']) expect(withoutSpace(home)).withContext(home).toBe('/casos?promesa=due');
  });
});

describe('spaceProblem', () => {
  it('is what the API says of the space, and nothing for any other error', () => {
    expect(spaceProblem(new HttpErrorResponse({ status: 404, error: GONE }))).toBe('SPACE_NOT_FOUND');
    expect(spaceProblem(new HttpErrorResponse({ status: 409, error: { code: 'SPACE_REQUIRED' } }))).toBe('SPACE_REQUIRED');
    for (const error of [{ message: 'El caso no existe' }, null, 'Not Found']) expect(spaceProblem(new HttpErrorResponse({ status: 404, error }))).toBeNull();
    expect(spaceProblem(new Error('otra cosa'))).toBeNull();
  });
});

describe('SpaceSession', () => {
  let space: SpaceSession;
  let auth: Auth;
  let http: HttpTestingController;
  let opened: jasmine.Spy<(url: string) => void>;
  let reloaded: jasmine.Spy<() => void>;
  let navigate: jasmine.Spy;

  /** A tab of `user`. */
  function open(user: SessionUser): void {
    localStorage.setItem('st.user', JSON.stringify(user));
    opened = jasmine.createSpy('openUrl');
    reloaded = jasmine.createSpy('reloadTab');
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: OPEN_URL, useValue: opened },
        { provide: RELOAD_TAB, useValue: reloaded },
      ],
    });
    space = TestBed.inject(SpaceSession);
    auth = TestBed.inject(Auth);
    http = TestBed.inject(HttpTestingController);
    navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
  }

  afterEach(() => {
    http.verify();
    for (const key of ['st.user', 'st.space.1']) localStorage.removeItem(key);
  });

  /** A read of the user of the session, on its way. `slug`: the space it names. */
  function userRead(slug: string | null) {
    const read = http.expectOne({ method: 'GET', url: '/api/auth/me' });
    expect(read.request.headers.get('X-Space')).toBe(slug);
    return read;
  }

  // A team alone in its installation: nothing on its screens, in its addresses or in its requests tells of spaces.
  describe('in an installation with a single space', () => {
    it('is in it without naming it anywhere', () => {
      open(sessionUser());

      expect(space.active()?.name).toBe('Espacio 1');
      expect(space.slug()).toBeNull();
      expect(space.link('/casos?caso=SOP-00012')).toBe('/casos?caso=SOP-00012');
      expect([space.needed(), space.canSwitch(), space.asSuperadmin()]).toEqual([false, false, false]);
      expect(space.show('/casos')).toBeTrue();
      expect(space.lastUsed()).toBeNull();
    });

    it('is the same for a superadmin who is a member of it', () => {
      open(sessionUser({ superadmin: true, role: 'ADMIN' }));

      expect(space.slug()).toBeNull();
      expect([space.canSwitch(), space.asSuperadmin()]).toEqual([false, false]);
    });

    // The API does not put them in by itself: their requests name it.
    it('names it for a superadmin who is not a member of it', () => {
      open(sessionUser({ superadmin: true, role: 'ADMIN', spaceRole: null, viaSuperadmin: true }));

      expect(space.slug()).toBe('espacio-1');
      expect(space.link('/casos')).toBe('/o/espacio-1/casos');
      expect([space.canSwitch(), space.asSuperadmin()]).toEqual([true, true]);
    });

    it('asks only who the person is when it reads them again', async () => {
      open(sessionUser());
      space.show('/casos');
      const read = space.refresh();
      userRead(null).flush(sessionUser({ role: 'ADMIN' }));
      await read;

      expect(auth.can('usuarios.gestionar')).toBeTrue();
      expect(JSON.parse(localStorage.getItem('st.user')!)).toEqual(sessionUser({ role: 'ADMIN' }));
      expect(opened).not.toHaveBeenCalled();
      // And nothing of the spaces: http.verify() after each test.
    });
  });

  describe('in an installation with several', () => {
    it('names the one of the tab in its addresses', () => {
      open(memberOf('norte'));

      expect(space.slug()).toBe('norte');
      expect(space.link('/tablero')).toBe('/o/norte/tablero');
      expect(space.asSuperadmin()).toBeFalse();
    });

    it('tells a superadmin that they are in as one, a member of it or not', () => {
      open(memberOf('norte', { superadmin: true, role: 'ADMIN' }));
      expect([space.asSuperadmin(), space.canSwitch()]).toEqual([true, true]);
    });

    it('has to be told one before anything else', () => {
      open(choosing());

      expect(space.needed()).toBeTrue();
      expect(space.slug()).toBeNull();
    });

    it('offers another one to a member of more than one, and nothing to a member of one', async () => {
      for (const [theirs, offered] of [
        [[listedSpace('norte')], false],
        [[listedSpace('norte'), listedSpace('sur', { status: 'SUSPENDED', enter: false })], true],
      ] as const) {
        open(memberOf('norte'));
        const read = space.refresh();
        userRead('norte').flush(memberOf('norte'));
        await read;
        http.expectOne({ method: 'GET', url: '/api/auth/spaces' }).flush(theirs);
        await nextTask();

        expect(space.canSwitch()).withContext(`${theirs.length}`).toBe(offered);
        http.verify();
        TestBed.resetTestingModule();
      }
      open(memberOf('norte'));
    });
  });

  // Each screen asks for the permission of what it shows; Configuración has the account of everybody.
  it('has the screens the role of the person opens, and starts on the first one', () => {
    const everything = ['/casos', '/tablero', '/dashboard', '/configuracion'];
    for (const [user, screens] of [
      [sessionUser(), everything],
      [sessionUser({ role: 'ADMIN' }), everything],
      [sessionWith([], { superadmin: true, permissions: sessionUser({ role: 'ADMIN' }).permissions }), everything],
      [sessionWith(['casos.ver']), ['/casos', '/tablero', '/configuracion']],
      [sessionWith(['dashboard.ver', 'exportar']), ['/dashboard', '/configuracion']],
      [sessionWith([]), ['/configuracion']],
    ] as const) {
      open(user);
      expect(space.screens().map(({ path }) => path)).withContext(user.permissions.join()).toEqual([...screens]);
      expect(space.home()).toBe(screens[0]);
      TestBed.resetTestingModule();
    }
    open(sessionWith(['dashboard.ver'], { space: SPACES['norte'], multiSpace: true }));
    expect(space.home()).toBe('/o/norte/dashboard');
    expect([space.can('dashboard.ver'), space.can('casos.ver')]).toEqual([true, false]);
    auth.user.set(sessionUser());
    expect([space.home(), space.can('casos.ver')]).toEqual(['/casos', true]);
  });

  describe('going into one', () => {
    it('opens it on the first screen the person has there', async () => {
      open(choosing());
      const entering = space.enter('sur');
      http.expectOne('/api/auth/space').flush(sessionWith(['dashboard.ver'], { space: SPACES['sur'], multiSpace: true }));
      await entering;
      expect(opened).toHaveBeenCalledOnceWith('/o/sur/dashboard');
    });

    it('opens it as a document of its own, as the server says the person is there', async () => {
      open(choosing());
      const entering = space.enter('sur');
      const sent = http.expectOne({ method: 'POST', url: '/api/auth/space' });
      expect(sent.request.body).toEqual({ slug: 'sur' });
      sent.flush(memberOf('sur', { role: 'ADMIN' }));
      await entering;

      expect(opened).toHaveBeenCalledOnceWith('/o/sur/casos');
      // What the new document starts with.
      expect(JSON.parse(localStorage.getItem('st.user')!)).toEqual(memberOf('sur', { role: 'ADMIN' }));
    });

    it('goes on to the screen the person was going to, unless it is of another space', async () => {
      for (const [returnUrl, url] of [
        ['/casos?caso=SOP-00012', '/o/sur/casos?caso=SOP-00012'],
        ['/o/sur/tablero', '/o/sur/tablero'],
        ['/o/norte/tablero', '/o/sur/casos'],
        ['/', '/o/sur/casos'],
      ]) {
        open(choosing());
        const entering = space.enter('sur', returnUrl);
        http.expectOne('/api/auth/space').flush(memberOf('sur'));
        await entering;
        expect(opened).withContext(returnUrl).toHaveBeenCalledOnceWith(url);
        TestBed.resetTestingModule();
      }
      open(choosing());
    });

    // Only one is left, and the person is in it as in any single one.
    it('names nothing when it is the only one left', async () => {
      open(choosing());
      const entering = space.enter('sur');
      http.expectOne('/api/auth/space').flush(memberOf('sur', { multiSpace: false }));
      await entering;

      expect(opened).toHaveBeenCalledOnceWith('/casos');
    });

    it('stays where it was when the server says no', async () => {
      open(choosing());
      const entering = space.enter('sur');
      http.expectOne('/api/auth/space').flush(GONE, NOT_FOUND);

      await expectAsync(entering).toBeRejected();
      expect(opened).not.toHaveBeenCalled();
      expect(space.needed()).toBeTrue();
    });
  });

  // The API lets nobody keep its answers, and so it should be: but a tab that took one of another space would work in it.
  it('does not go into another space than the one it asked for', async () => {
    open(choosing());
    const visited = space.visit('sur');
    userRead('sur').flush(memberOf('norte'));

    await expectAsync(visited).toBeRejected();
    expect(space.needed()).toBeTrue();
    expect(JSON.parse(localStorage.getItem('st.user')!)).toEqual(choosing());
  });

  // The catalogs, the filters and the live updates of a document are of one space.
  it('shows the screens of one space in a document, and opens another one for any other', async () => {
    open(memberOf('norte'));
    expect(space.show('/o/norte/casos')).toBeTrue();
    expect(space.lastUsed()).toBe('norte');
    expect(space.show('/o/norte/tablero')).toBeTrue();

    auth.user.set(memberOf('sur'));
    let answered = false;
    const other = space.show('/o/sur/casos?caso=SOP-00001');
    void Promise.resolve(other).then(() => (answered = true));
    await nextTask();

    expect(opened).toHaveBeenCalledOnceWith('/o/sur/casos?caso=SOP-00001');
    // Nothing more is drawn in this one, which is about to go.
    expect(answered).toBeFalse();
  });

  // The back-forward cache. The browsers of Playwright do not have it, so only here is it tried.
  describe('a document that comes back with "Atrás" as it was left', () => {
    const comesBack = (persisted: boolean) => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted }));

    it('loads again when it was left for another space, chosen or on the way to a screen', async () => {
      open(choosing());
      const entering = space.enter('sur');
      http.expectOne('/api/auth/space').flush(memberOf('sur'));
      await entering;
      expect(reloaded).not.toHaveBeenCalled();
      comesBack(true);
      expect(reloaded).toHaveBeenCalledTimes(1);
      TestBed.resetTestingModule();

      open(memberOf('norte'));
      space.show('/o/norte/casos');
      // Somebody else logged in on this tab, in the space where they work.
      auth.user.set(memberOf('sur'));
      void space.show('/o/sur/casos');
      comesBack(true);
      expect(reloaded).toHaveBeenCalledTimes(1);
    });

    it('stays as it is when the person left it by themselves, or when it only loads', async () => {
      open(memberOf('norte'));
      space.show('/o/norte/casos');
      comesBack(true);
      expect(reloaded).not.toHaveBeenCalled();

      auth.user.set(memberOf('sur'));
      void space.show('/o/sur/casos');
      comesBack(false);
      expect(reloaded).not.toHaveBeenCalled();
    });
  });

  describe('reading the person again', () => {
    // Somebody created the second space while this tab was open in the only one.
    it('goes on in the one the tab is in when there is now more than one to choose from', async () => {
      open(memberOf('norte', { multiSpace: false }));
      space.show('/casos');
      const read = space.refresh();
      userRead(null).flush(choosing());
      await nextTask();
      userRead('norte').flush(memberOf('norte'));
      await read;

      expect(space.slug()).toBe('norte');
      expect(opened).not.toHaveBeenCalled();
      http.expectOne('/api/auth/spaces').flush([]);
    });

    // Their only space is another one: the API went on answering, of the other one.
    it('opens the new one when their only space is not the one on screen', async () => {
      open(memberOf('norte', { multiSpace: false }));
      space.show('/casos');
      const read = space.refresh();
      userRead(null).flush(memberOf('sur'));
      await read;

      expect(opened).toHaveBeenCalledOnceWith('/o/sur/casos');
    });

    it('stays in the one the tab is in when the answer is of another', async () => {
      open(memberOf('norte'));
      space.show('/o/norte/casos');
      const read = space.refresh();
      userRead('norte').flush(memberOf('sur'));

      await expectAsync(read).toBeRejected();
      expect(space.slug()).toBe('norte');
      expect(opened).not.toHaveBeenCalled();
    });

    it('leaves one that is gone, also when nothing named it', async () => {
      open(memberOf('norte', { multiSpace: false }));
      const read = space.refresh();
      userRead(null).flush(choosing());
      await nextTask();
      userRead('norte').flush(GONE, NOT_FOUND);

      await expectAsync(read).toBeRejected();
      expect(navigate).toHaveBeenCalledOnceWith('/espacios');
      expect(toasts()).toEqual([GONE.message]);
      expect(space.needed()).toBeTrue();
    });

    it('leaves a session that ended while it was read ended', async () => {
      open(sessionUser());
      const read = space.refresh();
      const sent = userRead(null);
      auth.ended();
      sent.flush(sessionUser({ role: 'ADMIN' }));
      await read;

      expect(auth.user()).toBeNull();
      expect(localStorage.getItem('st.user')).toBeNull();
    });

    it('goes to change the password the console gave them', async () => {
      open(sessionUser());
      space.show('/casos');
      const read = space.refresh();
      userRead(null).flush(sessionUser({ mustChangePassword: true }));
      await read;

      expect(navigate).toHaveBeenCalledOnceWith('/cambiar-contrasena', jasmine.anything());
    });

    it('asks nothing without a session', async () => {
      open(sessionUser());
      auth.user.set(null);
      await space.refresh();
      http.expectNone('/api/auth/me');
    });
  });

  describe('out of one', () => {
    it('is left only in this tab to choose another: the next one opens where the person was', () => {
      open(memberOf('norte', { role: 'ADMIN' }));
      space.leave();

      expect(space.needed()).toBeTrue();
      expect(auth.user()?.name).toBe('Ana');
      expect(auth.can('casos.ver')).toBeFalse();
      expect(JSON.parse(localStorage.getItem('st.user')!)).toEqual(memberOf('norte', { role: 'ADMIN' }));
    });

    it('that is gone is forgotten, for the next load too', () => {
      open(memberOf('norte'));
      space.show('/o/norte/casos');
      const gone = new HttpErrorResponse({ status: 404, error: GONE });
      space.lost('norte', gone);
      space.lost('norte', gone);

      expect(navigate).toHaveBeenCalledOnceWith('/espacios');
      expect(toasts()).toEqual([GONE.message]);
      expect(space.lastUsed()).toBeNull();
      expect((JSON.parse(localStorage.getItem('st.user')!) as SessionUser).space).toBeNull();
    });

    // The console is of no space, whether it is reached from a screen of one or is what this load opens.
    describe('a superadmin goes to the console', () => {
      const boss = memberOf('norte', { superadmin: true, role: 'ADMIN' });
      const at = (path: string): void => {
        TestBed.overrideProvider(Location, { useValue: { path: () => path } });
      };

      it('and leaves the one that has to be named, only in this tab', () => {
        open(boss);
        expect(space.active()?.slug).toBe('norte');
        space.toConsole();

        expect(space.active()).toBeNull();
        expect(auth.user()?.superadmin).toBeTrue();
        expect(JSON.parse(localStorage.getItem('st.user')!)).toEqual(boss);
      });

      it('and stays in the only one, which nothing names, for the way back', () => {
        open(sessionUser({ superadmin: true, role: 'ADMIN' }));
        space.toConsole();
        expect(space.active()?.slug).toBe('espacio-1');
      });

      it('in no space from the start, when the page loads there', () => {
        for (const [path, slug] of [['/consola/usuarios', null], ['/consola', null], ['/consolas', 'norte'], ['/o/norte/casos', 'norte']] as const) {
          at(path);
          open(boss);
          expect(space.slug()).withContext(path).toBe(slug);
          http.verify();
          TestBed.resetTestingModule();
        }
        // Nobody else is let in (see superadminGuard): they go back to where they were.
        at('/consola');
        open(memberOf('norte'));
        expect(space.slug()).toBe('norte');
      });
    });

    // An answer to a request of the space the tab was in before.
    it('is not lost for what is said of another one', () => {
      open(memberOf('norte'));
      space.lost('sur', new HttpErrorResponse({ status: 404, error: GONE }));

      expect(space.active()?.slug).toBe('norte');
      expect(navigate).not.toHaveBeenCalled();
    });
  });
});
