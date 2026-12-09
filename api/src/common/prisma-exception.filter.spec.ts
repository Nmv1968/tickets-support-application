import { ConflictException, Controller, Get, Param } from '@nestjs/common';
import type { INestApplication, LoggerService } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaExceptionFilter, violatesUnique } from './prisma-exception.filter';

const clientVersion = Prisma.prismaVersion.client;

/**
 * The message of a query of a model that PostgreSQL refused with `sqlState`, word for word as
 * Prisma 6.19 writes it: the SQLSTATE is only in this text.
 */
const modelFailure = (sqlState: string, message: string, invocation = 'prisma.company.findMany()', batch = ''): string =>
  `\nInvalid \`${invocation}\` invocation:\n\n\n${batch}Error occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, ` +
  `kind: QueryError(PostgresError { code: "${sqlState}", message: "${message}", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`;

/** A raw query that PostgreSQL refused with `sqlState`, as Prisma 6.19 throws it: P2010, with the SQLSTATE in `meta.code`. */
const rawFailure = (sqlState: string, message: string): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError(`\nInvalid \`prisma.$queryRaw()\` invocation:\n\n\nRaw query failed. Code: \`${sqlState}\`. Message: \`${message}\``, {
    code: 'P2010',
    clientVersion,
    meta: { code: sqlState, message },
  });

/** Failures of the database as PostgreSQL 17 and Prisma 6.19 gave them to a role of the app without the GRANTs, or under a policy. */
const DATABASE_FAILURES: Record<string, () => Error> = {
  // A raw query on a table the role was granted nothing on.
  'raw-denied': () => rawFailure('42501', 'ERROR: permission denied for table _prisma_migrations'),
  // A query of a model on such a table.
  'model-denied': () => new Prisma.PrismaClientUnknownRequestError(modelFailure('42501', 'permission denied for table Company'), { clientVersion }),
  // An insert that a policy of row-level security refused (its WITH CHECK).
  'policy-denied': () =>
    new Prisma.PrismaClientUnknownRequestError(
      modelFailure('42501', 'new row violates row-level security policy for table \\"SystemModule\\"', 'prisma.systemModule.create()'),
      { clientVersion },
    ),
  // One of the queries of a `$transaction([…])`.
  'batch-denied': () =>
    new Prisma.PrismaClientUnknownRequestError(
      modelFailure('42501', 'permission denied for table Company', 'prisma.$transaction([prisma.systemModule.findMany()', 'Error in batch request 1: '),
      { clientVersion, batchRequestIdx: 1 },
    ),
  // Other failures, which nothing translates.
  'raw-other': () => rawFailure('42703', 'column "nope" does not exist'),
  'model-other': () =>
    new Prisma.PrismaClientUnknownRequestError(
      modelFailure('23514', 'new row for relation \\"SystemModule\\" violates check constraint \\"name_short\\"', 'prisma.systemModule.updateMany()'),
      { clientVersion },
    ),
  // One whose text names no SQLSTATE.
  'unknown-other': () => new Prisma.PrismaClientUnknownRequestError('\nInvalid `prisma.userPreference.findUnique()` invocation:\n\n\nthe value cannot be read', { clientVersion }),
};

@Controller()
class FailingController {
  @Get('prisma/:code')
  prisma(@Param('code') code: string): never {
    throw new Prisma.PrismaClientKnownRequestError(`Prisma failed with ${code}`, { code, clientVersion });
  }

  @Get('database/:failure')
  database(@Param('failure') failure: string): never {
    throw DATABASE_FAILURES[failure]();
  }

  @Get('http')
  http(): never {
    throw new ConflictException('Ya existe un usuario con ese nombre de usuario');
  }

  @Get('bug')
  bug(): never {
    throw new Error('not a Prisma error');
  }
}

/** Goes through a real Nest application: the body format is Nest's, not the filter's. */
describe('PrismaExceptionFilter', () => {
  let app: INestApplication<App>;
  // What Nest and the filter log, kept instead of printed.
  const logs = { log: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(), verbose: jest.fn(), fatal: jest.fn() } satisfies LoggerService;

  /** The errors logged with that context (the class that logged them), each as its arguments without the context. */
  const errorsOf = (context: string): unknown[][] => logs.error.mock.calls.filter((call: unknown[]) => call.at(-1) === context).map((call: unknown[]) => call.slice(0, -1));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [FailingController],
      // Registered the same way as in AppModule.
      providers: [{ provide: APP_FILTER, useClass: PrismaExceptionFilter }],
    }).compile();
    app = moduleRef.createNestApplication({ logger: logs });
    await app.init();
  });

  beforeEach(() => {
    logs.error.mockClear();
  });

  afterAll(async () => {
    await app.close();
  });

  it.each([
    ['P2025', 404, { message: 'El registro no existe', error: 'Not Found', statusCode: 404 }],
    ['P2002', 409, { message: 'Ya existe un registro con esos datos', error: 'Conflict', statusCode: 409 }],
    [
      'P2003',
      400,
      { message: 'La operación hace referencia a un registro que no existe o que sigue en uso', error: 'Bad Request', statusCode: 400 },
    ],
    // A transaction out of time, as a large import on a slow server.
    [
      'P2028',
      503,
      {
        message: 'El sistema está ocupado con otra operación y no se guardó nada. Intenta de nuevo en unos momentos.',
        error: 'Service Unavailable',
        statusCode: 503,
      },
    ],
  ])('answers Prisma error %s with HTTP %i and a message in Spanish', async (code, status, body) => {
    const response = await request(app.getHttpServer()).get(`/prisma/${code}`);
    expect(response.status).toBe(status);
    expect(response.body).toEqual(body);
  });

  it('leaves any other Prisma error as the 500 of Nest', async () => {
    const response = await request(app.getHttpServer()).get('/prisma/P2024');
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ statusCode: 500, message: 'Internal server error' });
  });

  // Nothing in the answer tells a table without GRANT, or a row the policies keep from the role,
  // from a record that does not exist.
  it.each(['raw-denied', 'model-denied', 'policy-denied', 'batch-denied'])(
    'answers a statement the database refused for lack of privilege (%s) exactly as a record that is not there',
    async (failure) => {
      const missing = await request(app.getHttpServer()).get('/prisma/P2025');
      const response = await request(app.getHttpServer()).get(`/database/${failure}`);

      expect(response.status).toBe(404);
      expect(response.body).toEqual(missing.body);
      expect(response.body).toEqual({ message: 'El registro no existe', error: 'Not Found', statusCode: 404 });
    },
  );

  it('logs that refusal as an error, once, with the route and the statement Prisma names, and not what the route was asked', async () => {
    await request(app.getHttpServer()).get('/database/model-denied?search=Ana%20P%C3%A9rez');

    expect(errorsOf('PrismaExceptionFilter')).toEqual([
      [
        'La base de datos le negó un permiso a la API en GET /database/model-denied (SQLSTATE 42501); se respondió 404.',
        expect.stringContaining('Invalid `prisma.company.findMany()` invocation'),
      ],
    ]);
    expect(JSON.stringify(logs.error.mock.calls)).toContain('permission denied for table Company');
    expect(JSON.stringify(logs.error.mock.calls)).not.toContain('Ana');
    // An answered 404 is not one more error of Nest.
    expect(logs.error).toHaveBeenCalledTimes(1);
  });

  it.each(['raw-other', 'model-other', 'unknown-other'])('leaves any other failure of the database (%s) as the 500 that Nest answers and logs', async (failure) => {
    const response = await request(app.getHttpServer()).get(`/database/${failure}`);

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ statusCode: 500, message: 'Internal server error' });
    expect(errorsOf('PrismaExceptionFilter')).toEqual([]);
    expect(errorsOf('ExceptionsHandler')).toHaveLength(1);
  });

  it('does not touch an HttpException thrown by the application', async () => {
    const response = await request(app.getHttpServer()).get('/http');
    expect(response.status).toBe(409);
    expect(response.body).toEqual({ message: 'Ya existe un usuario con ese nombre de usuario', error: 'Conflict', statusCode: 409 });
  });

  it('does not touch errors that do not come from Prisma', async () => {
    const response = await request(app.getHttpServer()).get('/bug');
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ statusCode: 500, message: 'Internal server error' });
  });
});

describe('violatesUnique', () => {
  const failure = (code: string, meta?: Record<string, unknown>): Prisma.PrismaClientKnownRequestError =>
    new Prisma.PrismaClientKnownRequestError(`Prisma failed with ${code}`, { code, clientVersion, meta });

  // As Prisma 6 throws it on PostgreSQL: the columns of the index, by field name.
  it('tells the refusal of the unique index on the columns given', () => {
    const repeated = failure('P2002', { modelName: 'SystemModule', target: ['parentId', 'nameKey'] });

    expect(violatesUnique(repeated, 'nameKey')).toBe(true);
    expect(violatesUnique(repeated, 'parentId', 'nameKey')).toBe(true);
    expect(violatesUnique(failure('P2002', { target: 'SystemModule_parentId_nameKey_key' }), 'parentId', 'nameKey')).toBe(true);
  });

  it('is false for another index, another error, or one without the columns', () => {
    expect(violatesUnique(failure('P2002', { modelName: 'Company', target: ['sortKey'] }), 'nameKey')).toBe(false);
    expect(violatesUnique(failure('P2025', { target: ['nameKey'] }), 'nameKey')).toBe(false);
    expect(violatesUnique(failure('P2002'), 'nameKey')).toBe(false);
    expect(violatesUnique(new Error('P2002 nameKey'), 'nameKey')).toBe(false);
  });
});
