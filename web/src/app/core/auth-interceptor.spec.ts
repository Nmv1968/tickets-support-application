import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import type { HttpErrorResponse } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import type { TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { CHANGE_FIRST, CONFLICT, FORBIDDEN, GONE, NOT_FOUND, REQUIRED } from '../testing/spaces';
import { nextTask, toasts } from '../testing/screen';
import { memberOf, sessionUser } from '../testing/users';
import { Api } from './api';
import type { SessionUser } from './api';
import { Auth, RELOAD_TAB } from './auth';
import { authInterceptor } from './auth-interceptor';
import { CLIENT_ID } from './client-id';

const DENIED = { status: 401, statusText: 'Unauthorized' };
/** The API's 401 for a session that is over (api/src/common/auth.ts). */
const OVER = { statusCode: 401, error: 'Unauthorized', message: 'La sesión terminó o no es válida. Vuelve a ingresar.' };

describe('authInterceptor', () => {
  let auth: Auth;
  let http: HttpTestingController;
  let client: HttpClient;
  let navigate: jasmine.Spy;

  /** A tab of `user`. */
  function open(user: SessionUser): void {
    localStorage.setItem('st.user', JSON.stringify(user));
    TestBed.configureTestingModule({
      providers: [provideHttpClient(withInterceptors([authInterceptor])), provideHttpClientTesting(), provideRouter([]), { provide: RELOAD_TAB, useValue: () => undefined }],
    });
    auth = TestBed.inject(Auth);
    http = TestBed.inject(HttpTestingController);
    client = TestBed.inject(HttpClient);
    navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
  }

  afterEach(() => {
    http.verify();
    for (const key of ['st.user', 'st.session', 'st.space.1']) localStorage.removeItem(key);
  });

  /** What a GET ends with, filled in as it ends: its answer, or the status of its error. */
  const outcome = (path: string): { value?: unknown; status?: number } => {
    const seen: { value?: unknown; status?: number } = {};
    client.get(path).subscribe({
      next: (value) => (seen.value = value),
      error: (error: HttpErrorResponse) => (seen.status = error.status),
    });
    return seen;
  };
  const refuse = (request: TestRequest): void => request.flush(OVER, DENIED);

  describe('what each request carries', () => {
    /** The headers a request left with. */
    function headersOf(method: string, url: string, headers: Record<string, string> = {}) {
      client.request(method, url, { headers }).subscribe();
      const sent = http.expectOne({ method, url });
      sent.flush(null);
      return sent.request.headers;
    }

    it('is that the web sends it, and which tab, and no token', () => {
      open(sessionUser());
      const headers = headersOf('POST', '/api/tickets');
      expect(headers.get('X-Soporte-Client')).toBe('web');
      expect(headers.get('X-Client-Id')).toBe(CLIENT_ID);
      expect(headers.has('Authorization')).toBeFalse();
    });

    it('is no space with a single one, and the one of the tab with more', () => {
      open(sessionUser());
      expect(headersOf('GET', '/api/tickets').has('X-Space')).toBeFalse();

      auth.user.set(memberOf('norte'));
      expect(headersOf('GET', '/api/tickets').get('X-Space')).toBe('norte');
    });

    // The API answers 404 to one that names a space that is gone, also to the list of the others.
    it('names no space where it is asked about the session or the spaces', () => {
      open(memberOf('norte'));
      for (const path of ['login', 'session', 'logout', 'spaces', 'space']) {
        expect(headersOf('POST', `/api/auth/${path}`).has('X-Space')).withContext(path).toBeFalse();
      }
      // Who is logged in, and with what role, is of the space of the tab.
      expect(headersOf('GET', '/api/auth/me').get('X-Space')).toBe('norte');
    });

    // The console is of no space: the one it is about goes in the address.
    it('names no space to the API of the console', () => {
      open(memberOf('norte', { superadmin: true }));
      for (const path of ['spaces', 'users/7', 'spaces/12/members/7', 'assistants']) {
        expect(headersOf('PUT', `/api/admin/${path}`).has('X-Space')).withContext(path).toBeFalse();
      }
    });

    it('leaves the space whoever asks named, and other addresses as they are', () => {
      open(memberOf('norte'));
      expect(headersOf('GET', '/api/auth/me', { 'X-Space': 'sur' }).get('X-Space')).toBe('sur');
      expect(headersOf('GET', '/assets/algo.json').has('X-Soporte-Client')).toBeFalse();
    });
  });

  // It expired, or the API ended it: a new password, the user deactivated.
  describe('when the API refuses the session', () => {
    beforeEach(() => open(sessionUser()));

    it('goes back to the login screen when it is over', async () => {
      const seen = outcome('/api/users');
      const other = outcome('/api/companies');
      refuse(http.expectOne('/api/users'));
      refuse(http.expectOne('/api/companies'));
      await nextTask();

      expect([seen.status, other.status]).toEqual([401, 401]);
      expect(auth.user()).toBeNull();
      expect(navigate).toHaveBeenCalledOnceWith('/login', { state: { returnUrl: '/', userId: 1 } });
    });

    // Sent with the old cookie just before the new one arrived: the API refused it, the session is not over.
    it('sends again a request refused while this tab changed the password', async () => {
      const change = auth.changePassword('clave-vieja', 'clave-nueva-1');
      const password = http.expectOne('/api/auth/password');
      const seen = outcome('/api/users');
      refuse(http.expectOne('/api/users'));
      await nextTask();
      http.expectNone('/api/users');

      password.flush({});
      await change;
      await nextTask();
      http.expectOne('/api/users').flush([{ id: 1 }]);

      expect(seen).toEqual({ value: [{ id: 1 }] });
      expect(navigate).not.toHaveBeenCalled();
    });

    it('sends again, once, a request refused while another tab of the same user changed it', async () => {
      const seen = outcome('/api/users');
      localStorage.setItem('st.session', '8');
      refuse(http.expectOne('/api/users'));
      await nextTask();
      refuse(http.expectOne('/api/users'));
      await nextTask();

      expect(seen.status).toBe(401);
      expect(auth.user()).toBeNull();
      expect(navigate).toHaveBeenCalledTimes(1);
    });

    // The other tab logged in as someone else: what this one sent was Ana's, and it reloads as the other.
    it('sends nothing again as another user', async () => {
      const seen = outcome('/api/users');
      localStorage.setItem('st.session', '8');
      localStorage.setItem('st.user', JSON.stringify(sessionUser({ id: 2, username: 'luis' })));
      refuse(http.expectOne('/api/users'));
      await nextTask();

      http.expectNone('/api/users');
      expect(seen.status).toBe(401);
    });

    // A refused request waits for the change of password under way, and this one is that change.
    it('goes back to the login screen when the change of password itself is refused', async () => {
      const change = auth.changePassword('clave-vieja', 'clave-nueva-1');
      refuse(http.expectOne('/api/auth/password'));

      await expectAsync(change).toBeRejected();
      expect(auth.user()).toBeNull();
      http.expectNone('/api/auth/password');
    });

    it('leaves the login screen alone when the login itself is refused', async () => {
      auth.user.set(null);
      let status = 0;
      client.post('/api/auth/login', {}).subscribe({ error: (error: HttpErrorResponse) => (status = error.status) });
      refuse(http.expectOne('/api/auth/login'));
      await nextTask();

      expect(status).toBe(401);
      expect(navigate).not.toHaveBeenCalled();
    });
  });

  // This tab opened when there was a single space, and somebody created the second one.
  // Somebody reset it in the console while this tab was open.
  describe('when the API wants the password changed first', () => {
    beforeEach(() => open(sessionUser()));

    it('goes to change it, once, however many requests were on their way, and the session goes on', async () => {
      const seen = outcome('/api/tickets');
      const other = outcome('/api/users');
      http.expectOne('/api/tickets').flush(CHANGE_FIRST, FORBIDDEN);
      http.expectOne('/api/users').flush(CHANGE_FIRST, FORBIDDEN);
      await nextTask();

      expect([seen.status, other.status]).toEqual([403, 403]);
      expect(navigate).toHaveBeenCalledOnceWith('/cambiar-contrasena', jasmine.anything());
      expect(auth.user()).toEqual(sessionUser({ mustChangePassword: true }));
    });

    it('leaves any other refusal to whoever asked: what the role does not let do', async () => {
      const seen = outcome('/api/users');
      http.expectOne('/api/users').flush({ statusCode: 403, message: 'No tienes permiso para hacer esto' }, FORBIDDEN);
      await nextTask();

      expect(seen.status).toBe(403);
      expect(navigate).not.toHaveBeenCalled();
      expect(auth.user()).toEqual(sessionUser());
    });
  });

  describe('when the API needs the space named', () => {
    it('names the one the tab is in, and every request that was refused goes again with it', async () => {
      open(memberOf('norte', { multiSpace: false }));
      const saved: { value?: unknown } = {};
      client.post('/api/tickets', { description: 'No imprime' }).subscribe((value) => (saved.value = value));
      const list = outcome('/api/tickets');
      http.expectOne({ method: 'POST', url: '/api/tickets' }).flush(REQUIRED, CONFLICT);
      http.expectOne({ method: 'GET', url: '/api/tickets' }).flush(REQUIRED, CONFLICT);
      await nextTask();

      const named = http.expectOne('/api/auth/me');
      expect(named.request.headers.get('X-Space')).toBe('norte');
      named.flush(memberOf('norte'));
      await nextTask();

      const again = http.expectOne({ method: 'POST', url: '/api/tickets' });
      expect(again.request.headers.get('X-Space')).toBe('norte');
      expect(again.request.body).toEqual({ description: 'No imprime' });
      again.flush({ id: 9 });
      http.expectOne({ method: 'GET', url: '/api/tickets' }).flush([]);
      expect(saved.value).toEqual({ id: 9 });
      expect(list.value).toEqual([]);
      expect(auth.user()).toEqual(memberOf('norte'));
      expect(navigate).not.toHaveBeenCalled();
    });

    it('goes to choose one when the tab is in none', async () => {
      open(sessionUser({ space: null }));
      const seen = outcome('/api/tickets');
      http.expectOne('/api/tickets').flush(REQUIRED, CONFLICT);
      await nextTask();

      expect(seen.status).toBe(409);
      expect(navigate).toHaveBeenCalledOnceWith('/espacios');
    });

    it('leaves any other conflict to whoever asked', async () => {
      open(sessionUser());
      const seen = outcome('/api/tickets/7');
      http.expectOne('/api/tickets/7').flush({ message: 'Otra persona cambió el caso' }, CONFLICT);
      await nextTask();

      expect(seen.status).toBe(409);
      expect(navigate).not.toHaveBeenCalled();
    });
  });

  describe('when the space is not there for the user any more', () => {
    beforeEach(() => open(memberOf('norte')));

    it('goes to choose another one, and says why once, however many requests were on their way', async () => {
      const seen = outcome('/api/tickets');
      const other = outcome('/api/users');
      http.expectOne('/api/tickets').flush(GONE, NOT_FOUND);
      http.expectOne('/api/users').flush(GONE, NOT_FOUND);
      await nextTask();

      expect([seen.status, other.status]).toEqual([404, 404]);
      expect(navigate).toHaveBeenCalledOnceWith('/espacios');
      expect(toasts()).toEqual([GONE.message]);
      expect(auth.user()?.space).toBeNull();
    });

    it('reads it in the answer to a file too', async () => {
      const exported = TestBed.inject(Api).exportFile('xlsx', {});
      http.expectOne((request) => request.responseType === 'blob').flush(new Blob([JSON.stringify(GONE)]), NOT_FOUND);

      await expectAsync(exported).toBeRejected();
      expect(navigate).toHaveBeenCalledOnceWith('/espacios');
      expect(toasts()).toEqual([GONE.message]);
    });

    it('leaves what is not there in the space to whoever asked: a case deleted meanwhile', async () => {
      const seen = outcome('/api/tickets/7');
      http.expectOne('/api/tickets/7').flush({ message: 'El caso no existe' }, NOT_FOUND);
      await nextTask();

      expect(seen.status).toBe(404);
      expect(navigate).not.toHaveBeenCalled();
      expect(auth.user()).toEqual(memberOf('norte'));
    });
  });
});
