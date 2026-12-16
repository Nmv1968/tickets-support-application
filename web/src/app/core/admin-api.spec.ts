import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { assistantEntry, adminSpace, adminUser, usersPage } from '../testing/admin';
import { SPACE_ROLES, memberOf } from '../testing/users';
import { AdminApi } from './admin-api';
import { Auth } from './auth';
import { authInterceptor } from './auth-interceptor';

// Each call at its address (docs/multi-tenant.md, phase 3). In a tab that is in a space, as a
// superadmin who came to the console without leaving it would be: none of them names it.
describe('AdminApi', () => {
  let api: AdminApi;
  let http: HttpTestingController;
  const abort = new AbortController().signal;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(withInterceptors([authInterceptor])), provideHttpClientTesting(), provideRouter([])] });
    TestBed.inject(Auth).user.set(memberOf('norte', { superadmin: true }));
    api = TestBed.inject(AdminApi);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  /** Answers the only request there is, and gives what it was: its method, its address and its body. */
  async function sent(call: Promise<unknown>, answer: object | null): Promise<[string, string, unknown]> {
    const made = http.expectOne(() => true);
    const { request } = made;
    expect(request.headers.has('X-Space')).withContext(request.url).toBeFalse();
    made.flush(answer);
    expect(await call).toEqual(answer);
    return [request.method, request.urlWithParams, request.body];
  }

  it('asks for the spaces, and changes them', async () => {
    const norte = adminSpace('norte');
    expect(await sent(api.spaces(abort), [norte])).toEqual(['GET', '/api/admin/spaces', null]);
    expect(await sent(api.createSpace({ slug: 'norte', name: 'Equipo Norte' }), norte)).toEqual(['POST', '/api/admin/spaces', { slug: 'norte', name: 'Equipo Norte' }]);
    expect(await sent(api.updateSpace(11, { status: 'SUSPENDED' }), norte)).toEqual(['PATCH', '/api/admin/spaces/11', { status: 'SUSPENDED' }]);
    expect(await sent(api.setDefaultSpace(11), norte)).toEqual(['PUT', '/api/admin/default-space', { spaceId: 11 }]);
    expect(await sent(api.deleteSpace(11, 'Equipo Norte'), norte)).toEqual(['DELETE', '/api/admin/spaces/11', { name: 'Equipo Norte' }]);
  });

  it('asks for the users a page at a time, and changes them', async () => {
    const luis = adminUser();
    const created = { username: 'luis', name: 'Luis Mora', password: 'clave-temporal', membership: { spaceId: 11, roleId: 42 } };
    expect(await sent(api.users({ q: 'ñandú & co', page: 2, pageSize: 50 }, abort), usersPage([luis]))).toEqual(['GET', '/api/admin/users?q=%C3%B1and%C3%BA%20%26%20co&page=2&pageSize=50', null]);
    expect(await sent(api.createUser(created), luis)).toEqual(['POST', '/api/admin/users', created]);
    expect(await sent(api.updateUser(7, { superadmin: true }), luis)).toEqual(['PATCH', '/api/admin/users/7', { superadmin: true }]);
    expect(await sent(api.setPassword(7, 'clave-temporal'), luis)).toEqual(['POST', '/api/admin/users/7/password', { password: 'clave-temporal' }]);
  });

  it('puts a user in a space, and takes them out', async () => {
    expect(await sent(api.putMember(11, 7, 42), {})).toEqual(['PUT', '/api/admin/spaces/11/members/7', { roleId: 42 }]);
    expect(await sent(api.removeMember(11, 7), null)).toEqual(['DELETE', '/api/admin/spaces/11/members/7', null]);
  });

  it('asks for the assistants, and makes and changes the one of a space', async () => {
    const answer = { assistant: assistantEntry('sur'), credentials: { username: 'asistente-sur', password: 'secreta', space: 'sur' } };
    expect(await sent(api.assistants(abort), [assistantEntry('sur')])).toEqual(['GET', '/api/admin/assistants', null]);
    expect(await sent(api.createAssistant(12, 'asistente-sur'), answer)).toEqual(['POST', '/api/admin/spaces/12/assistant', { username: 'asistente-sur' }]);
    expect(await sent(api.renewAssistantPassword(12), answer)).toEqual(['POST', '/api/admin/spaces/12/assistant/password', null]);
    expect(await sent(api.removeAssistant(12), assistantEntry('sur'))).toEqual(['DELETE', '/api/admin/spaces/12/assistant', null]);
  });

  it('reads the id a role has in a space, without going in to it', async () => {
    const asked = api.roleId(12, 'AGENT');
    const read = http.expectOne({ method: 'GET', url: '/api/admin/spaces/12/roles' });
    expect(read.request.headers.has('X-Space')).toBeFalse();
    read.flush(SPACE_ROLES);
    expect(await asked).toBe(42);

    const missing = api.roleId(12, 'AGENT');
    http.expectOne('/api/admin/spaces/12/roles').flush([]);
    await expectAsync(missing).toBeRejectedWithError('No se encontró el rol Agente en ese espacio. Recarga la página.');
  });

  it('asks for nothing once nobody waits for the answer', async () => {
    const controller = new AbortController();
    const asked = api.spaces(controller.signal);
    const request = http.expectOne('/api/admin/spaces');
    controller.abort();
    await expectAsync(asked).toBeRejected();
    expect(request.cancelled).toBeTrue();
  });
});
