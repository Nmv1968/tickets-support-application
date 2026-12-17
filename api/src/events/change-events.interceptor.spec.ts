import type { ExecutionContext } from '@nestjs/common';
import { Observable, of, throwError } from 'rxjs';
import { testStore } from '../common/testing';
import { spaceContext } from '../spaces/space-context';
import { ChangeEventsInterceptor } from './change-events.interceptor';
import { EventsService } from './events.service';
import type { ChangeEvent, SpaceEvent } from './events.service';

/** A change next to its space, as one object: easier to read in a test than its envelope. */
type Announced = ChangeEvent & Pick<SpaceEvent, 'spaceId'>;

describe('ChangeEventsInterceptor', () => {
  interface FakeRequest {
    method: string;
    path: string;
    query?: Record<string, string>;
    headers?: Record<string, string>;
    user?: { id: number; username: string; name: string };
  }

  /**
   * The events announced for a request whose handler answers with `answer` (a body, or an observable of
   * one). The request is one of the space `spaceId` (1 unless given), as JwtGuard leaves its context;
   * null: a request outside any context.
   */
  function announced(request: FakeRequest, answer: unknown = undefined, spaceId: number | null = 1): Announced[] {
    const events = new EventsService();
    const seen: Announced[] = [];
    events.changes$.subscribe(({ spaceId: where, event }) => seen.push({ spaceId: where, ...event }));
    const req = { query: {}, headers: {}, ...request };
    const context = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
    const handled = (answer instanceof Object && 'subscribe' in answer ? answer : of(answer)) as Observable<unknown>;
    const intercept = () => new ChangeEventsInterceptor(events).intercept(context, { handle: () => handled }).subscribe({ error: () => undefined });
    if (spaceId === null) intercept();
    else spaceContext.run(testStore(spaceId), intercept);
    return seen;
  }
  const scopes = (request: FakeRequest, answer?: unknown): string[] => announced(request, answer).map((event) => event.scope);
  const ticket = { id: 12, code: 'SOP-00012', company: 'ACME' };

  describe('what changed, by the path of the request', () => {
    it.each([
      ['POST', '/api/tickets'],
      ['PATCH', '/api/tickets/7'],
      ['DELETE', '/api/tickets/7/notes/3'],
      ['POST', '/api/tickets/7/attachments'],
      ['DELETE', '/api/attachments/3'],
      ['POST', '/api/import'],
      ['POST', '/api/ai/reply/7'],
    ])('%s %s announces a change in the cases', (method, path) => {
      expect(scopes({ method, path })).toEqual(['tickets']);
    });

    it.each([
      ['POST', '/api/modules'],
      ['POST', '/api/users'],
      ['PATCH', '/api/users/5'],
      ['POST', '/api/assignees'],
      ['DELETE', '/api/assignees/4'],
      ['POST', '/api/companies'],
      ['DELETE', '/api/companies/4'],
      ['POST', '/api/support-types'],
      ['DELETE', '/api/support-types/4'],
      ['POST', '/api/roles'],
      ['PATCH', '/api/roles/7'],
      ['DELETE', '/api/roles/7'],
      ['DELETE', '/api/users/5/membership'],
      ['PUT', '/api/sla'],
      ['PUT', '/api/ai/config/openai'],
    ])('%s %s announces a change in the catalogs', (method, path) => {
      expect(scopes({ method, path })).toEqual(['catalogs']);
    });

    // Every case shows the name of its company, of its responsible and of its module, and its
    // support types in their colour, as they were when the case was read. After a rename or a
    // new colour, the lists and boards open elsewhere would keep the old ones.
    it.each(['/api/companies/4', '/api/support-types/4', '/api/assignees/4', '/api/modules/3'])(
      'PATCH %s announces a change in the catalogs and, for what the cases show of that entry, in the cases too',
      (path) => {
        expect(announced({ method: 'PATCH', path, headers: { 'x-client-id': 'tab-1' } }, { id: 4, name: 'Acme Corp', active: true, tickets: 3 })).toEqual([
          { spaceId: 1, scope: 'catalogs', ticketId: null, created: null, clientId: 'tab-1' },
          { spaceId: 1, scope: 'tickets', ticketId: null, created: null, clientId: 'tab-1' },
        ]);
      },
    );

    it('leaves the cases out of it when an edit of a catalog fails, and for the catalogs no case shows', () => {
      expect(
        announced(
          { method: 'PATCH', path: '/api/companies/4' },
          throwError(() => new Error('Ya existe una empresa con ese nombre')),
        ),
      ).toEqual([]);
      // A new entry is on no case yet, and one that could be deleted was on none.
      expect(scopes({ method: 'POST', path: '/api/companies' }, { id: 9, name: 'Beta', active: true, tickets: 0 })).toEqual(['catalogs']);
      expect(scopes({ method: 'DELETE', path: '/api/support-types/4' })).toEqual(['catalogs']);
      // A list of cases draws nothing of a user, and new SLA hours change no case already registered.
      expect(scopes({ method: 'PATCH', path: '/api/users/5' })).toEqual(['catalogs']);
      expect(scopes({ method: 'PUT', path: '/api/sla' })).toEqual(['catalogs']);
    });

    it('announces a change in the settings', () => {
      expect(scopes({ method: 'PUT', path: '/api/settings/reminders' })).toEqual(['settings']);
      // The company logo: the other open sessions show the new one at once.
      expect(scopes({ method: 'PUT', path: '/api/branding/logo' })).toEqual(['settings']);
      expect(scopes({ method: 'DELETE', path: '/api/branding/logo' })).toEqual(['settings']);
    });

    it('announces nothing for a path that changes none of them', () => {
      expect(announced({ method: 'POST', path: '/api/auth/login' })).toEqual([]);
      expect(announced({ method: 'POST', path: '/api/ai/analyze' })).toEqual([]);
      expect(announced({ method: 'POST', path: '/api/ticketsold' })).toEqual([]);
    });

    // The columns a person chooses concern nobody else: no other browser has anything to reload.
    it('announces nothing when a user saves a preference of their own', () => {
      expect(announced({ method: 'PUT', path: '/api/preferences/tickets.columns', headers: { 'x-client-id': 'tab-1' } })).toEqual([]);
    });

    // Nor what a person has read of the notices of their bell: no case changed. `NoticesService` tells their
    // own streams, and nobody else's (`EventsService.noticesChanged`).
    it('announces nothing when a user marks their notices read', () => {
      const answer = { items: [], unread: 0 };
      expect(announced({ method: 'PUT', path: '/api/notices/read' }, answer)).toEqual([]);
      expect(announced({ method: 'PUT', path: '/api/notices/12/read' }, answer)).toEqual([]);
    });
  });

  it('announces nothing for a read', () => {
    expect(announced({ method: 'GET', path: '/api/tickets' }, { items: [] })).toEqual([]);
    expect(announced({ method: 'GET', path: '/api/tickets/7' }, ticket)).toEqual([]);
    expect(announced({ method: 'GET', path: '/api/users' }, [])).toEqual([]);
    // Express answers HEAD with the GET handler.
    expect(announced({ method: 'HEAD', path: '/api/tickets' }, { items: [] })).toEqual([]);
    expect(announced({ method: 'OPTIONS', path: '/api/settings/reminders' })).toEqual([]);
  });

  it('announces nothing for a write that failed', () => {
    expect(
      announced(
        { method: 'PATCH', path: '/api/tickets/7' },
        throwError(() => new Error('El caso no existe')),
      ),
    ).toEqual([]);
  });

  describe('the case that changed', () => {
    it('is the one in the answer, or else the one in the path', () => {
      expect(announced({ method: 'PATCH', path: '/api/tickets/7' }, ticket)[0].ticketId).toBe(12);
      expect(announced({ method: 'POST', path: '/api/ai/reply/7' }, ticket)[0].ticketId).toBe(12);
      expect(announced({ method: 'DELETE', path: '/api/tickets/7' })[0].ticketId).toBe(7);
      expect(announced({ method: 'POST', path: '/api/tickets/7/notes' })[0].ticketId).toBe(7);
    });

    it('is none when the request does not say which', () => {
      expect(announced({ method: 'DELETE', path: '/api/attachments/3' })[0].ticketId).toBeNull();
      expect(announced({ method: 'POST', path: '/api/import' }, { toCreate: 4 })[0].ticketId).toBeNull();
      expect(announced({ method: 'PATCH', path: '/api/users/5' }, { id: 5, username: 'ana' })[0].ticketId).toBeNull();
    });
  });

  describe('a case just registered', () => {
    const user = { id: 3, username: 'ana', name: 'Ana' };

    it('is announced with its code and who registered it', () => {
      expect(announced({ method: 'POST', path: '/api/tickets', user }, ticket)).toEqual([
        { spaceId: 1, scope: 'tickets', ticketId: 12, created: { code: 'SOP-00012', by: 'Ana' }, clientId: null },
      ]);
    });

    it('is not announced by any other write that answers with a case', () => {
      expect(announced({ method: 'PATCH', path: '/api/tickets/12', user }, ticket)[0].created).toBeNull();
      expect(announced({ method: 'POST', path: '/api/tickets/12/notes', user }, ticket)[0].created).toBeNull();
    });
  });

  // The space comes from the context of the request, which the way back of the request may no longer
  // have (spike S5): it is taken as the request comes in, whatever the context is by the time the
  // answer goes back.
  describe('the space of the change', () => {
    const answeredIn = (store: 'none' | number) =>
      new Observable<unknown>((subscriber) => {
        const answer = () => {
          subscriber.next(ticket);
          subscriber.complete();
        };
        if (store === 'none') spaceContext.exit(answer);
        else spaceContext.run(testStore(store), answer);
      });

    it('is the space of the request, taken as it comes in, even when the answer goes back without its context', () => {
      for (const late of [answeredIn('none'), answeredIn(2)]) {
        expect(announced({ method: 'PATCH', path: '/api/companies/4' }, late, 3).map((event) => [event.scope, event.spaceId])).toEqual([
          ['catalogs', 3],
          ['tickets', 3],
        ]);
      }
    });

    it('is not asked for by a read, nor by a write that announces nothing', () => {
      expect(announced({ method: 'GET', path: '/api/tickets' }, { items: [] }, null)).toEqual([]);
      // The public routes of the login page run without a space, also when asked with HEAD.
      expect(announced({ method: 'HEAD', path: '/api/branding' }, undefined, null)).toEqual([]);
      expect(announced({ method: 'HEAD', path: '/api/branding/logo' }, undefined, null)).toEqual([]);
      expect(announced({ method: 'POST', path: '/api/auth/login' }, undefined, null)).toEqual([]);
      expect(announced({ method: 'POST', path: '/api/import', query: { dryRun: '1' } }, undefined, null)).toEqual([]);
    });

    // Never an event without a space, nor one given a space the request did not have.
    it('fails the write it would announce when the request has no space', () => {
      expect(() => announced({ method: 'PATCH', path: '/api/tickets/7' }, ticket, null)).toThrow('currentSpaceId() necesita el contexto de un espacio');
    });
  });

  it('says which browser tab made the change, when the request tells', () => {
    expect(announced({ method: 'PATCH', path: '/api/tickets/7', headers: { 'x-client-id': 'tab-1' } })[0].clientId).toBe('tab-1');
    expect(announced({ method: 'PATCH', path: '/api/tickets/7' })[0].clientId).toBeNull();
  });

  describe('spreadsheet import', () => {
    const request: FakeRequest = { method: 'POST', path: '/api/import', headers: { 'x-client-id': 'tab-1' } };

    /** The part of the answer of the import that says what it added to each catalog. */
    const added = (names: { companies?: string[]; assignees?: string[]; supportTypes?: string[] } = {}) => ({
      companies: [],
      assignees: [],
      supportTypes: [],
      ...names,
    });

    // The other browsers reload the lists of companies, responsibles and support types only on a
    // change in the catalogs. Without it, the new cases show there without what the import added.
    it.each([
      ['companies', added({ companies: ['Beta Sur'] })],
      ['responsibles', added({ assignees: ['José Pérez', 'Luis'] })],
      ['support types', added({ supportTypes: ['Consulta'] })],
    ])('also announces a change in the catalogs when it added %s', (_catalog, created) => {
      expect(announced(request, { dryRun: false, createMissing: true, toCreate: 2, created })).toEqual([
        { spaceId: 1, scope: 'tickets', ticketId: null, created: null, clientId: 'tab-1' },
        { spaceId: 1, scope: 'catalogs', ticketId: null, created: null, clientId: 'tab-1' },
      ]);
    });

    it('announces only the cases when it added nothing to the catalogs', () => {
      expect(scopes(request, { dryRun: false, toCreate: 2, created: added() })).toEqual(['tickets']);
      expect(scopes(request, { dryRun: false, toCreate: 2 })).toEqual(['tickets']);
      // What the sheet named and the system lacks was not added: its rows were rejected.
      expect(scopes(request, { dryRun: false, toCreate: 2, created: added(), unknown: { companies: ['Beta Sur'] } })).toEqual(['tickets']);
    });

    it('announces nothing for a preview, which writes nothing', () => {
      const preview = { dryRun: true, toCreate: 2, created: added({ assignees: ['José Pérez'] }) };
      expect(announced({ ...request, query: { dryRun: '1' } }, preview)).toEqual([]);
    });
  });
});
