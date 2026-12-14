import { Injectable } from '@nestjs/common';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable } from 'rxjs';
import { isPublicRoute } from '../common/auth';
import { STORE, spaceContext } from './space-context';
import type { RequestWithStore } from './space-context';

/**
 * Enters the context of the request again around the rest of it (docs/multi-tenant.md 3.1, spike S5):
 * the last interceptor of a route of files, after multer (`@Uploads`). Today Nest and multer 2.3.0 or
 * later keep the context there by themselves; this keeps it if either stops doing so.
 *
 * Around the subscription, not around `next.handle()`: that form would leave the way back of the
 * interceptors outside it (the `tap` of `ChangeEventsInterceptor`) without the context. It takes the
 * store only from the request (`req[STORE]`, kept there by `JwtGuard`), never from the context, which
 * is what it may have lost. A route that is not public and has no store fails: it would otherwise run
 * with whatever context is left, or none.
 */
@Injectable()
export class SpaceContextInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const store = context.switchToHttp().getRequest<RequestWithStore>()[STORE];
    if (!store) {
      if (isPublicRoute(this.reflector, context)) return next.handle();
      throw new Error(
        `La ruta ${context.getClass().name}.${context.getHandler().name} no es pública y la petición no tiene el contexto de un espacio (req[STORE]): JwtGuard no lo guardó.`,
      );
    }
    return new Observable((subscriber) => spaceContext.run(store, () => next.handle().subscribe(subscriber)));
  }
}
