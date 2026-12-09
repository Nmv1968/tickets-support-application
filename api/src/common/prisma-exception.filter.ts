import { ArgumentsHost, BadRequestException, Catch, ConflictException, HttpException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

/** The 404 of a record that is not there, said by whatever cannot tell which kind of record it is. */
export const NO_RECORD_MESSAGE = 'El registro no existe';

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
    // A transaction that ran out of time, or that waited too long for a connection: nothing of it
    // was stored. The usual cause is a long write, such as a large import of cases, and a moment
    // later the same request goes through.
    case 'P2028':
      return new ServiceUnavailableException('El sistema está ocupado con otra operación y no se guardó nada. Intenta de nuevo en unos momentos.');
    default:
      return null;
  }
}

/**
 * True for the error of a write that the unique index on `fields` refused (P2002): another row
 * already has those values. Prisma names the columns of the index in `meta.target`. Code that
 * knows what the index means answers its own 409 with it; this filter can only say the generic one.
 */
export function violatesUnique(error: unknown, ...fields: string[]): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target: unknown = error.meta?.target;
  return (Array.isArray(target) || typeof target === 'string') && fields.every((field) => target.includes(field));
}

/** The errors of a request that reached the database: the ones Prisma names with a code, and the ones it does not. */
type PrismaRequestError = Prisma.PrismaClientKnownRequestError | Prisma.PrismaClientUnknownRequestError;

/**
 * SQLSTATE `insufficient_privilege`: the role the API connects as may not do what a statement
 * asked, such as reading a table it was granted nothing on.
 */
const INSUFFICIENT_PRIVILEGE = '42501';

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
 * installation, not something the request could fix, so it is logged as an error with the
 * statement Prisma names, for whoever runs the installation.
 */
@Catch(Prisma.PrismaClientKnownRequestError, Prisma.PrismaClientUnknownRequestError)
export class PrismaExceptionFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(PrismaExceptionFilter.name);

  catch(error: PrismaRequestError, host: ArgumentsHost): void {
    if (sqlState(error) === INSUFFICIENT_PRIVILEGE) {
      // The path without its query string, which may carry what someone searched for.
      const { method, path } = host.switchToHttp().getRequest<Request>();
      this.logger.error(`La base de datos le negó un permiso a la API en ${method} ${path} (SQLSTATE 42501); se respondió 404.`, error.stack);
      super.catch(new NotFoundException(NO_RECORD_MESSAGE), host);
      return;
    }
    super.catch((error instanceof Prisma.PrismaClientKnownRequestError ? toHttpException(error) : null) ?? error, host);
  }
}
