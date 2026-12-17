import type { IncomingMessage } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { trustedProxyHops } from './common/throttle';
import { bodyErrorsInSpanish, validationPipe } from './common/validation';
import { spaceContextMiddleware } from './spaces/space-context';

/**
 * No browser keeps an answer. The address is the same for every space and every user, and a browser that
 * goes back shows what it kept without asking again: the cases of the space it was in last, under the
 * address of another one. A route whose answer is worth keeping says so itself: the logo.
 */
function keepNothing(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

/**
 * The answers to the preview of an import (docs/multi-tenant.md 6.2) name every user of the file: they get what
 * nginx lets through, 1 MB, and not the 100 KB of the rest.
 */
const IMPORT_ANSWERS = { limit: '1mb', type: (req: IncomingMessage) => /^\/api\/admin\/imports\/[^/]+\/start$/.test(req.url ?? '') };

/** What main.ts sets on the application besides its module, apart so that tests set the same. */
export function configureApp(app: NestExpressApplication, env: NodeJS.ProcessEnv = process.env): void {
  // nginx appends the address it sees to X-Forwarded-For: req.ip is that one, the address the
  // limits per client count. The addresses a client writes in the header itself, to its left,
  // are never believed.
  app.set('trust proxy', trustedProxyHops(env));
  app.setGlobalPrefix('api');
  // Before anything that answers: an error is not kept either.
  app.use(keepNothing);
  // Nest's own parsers of a JSON body and of a form, with the options it would give them when it
  // starts (it adds neither once there is one), registered here so that their error handler can
  // follow them.
  app.useBodyParser('json', IMPORT_ANSWERS);
  app.useBodyParser('json');
  app.useBodyParser('urlencoded', { extended: true });
  app.use(bodyErrorsInSpanish);
  // The rest of each request runs in a context of its own, which JwtGuard fills with its space
  // (docs/multi-tenant.md 3.1). After the parsers: a body refused there never gets one.
  app.use(spaceContextMiddleware);
  app.useGlobalPipes(validationPipe());
}

/** The signals that stop the API: `docker stop` sends SIGTERM, Ctrl+C in a terminal SIGINT. */
export const STOP_SIGNALS = ['SIGTERM', 'SIGINT'];

/**
 * On a stop signal the application closes before the process ends: the streams of events end
 * (`EventsService.closing$`), the server stops taking requests and finishes the ones it is
 * answering, and the connections to the database close (`PrismaService`). Then the process exits
 * with 0 (`useProcessExit`). Without it, Nest would send the signal to the process again, which
 * Linux ignores for process 1, what the API is in its container: the process would stay until
 * nothing at all were left running in it, or `docker stop` ran out of time and killed it.
 */
export function closeOnStopSignals(app: INestApplication): void {
  app.enableShutdownHooks(STOP_SIGNALS, { useProcessExit: true });
}
