import { HttpClient, HttpErrorResponse, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { nextTask, toasts } from '../testing/screen';
import { CHANGE_FIRST } from '../testing/spaces';
import { SPACE_ROLES, memberOf, sessionAnswer, sessionUser, withoutSpace } from '../testing/users';
import type { Permission, SessionUser } from './api';
import { Auth, RELOAD_TAB, needsSpace, passwordPending } from './auth';
import { authInterceptor } from './auth-interceptor';

const ana = sessionUser({ name: 'Ana Torres' });
const luis = sessionUser({ id: 2, username: 'luis', name: 'Luis Mora' });

/** Takes away what this browser keeps of a session. */
const forget = (): void => ['st.user', 'st.session', 'st.token'].forEach((key) => localStorage.removeItem(key));
/** The user of a session, as a login leaves them in the storage. */
const store = (user: object): void => localStorage.setItem('st.user', JSON.stringify(user));
/** Who the next load of this browser would start as. */
const stored = (): unknown => JSON.parse(localStorage.getItem('st.user') ?? 'null');

const DENIED = { status: 401, statusText: 'Unauthorized' };
/** The API's 401 for a session that is over (api/src/common/auth.ts). */
const OVER = { statusCode: 401, error: 'Unauthorized', message: 'La sesión terminó o no es válida. Vuelve a ingresar.' };

/** This tab, opened on whatever session the browser has. */
function open(reload: () => void = () => undefined): { auth: Auth; http: HttpTestingController; navigate: jasmine.Spy } {
  TestBed.configureTestingModule({
    providers: [provideHttpClient(withInterceptors([authInterceptor])), provideHttpClientTesting(), provideRouter([]), { provide: RELOAD_TAB, useValue: reload }],
  });
  return {
    auth: TestBed.inject(Auth),
    http: TestBed.inject(HttpTestingController),
    // The login and the other screens have no route here.
    navigate: spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true),
  };
}

// Every tab of a browser has the same cookie, and the same user stored.
describe('Auth, with the same browser open in another tab', () => {
  let reload: jasmine.Spy<() => void>;
  let auth: Auth;

  afterEach(forget);

  /** What the browser tells this tab when another one changed that key of the storage. */
  function told(key: string | null): void {
    window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage }));
  }

  function start(user: SessionUser | null): void {
    forget();
    if (user) store(user);
    reload = jasmine.createSpy('reload');
    ({ auth } = open(reload));
  }

  it('starts on the session the browser has', () => {
    start(ana);
    expect(auth.user()).toEqual(ana);
    expect(reload).not.toHaveBeenCalled();
  });

  it('loads again when the other tab logs out', () => {
    start(ana);
    localStorage.removeItem('st.user');
    told('st.user');

    expect(reload).toHaveBeenCalled();
  });

  // This tab would go on showing Ana, and every request of it would read and write as Luis.
  it('loads again when the other tab logs in as someone else', () => {
    start(ana);
    store(luis);
    told('st.user');

    expect(reload).toHaveBeenCalled();
  });

  it('loads again when the storage of the browser is emptied', () => {
    start(ana);
    forget();
    told(null);

    expect(reload).toHaveBeenCalled();
  });

  // The same person, with a newer cookie: nothing on screen is anyone else's.
  it('goes on when the other tab logs in again as the same user, or changes the password', () => {
    start(ana);
    localStorage.setItem('st.session', '7');
    told('st.session');
    store(ana);
    told('st.user');

    expect(reload).not.toHaveBeenCalled();
    expect(auth.user()).toEqual(ana);
  });

  it('goes on when the other tab stores anything else: its theme, its columns', () => {
    start(ana);
    localStorage.setItem('st.theme', 'dark');
    told('st.theme');
    localStorage.removeItem('st.theme');
    told('st.theme');

    expect(reload).not.toHaveBeenCalled();
  });

  it('on the login screen, loads again when the other tab logs in: the browser has a session now', () => {
    start(null);
    expect(auth.user()).toBeNull();

    // Half of a login is still nobody.
    localStorage.setItem('st.session', '1');
    told('st.session');
    expect(reload).not.toHaveBeenCalled();

    store(luis);
    told('st.user');
    expect(reload).toHaveBeenCalled();
  });

  // Another tab read the same user again: this one goes on, with what that one learned.
  it('takes the role another tab read for the same user in the same space, without loading again', () => {
    start(memberOf('norte'));
    store(memberOf('norte', { role: 'ADMIN' }));
    told('st.user');

    expect(auth.can('usuarios.gestionar')).toBeTrue();
    expect(reload).not.toHaveBeenCalled();
  });

  // An administrator there can be an agent here, and the addresses of this tab name its own space.
  it('keeps its own space while the other tab works in another one', () => {
    start(memberOf('norte'));
    store(memberOf('sur', { role: 'ADMIN' }));
    told('st.user');

    expect(auth.user()).toEqual(memberOf('norte'));
    expect(reload).not.toHaveBeenCalled();
  });

  it('is not taken into a space by another tab while it chooses one', () => {
    start(withoutSpace());
    store(memberOf('sur'));
    told('st.user');

    expect(auth.user()?.space).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it('stops listening once it is gone', () => {
    start(ana);
    TestBed.resetTestingModule();
    forget();
    told('st.user');

    expect(reload).not.toHaveBeenCalled();
  });
});

// What the screens show depends on it: an agent does not see what only an administrator may use.
describe('Auth, what the session may do', () => {
  const admin = sessionUser({ name: 'Ana Torres', role: 'ADMIN' });
  const PERMISSIONS: readonly Permission[] = [
    'casos.ver',
    'casos.editar',
    'casos.cerrar',
    'casos.archivar',
    'catalogos.editar',
    'usuarios.gestionar',
    'config.sla',
    'config.ia',
    'importar',
    'exportar',
    'dashboard.ver',
  ];
  /** The permissions an agent does not have. */
  const ADMINISTRATION: readonly Permission[] = ['usuarios.gestionar', 'config.sla', 'config.ia'];
  let auth: Auth;

  afterEach(forget);

  function start(user: object): void {
    store(user);
    ({ auth } = open());
  }

  const allowed = (): Permission[] => PERMISSIONS.filter((permission) => auth.can(permission));

  it('is everything for an administrator, all but the users and the settings for an agent, and nothing without a session', () => {
    start(admin);
    expect(allowed()).toEqual([...PERMISSIONS]);
    expect(auth.isSpaceAdmin()).toBeTrue();

    auth.user.set(ana);
    expect(allowed()).toEqual(PERMISSIONS.filter((permission) => !ADMINISTRATION.includes(permission)));
    expect(auth.isSpaceAdmin()).toBeFalse();

    auth.user.set(null);
    expect(allowed()).toEqual([]);
    expect(auth.isSpaceAdmin()).toBeFalse();
  });

  // A role of the space's own has no key, and no role to guess anything from.
  it('is exactly what the server says for any other role', () => {
    start(sessionUser({ role: null, spaceRole: { id: 50, name: 'Supervisor', systemKey: null }, permissions: ['casos.ver', 'config.sla'] }));

    expect(allowed()).toEqual(['casos.ver', 'config.sla']);
    expect(auth.isSpaceAdmin()).toBeFalse();
  });

  // The logo goes with the role, not with a permission: a superadmin may change it wherever they are.
  it('is that of an administrator of the space for a superadmin, a member of it or not', () => {
    start(sessionUser({ superadmin: true, permissions: [...PERMISSIONS] }));
    expect(auth.isSpaceAdmin()).toBeTrue();

    auth.user.set(sessionUser({ superadmin: true, viaSuperadmin: true, role: 'ADMIN', spaceRole: null }));
    expect(allowed()).toEqual([...PERMISSIONS]);
    expect(auth.isSpaceAdmin()).toBeTrue();
  });

  it('is nothing before a space is chosen', () => {
    start(withoutSpace());
    expect(allowed()).toEqual([]);
    expect(needsSpace(auth.user()!)).toBeTrue();
  });

  // The first load after the update, until the server is read: nobody loses a tab meanwhile.
  describe('in a session stored before there were permissions', () => {
    const before = { id: 1, username: 'ana', name: 'Ana Torres' };

    for (const { systemKey, permissions } of SPACE_ROLES) {
      it(`is what the role of ${systemKey} lets do, and no space has to be chosen`, () => {
        start({ ...before, role: systemKey });

        expect(auth.user()).toEqual(jasmine.objectContaining({ ...before, role: systemKey, space: null, multiSpace: false }));
        expect(allowed()).toEqual(permissions);
        expect(auth.isSpaceAdmin()).toBe(systemKey === 'ADMIN');
        expect(needsSpace(auth.user()!)).toBeFalse();
      });
    }

    // Stored by a version without roles: nothing says it is an administrator until the server does.
    it('is that of an agent without a role either', () => {
      start(before);

      expect(auth.user()?.id).toBe(1);
      expect(allowed()).toEqual(PERMISSIONS.filter((permission) => !ADMINISTRATION.includes(permission)));
      expect(auth.isSpaceAdmin()).toBeFalse();
    });
  });
});

describe('Auth, the login', () => {
  afterEach(forget);

  it('keeps who logged in, and nothing that opens their session', async () => {
    const { auth, http } = open();
    const login = auth.login('ana', 'clave-de-ana');
    const sent = http.expectOne({ method: 'POST', url: '/api/auth/login' });
    expect(sent.request.body).toEqual({ username: 'ana', password: 'clave-de-ana' });
    // Should a server answer the token too, it stays nowhere.
    sent.flush({ ...sessionAnswer(ana), token: 'token-de-ana' });
    await login;

    expect(auth.user()).toEqual(ana);
    expect(stored()).toEqual(ana);
    expect(JSON.stringify({ ...localStorage })).not.toContain('token-de-ana');
    http.verify();
  });

  it('leaves the space to be chosen when the server says there are several', async () => {
    const { auth, http } = open();
    const login = auth.login('ana', 'clave-de-ana');
    http.expectOne('/api/auth/login').flush({ ...sessionAnswer(withoutSpace()), spaces: [] });
    await login;

    expect(auth.user()).toEqual(withoutSpace());
    expect(needsSpace(auth.user()!)).toBeTrue();
  });
});

// A session of the version that kept a token in this browser goes on without logging in again.
describe('Auth, with the token the version before left in this browser', () => {
  let auth: Auth;
  let http: HttpTestingController;
  let navigate: jasmine.Spy;

  beforeEach(() => {
    localStorage.setItem('st.token', 'token-viejo');
    store({ id: 1, username: 'ana', name: 'Ana Torres', role: 'AGENT' });
    ({ auth, http, navigate } = open());
  });

  afterEach(() => {
    http.verify();
    forget();
  });

  /** The change of the token for the cookie, on its way. */
  const exchange = () => http.expectOne({ method: 'POST', url: '/api/auth/session' });

  it('changes it for the cookie before the first request, once for all of them, and forgets it', async () => {
    const client = TestBed.inject(HttpClient);
    const seen: unknown[] = [];
    client.get('/api/users').subscribe((value) => seen.push(value));
    client.get('/api/companies').subscribe((value) => seen.push(value));
    // Neither leaves before the cookie is there.
    http.expectNone('/api/users');

    const sent = exchange();
    expect(sent.request.headers.get('Authorization')).toBe('Bearer token-viejo');
    expect(sent.request.headers.get('X-Soporte-Client')).toBe('web');
    sent.flush(sessionAnswer(ana));
    await nextTask();

    for (const url of ['/api/users', '/api/companies']) {
      const request = http.expectOne(url);
      expect(request.request.headers.has('Authorization')).toBeFalse();
      request.flush([]);
    }
    expect(seen).toEqual([[], []]);
    expect(localStorage.getItem('st.token')).toBeNull();
    expect(auth.user()).toEqual(ana);
    expect(stored()).toEqual(ana);
    expect(auth.opened()).toBeNull();
  });

  it('goes to the login when that session is over', async () => {
    const opened = auth.opened();
    exchange().flush(OVER, DENIED);

    await expectAsync(opened!).toBeRejected();
    expect(auth.user()).toBeNull();
    expect(localStorage.getItem('st.token')).toBeNull();
    expect(navigate).toHaveBeenCalledOnceWith('/login', jasmine.anything());
  });

  // The server was restarting: the next request tries again.
  it('keeps it when the server does not answer, and the request that waited fails with that', async () => {
    let status = 0;
    TestBed.inject(HttpClient)
      .get('/api/users')
      .subscribe({ error: (error: { status: number }) => (status = error.status) });
    exchange().flush(null, { status: 503, statusText: 'Service Unavailable' });
    await nextTask();

    expect(status).toBe(503);
    expect(localStorage.getItem('st.token')).toBe('token-viejo');
    expect(auth.user()?.id).toBe(1);
    expect(navigate).not.toHaveBeenCalled();

    const opened = auth.opened();
    exchange().flush(sessionAnswer(ana));
    await opened;
    expect(localStorage.getItem('st.token')).toBeNull();
  });

  it('leaves alone what another tab did first', async () => {
    const opened = auth.opened();
    const sent = exchange();
    localStorage.removeItem('st.token');
    store(memberOf('sur'));
    sent.flush(OVER, DENIED);
    await opened;

    expect(navigate).not.toHaveBeenCalled();
    expect(stored()).toEqual(memberOf('sur'));
  });

  it('is nobody without the user of that session, and forgets the token', () => {
    TestBed.resetTestingModule();
    localStorage.removeItem('st.user');
    localStorage.setItem('st.token', 'token-viejo');
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])] });
    auth = TestBed.inject(Auth);

    expect(auth.user()).toBeNull();
    expect(localStorage.getItem('st.token')).toBeNull();
    expect(auth.opened()).toBeNull();
  });
});

describe('Auth, "Salir"', () => {
  let auth: Auth;
  let http: HttpTestingController;
  let navigate: jasmine.Spy;

  beforeEach(() => {
    store(ana);
    ({ auth, http, navigate } = open());
  });

  afterEach(() => {
    http.verify();
    forget();
  });

  const logout = () => http.expectOne({ method: 'POST', url: '/api/auth/logout' });

  it('has the API take the cookie away, and goes to the login, with no screen to come back to', async () => {
    const left = auth.logout();
    // Pressed twice: once.
    void auth.logout();
    await nextTask();
    expect(auth.user()).toEqual(ana);
    logout().flush(null, { status: 204, statusText: 'No Content' });
    await left;

    expect(auth.user()).toBeNull();
    expect(stored()).toBeNull();
    expect(navigate).toHaveBeenCalledOnceWith('/login');
  });

  // Only the API can delete the cookie: the next one to open this browser would be in the session of Ana.
  it('stays, and says so, when the API does not answer', async () => {
    const left = auth.logout();
    await nextTask();
    logout().error(new ProgressEvent('error'));
    await left;

    expect(auth.user()).toEqual(ana);
    expect(navigate).not.toHaveBeenCalled();
    expect(toasts()).toEqual(['No se pudo cerrar la sesión: No hay conexión con el servidor']);
  });

  it('waits for a change of password under way, whose answer would put a cookie back', async () => {
    const change = auth.changePassword('clave-vieja', 'clave-nueva-1');
    const left = auth.logout();
    await nextTask();
    http.expectNone('/api/auth/logout');

    http.expectOne('/api/auth/password').flush({});
    await change;
    await nextTask();
    logout().flush(null);
    await left;
    expect(auth.user()).toBeNull();
  });
});

describe('Auth, when the session is over', () => {
  afterEach(forget);

  it('goes to the login once, which comes back to the screen for the same person', () => {
    store(ana);
    const { auth, navigate } = open();
    spyOnProperty(TestBed.inject(Router), 'url').and.returnValue('/casos?caso=SOP-00012');

    auth.ended();
    auth.ended();

    expect(navigate).toHaveBeenCalledOnceWith('/login', { state: { returnUrl: '/casos?caso=SOP-00012', userId: 1 } });
    expect(auth.user()).toBeNull();
    expect(stored()).toBeNull();
  });
});

// The API ends every session of the person, and renews the cookie of the one that changed it.
describe('Auth, the change of password', () => {
  afterEach(forget);

  it('says to the requests refused meanwhile, here and in the other tabs, that there is a new cookie', async () => {
    store(ana);
    const { auth, http } = open();
    const before = auth.renewals();

    const change = auth.changePassword('clave-vieja', 'clave-nueva-1');
    const refused = auth.renewed(before);
    const sent = http.expectOne({ method: 'POST', url: '/api/auth/password' });
    expect(sent.request.body).toEqual({ current: 'clave-vieja', next: 'clave-nueva-1' });
    sent.flush({});
    await change;

    expect(await refused).toBeTrue();
    expect(auth.renewals()).toBe(before + 1);
    // One sent after the change, and refused, has no newer cookie to go with.
    expect(await auth.renewed(auth.renewals())).toBeFalse();
    expect(auth.user()).toEqual(ana);
  });

  it('renews nothing when the password is refused, and the session goes on', async () => {
    store(ana);
    const { auth, http } = open();
    const before = auth.renewals();
    const change = auth.changePassword('otra', 'clave-nueva-1');
    http.expectOne('/api/auth/password').flush({ message: 'La contraseña actual no es correcta' }, { status: 400, statusText: 'Bad Request' });

    await expectAsync(change).toBeRejected();
    expect(auth.renewals()).toBe(before);
    expect(auth.user()).toEqual(ana);
  });
});

// A superadmin gave them the one they have, in the console.
describe('Auth, with a password to change', () => {
  afterEach(forget);

  const pending = { ...ana, mustChangePassword: true };

  it('goes to change it once, whatever was on screen, and comes back to it', () => {
    store(ana);
    const { auth, navigate } = open();
    spyOnProperty(TestBed.inject(Router), 'url').and.returnValue('/casos?caso=SOP-00012');

    auth.mustChange();
    auth.mustChange();

    expect(navigate).toHaveBeenCalledOnceWith('/cambiar-contrasena', { state: { returnUrl: '/casos?caso=SOP-00012', userId: 1 } });
    // For the next load too: it lands there again.
    expect(auth.user()).toEqual(pending);
    expect(stored()).toEqual(pending);
  });

  // That tab logged in with it, or was told by the API.
  it('goes to change it when another tab knows it is due, and stays there', () => {
    store(ana);
    const { auth, navigate } = open();
    store(pending);
    window.dispatchEvent(new StorageEvent('storage', { key: 'st.user', storageArea: localStorage }));
    expect(navigate).toHaveBeenCalledOnceWith('/cambiar-contrasena', jasmine.anything());

    navigate.calls.reset();
    spyOnProperty(TestBed.inject(Router), 'url').and.returnValue('/cambiar-contrasena');
    auth.mustChange();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('has nothing to change without a session', () => {
    const { auth, navigate } = open();
    auth.mustChange();
    expect(navigate).not.toHaveBeenCalled();
    expect(auth.user()).toBeNull();
  });

  it('is done once they change it, and not when it is refused', async () => {
    store(pending);
    const { auth, http } = open();
    const refused = auth.changePassword('otra', 'clave-nueva-1');
    http.expectOne('/api/auth/password').flush({ message: 'La contraseña actual no es correcta' }, { status: 400, statusText: 'Bad Request' });
    await expectAsync(refused).toBeRejected();
    expect(auth.user()).toEqual(pending);

    const change = auth.changePassword('clave-dada', 'clave-nueva-1');
    http.expectOne('/api/auth/password').flush({});
    await change;
    expect(auth.user()).toEqual(ana);
    expect(stored()).toEqual(ana);
  });

  it('is not asked of a session stored before there was such a thing', () => {
    store({ ...ana, mustChangePassword: undefined });
    expect(open().auth.user()?.mustChangePassword).toBeFalse();
  });
});

describe('passwordPending', () => {
  it('is what the API says of it, and nothing for any other refusal', () => {
    expect(passwordPending(new HttpErrorResponse({ status: 403, error: CHANGE_FIRST }))).toBeTrue();
    expect(passwordPending(new HttpErrorResponse({ status: 403, error: { message: 'No tienes permiso para hacer esto' } }))).toBeFalse();
    expect(passwordPending(new HttpErrorResponse({ status: 403, error: null }))).toBeFalse();
    expect(passwordPending(new Error('403'))).toBeFalse();
  });
});
