import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ConflictException,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

/** The 404 of a record that is not there, said by whatever cannot tell which kind of record it is. */
export const NO_RECORD_MESSAGE = 'El registro no existe';

/**
 * The 503 of a request the database could not take in time, when nothing of it was stored: a read
 * (GET), or a transaction that was undone or never started (P2028).
 */
export const BUSY_MESSAGE = 'El sistema está ocupado con otra operación y no se guardó nada. Intenta de nuevo en unos momentos.';

/**
 * The 503 of a write the database could not finish in time when the filter cannot tell whether it
 * was stored: a query that waited too long for a connection (P2024) or a statement cut by its
 * `statement_timeout` (SQLSTATE 57014) may be the read of what the write had already committed
 * (`TicketsService.create` reads the new case after its transaction), and the P2028 of work left
 * running after a transaction may come after its commit. Promises nothing, so that a retry does not
 * store the same thing twice.
 */
export const UNFINISHED_MESSAGE = 'El sistema está ocupado y no pudo terminar la operación. Revisa si el cambio quedó guardado antes de intentarlo de nuevo.';

/** The methods of a request that only reads: nothing of it was stored, whatever failed. */
const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** The body of every 500, the one Nest answers for an error it does not know. */
const INTERNAL_ERROR = { statusCode: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Internal server error' };

/**
 * Prisma failures that the request itself causes, as the HTTP error to answer with.
 * The messages are generic because the filter cannot tell which record the screen was
 * working on; code that knows throws its own HttpException before Prisma fails.
 */
function toHttpException(error: Prisma.PrismaClientKnownRequestError): HttpException | null {
  switch (error.code) {
    case 'P2025':
      return new NotFoundException(NO_RECORD_MESSAGE);
    case 'P2002':
      return new ConflictException('Ya existe un registro con esos datos');
    case 'P2003':
      return new BadRequestException('La operación hace referencia a un registro que no existe o que sigue en uso');
    default:
      return null;
  }
}

/**
 * True for the error of a write that the unique index of `model` on `fields` refused (P2002): another
 * row already has those values. Code that knows what the index means answers its own 409 with it; this
 * filter can only say the generic one.
 *
 * Prisma reads the columns of the index (`meta.target`) from the detail of the error, and PostgreSQL
 * leaves the detail out for a role that row-level security holds, as the one of the API: the row may be
 * one it cannot see. Then the refusal is taken for the one of `fields` in any write of that model. So this
 * is for a table whose other unique indexes cannot refuse a write: the ones on its `id`, which comes from
 * a sequence.
 */
export function violatesUnique(error: unknown, model: Prisma.ModelName, ...fields: string[]): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002' || error.meta?.modelName !== model) return false;
  const target: unknown = error.meta.target;
  if (target === undefined || target === null) return true;
  return (Array.isArray(target) || typeof target === 'string') && fields.every((field) => target.includes(field));
}

/** The errors of a request that reached the database: the ones Prisma names with a code, and the ones it does not. */
type PrismaRequestError = Prisma.PrismaClientKnownRequestError | Prisma.PrismaClientUnknownRequestError;

/**
 * SQLSTATE `insufficient_privilege`: the role the API connects as may not do what a statement
 * asked, such as reading a table it was granted nothing on.
 */
const INSUFFICIENT_PRIVILEGE = '42501';

/** SQLSTATE `query_canceled`: a statement cut by its `statement_timeout`, the 30 s of the role or the time of its transaction. */
const QUERY_CANCELED = '57014';

/** SQLSTATE `deadlock_detected`: two transactions waited for each other, and the database undid this one. */
const DEADLOCK_DETECTED = '40P01';

/**
 * The SQLSTATE of a failure that PostgreSQL raised and Prisma has no code of its own for, null for
 * any other error. Prisma 6 says it in one of two ways: a raw query fails with P2010 and the
 * SQLSTATE in `meta.code`; a query of a model fails with an unknown request error, and the
 * SQLSTATE is only in the text of its message (`PostgresError { code: "42501", … }`).
 */
function sqlState(error: PrismaRequestError): string | null {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const code: unknown = error.meta?.code;
    return error.code === 'P2010' && typeof code === 'string' ? code : null;
  }
  return /PostgresError \{ code: "([0-9A-Z]{5})"/.exec(error.message)?.[1] ?? null;
}

/**
 * What PostgreSQL said of a failure that `sqlState` knows, as it wrote it: 'new row violates row-level
 * security policy for table "Ticket"'. From the same two places, and '' where neither has it.
 */
function postgresMessage(error: PrismaRequestError): string {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const said: unknown = error.meta?.message;
    return typeof said === 'string' ? said.replace(/^ERROR: /, '') : '';
  }
  const quoted = /PostgresError \{ code: "[0-9A-Z]{5}", message: "((?:[^"\\]|\\.)*)"/.exec(error.message)?.[1] ?? '';
  return quoted.replace(/\\(.)/g, '$1');
}

/**
 * True for a statement PostgreSQL cut at its `statement_timeout` (SQLSTATE 57014), in either of the
 * ways Prisma says it (`sqlState`).
 */
export function canceledStatement(error: unknown): boolean {
  return failedWith(error, QUERY_CANCELED);
}

/** True for a transaction PostgreSQL undid to let another one go on (SQLSTATE 40P01): the same work may be tried again. */
export function undoneByDeadlock(error: unknown): boolean {
  return failedWith(error, DEADLOCK_DETECTED);
}

function failedWith(error: unknown, state: string): boolean {
  return (error instanceof Prisma.PrismaClientKnownRequestError || error instanceof Prisma.PrismaClientUnknownRequestError) && sqlState(error) === state;
}

/**
 * What says that the database could not take the request in time, as the log names it, or null:
 * a query that waited for a connection longer than the pool_timeout of the URL (P2024), a
 * transaction that ran out of time or waited too long for a connection (P2028), a statement cut by
 * its statement_timeout (SQLSTATE 57014). The usual cause is a long write, such as a large import of
 * cases, or every connection of the pool busy at once (spike S4); a read that always takes longer
 * than its time fails the same way.
 */
function busyCode(error: PrismaRequestError): string | null {
  if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2024' || error.code === 'P2028')) return error.code;
  return canceledStatement(error) ? `SQLSTATE ${QUERY_CANCELED}` : null;
}

/**
 * The last line of a message of Prisma, without its final period: what the engine or PostgreSQL
 * said. The lines before it name the call and its place in the code.
 */
const lastLine = (message: string): string =>
  (message.trim().split('\n').at(-1) ?? '')
    .trim()
    .replace(/\.$/, '');

/**
 * The P2028 of a query sent to a transaction that had already ended: work that the function of
 * `tenantTransaction` left running without awaiting it (docs/multi-tenant.md 3.2). A bug of the
 * code, not load.
 */
const LATE_WORK = /cannot be executed on a (committed transaction|transaction that was rolled back)/;

/**
 * Without it a wrong id or a duplicate reaches Nest as an unknown error and the client gets
 * a 500. Only Prisma's request errors are caught: HttpExceptions never pass through here, and
 * both the translated errors and the ones left untranslated are answered by Nest's default
 * handler, so the body stays `{ message, error, statusCode }` and an untranslated one is still
 * the 500 that Nest logs.
 *
 * A statement the database refused for lack of privilege (42501) is answered with the 404 of a
 * record that is not there. It is how PostgreSQL refuses a statement on a table the role was
 * granted nothing on and, under row-level security, a write that would leave a row where the role
 * may not see it: the answer must not tell that such a row exists. Either way it is a fault of the
 * installation or of the code, not something the request could fix, so it is logged as an error with
 * what PostgreSQL said, the table or its policy, and the statement Prisma names, for whoever runs the
 * installation.
 *
 * A write that left a column that cannot be empty without a value (P2011) is logged as an error too,
 * with the column, and answered with the same 500 as any other failure. With the default of
 * `spaceId` (docs/multi-tenant.md 3.4) it is what a write of a team's data made without the context
 * of a space ends in where no policy holds the API (it connects as a superuser); where one does, the
 * policy refuses it first (42501). The bug is in the code, and the log has to say so.
 *
 * A request the database could not take in time (`busyCode`) is answered with a 503, and logged as a
 * warning with its code and what Prisma said, so that a pool that runs out leaves a trace: Nest logs
 * no HttpException. The P2028 of work left running after a transaction ended is a bug, and is logged
 * as an error. The 503 says `BUSY_MESSAGE`, nothing was stored, for a read and for a transaction
 * undone or never started (P2028); for any other write, `UNFINISHED_MESSAGE`, which promises nothing.
 */
@Catch(Prisma.PrismaClientKnownRequestError, Prisma.PrismaClientUnknownRequestError)
export class PrismaExceptionFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(PrismaExceptionFilter.name);

  catch(error: PrismaRequestError, host: ArgumentsHost): void {
    if (sqlState(error) === INSUFFICIENT_PRIVILEGE) {
      // The path without its query string, which may carry what someone searched for.
      const { method, path } = host.switchToHttp().getRequest<Request>();
      this.logger.error(`La base de datos le negó un permiso a la API en ${method} ${path} (SQLSTATE 42501): ${postgresMessage(error)}; se respondió 404.`, error.stack);
      super.catch(new NotFoundException(NO_RECORD_MESSAGE), host);
      return;
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2011') {
      const { method, path } = host.switchToHttp().getRequest<Request>();
      const constraint: unknown = error.meta?.constraint;
      const column = Array.isArray(constraint) ? constraint.join(', ') : typeof constraint === 'string' ? constraint : 'desconocida';
      this.logger.error(
        `Una escritura dejó sin valor una columna obligatoria (${column}, P2011) en ${method} ${path}; se respondió 500. ` +
          'Si es spaceId, la escritura corrió sin el contexto de un espacio (docs/multi-tenant.md 3.4).',
        error.stack,
      );
      super.catch(new HttpException(INTERNAL_ERROR, HttpStatus.INTERNAL_SERVER_ERROR), host);
      return;
    }
    const busy = busyCode(error);
    if (busy !== null) {
      const { method, path } = host.switchToHttp().getRequest<Request>();
      const said = lastLine(error.message);
      const late = LATE_WORK.test(said);
      if (late) {
        this.logger.error(
          `Una consulta llegó a una transacción que ya había terminado (${busy}) en ${method} ${path}: ${said}; se respondió 503. ` +
            'Es trabajo que la función de tenantTransaction dejó corriendo sin esperarlo (docs/multi-tenant.md 3.2).',
          error.stack,
        );
      } else {
        this.logger.warn(`La base de datos no atendió a tiempo (${busy}) en ${method} ${path}: ${said}; se respondió 503.`);
      }
      const nothingStored = READ_METHODS.has(method) || (busy === 'P2028' && !late);
      super.catch(new ServiceUnavailableException(nothingStored ? BUSY_MESSAGE : UNFINISHED_MESSAGE), host);
      return;
    }
    super.catch((error instanceof Prisma.PrismaClientKnownRequestError ? toHttpException(error) : null) ?? error, host);
  }
}
