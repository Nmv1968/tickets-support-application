import { HttpErrorResponse } from '@angular/common/http';
import type { HttpEvent, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, from, switchMap, throwError } from 'rxjs';
import type { Observable } from 'rxjs';
import { withReadableBody } from './api';
import { Auth, passwordPending } from './auth';
import { SPACE_HEADER, WEB_HEADERS } from './headers';
import { SpaceSession, spaceProblem } from './space';

/** What opens and closes a session: none of them waits for one, and a 401 there is an answer about what was sent. */
const DOORS = /\/auth\/(login|session|logout)$/;
/**
 * About the user in any space: named in them, a space that is gone would refuse the list to choose
 * another one from. And the console, which is of none: the space it is about goes in the address.
 */
const NO_SPACE = /\/auth\/(login|session|logout|spaces|space)$|^\/api\/admin\//;
/** The change of password is what `Auth.renewed` waits for: refused itself, it would wait for itself. */
const PASSWORD = /\/auth\/password$/;

/**
 * Makes each call to the API one of this page, in the space of this tab, and answers for the session
 * and the space when the API refuses them. The session itself goes in its cookie, by itself.
 *
 * - 401: the session is over (it expired, or the API ended it), and the person goes to the login. A
 *   request refused with a cookie that a change of password has just replaced goes once more.
 * - 403 PASSWORD_CHANGE_REQUIRED: the console gave them another password. They go to change it.
 * - 409 SPACE_REQUIRED: there is a second space since this tab opened. The request goes once more,
 *   naming the one the tab is in: nothing the person was doing is lost.
 * - 404 SPACE_NOT_FOUND: the space is not there for them any more. They go to choose another one.
 */
export const authInterceptor: HttpInterceptorFn = (req, next) => {
  if (!req.url.startsWith('/api/')) return next(req);
  const auth = inject(Auth);
  const space = inject(SpaceSession);
  const isDoor = DOORS.test(req.url);
  // Whoever names the space by itself also answers for it (see `SpaceSession.visit`).
  const named = req.headers.has(SPACE_HEADER);

  const attempt = (last: boolean): Observable<HttpEvent<unknown>> => {
    const renewals = auth.renewals();
    const slug = named || NO_SPACE.test(req.url) ? null : space.slug();

    /** Whether the request goes again, after putting right what it was refused for. */
    const again = async (error: HttpErrorResponse): Promise<boolean> => {
      if (error.status === 401) {
        if (!last && !PASSWORD.test(req.url) && (await auth.renewed(renewals))) return true;
        auth.ended();
        return false;
      }
      const readable = await withReadableBody(error);
      if (passwordPending(readable)) auth.mustChange();
      const problem = spaceProblem(readable);
      if (problem === 'SPACE_NOT_FOUND' && slug) space.lost(slug, readable);
      return problem === 'SPACE_REQUIRED' && !last && space.name();
    };

    return next(req.clone({ setHeaders: { ...WEB_HEADERS, ...(slug && { [SPACE_HEADER]: slug }) } })).pipe(
      catchError((error: unknown) => {
        if (isDoor || !(error instanceof HttpErrorResponse) || ![401, 403, 404, 409].includes(error.status)) return throwError(() => error);
        return from(again(error)).pipe(switchMap((yes) => (yes ? attempt(true) : throwError(() => error))));
      }),
    );
  };

  const opening = isDoor ? null : auth.opened();
  return opening ? from(opening).pipe(switchMap(() => attempt(false))) : attempt(false);
};
