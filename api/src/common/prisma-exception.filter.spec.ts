import { All, ConflictException, Controller, Get, Param } from '@nestjs/common';
import type { INestApplication, LoggerService } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { BUSY_MESSAGE, PrismaExceptionFilter, UNFINISHED_MESSAGE, violatesUnique } from './prisma-exception.filter';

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
  // A statement cut by its statement_timeout, raw and of a model: the 503 of a busy database.
  'raw-canceled': () => rawFailure('57014', 'ERROR: canceling statement due to statement timeout'),
  'model-canceled': () => new Prisma.PrismaClientUnknownRequestError(modelFailure('57014', 'canceling statement due to statement timeout'), { clientVersion }),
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

// Every method on the routes of the errors of the database: what the 503 says depends on whether
// the request only reads (GET) or writes.
@Controller()
class FailingController {
  @All('prisma/:code')
  prisma(@Param('code') code: string): never {
    throw new Prisma.PrismaClientKnownRequestError(`Prisma failed with ${code}`, { code, clientVersion });
  }

  @All('database/:failure')
  database(@Param('failure') failure: string): never {
    throw DATABASE_FAILURES[failure]();
  }

  // A write that left a column without a value, as Prisma 6.19 throws it for the spaceId of a row
  // written without the context of a space.
  @Get('null-column')
  nullColumn(): never {
    throw new Prisma.PrismaClientKnownRequestError('Null constraint violation on the fields: (`spaceId`)', {
      code: 'P2011',
      clientVersion,
      meta: { modelName: 'Company', constraint: ['spaceId'] },
    });
  }

  // A query that work left running after a transaction sent to it once the transaction ended, as
  // Prisma 6.19 throws it (database/tenant-context.db-spec.ts), after a commit or after a rollback.
  @All('late-work/:end')
  lateWork(@Param('end') end: string): never {
    const ended = end === 'committed' ? 'a committed transaction' : 'a transaction that was rolled back';
    throw new Prisma.PrismaClientKnownRequestError(
      `\nInvalid \`prisma.company.create()\` invocation:\n\n\nTransaction API error: Transaction already closed: A query cannot be executed on ${ended}.`,
      { code: 'P2028', clientVersion, meta: { modelName: 'Company' } },
    );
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

  /** A request with `method` (GET, POST…) to `url`. */
  const send = (method: string, url: string) => request(app.getHttpServer())[method.toLowerCase() as 'get' | 'head' | 'post' | 'patch' | 'delete'](url);

  /** The warnings logged with that context, each as its arguments without the context. */
  const warningsOf = (context: string): unknown[][] => logs.warn.mock.calls.filter((call: unknown[]) => call.at(-1) === context).map((call: unknown[]) => call.slice(0, -1));

  beforeEach(() => {
    logs.error.mockClear();
    logs.warn.mockClear();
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
    // A query that waited for a connection longer than the pool_timeout of the URL (spike S4).
    [
      'P2024',
      503,
      {
        message: 'El sistema está ocupado con otra operación y no se guardó nada. Intenta de nuevo en unos momentos.',
        error: 'Service Unavailable',
        statusCode: 503,
      },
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

  // Nest logs no HttpException: without a line of its own, a pool that runs out would leave no trace.
  it.each([
    ['/prisma/P2024', 'La base de datos no atendió a tiempo (P2024) en GET /prisma/P2024: Prisma failed with P2024; se respondió 503.'],
    ['/prisma/P2028', 'La base de datos no atendió a tiempo (P2028) en GET /prisma/P2028: Prisma failed with P2028; se respondió 503.'],
    // A statement cut by its statement_timeout, the time of its transaction (spaces/tenant-prisma.ts).
    [
      '/database/raw-canceled',
      'La base de datos no atendió a tiempo (SQLSTATE 57014) en GET /database/raw-canceled: ' +
        'Raw query failed. Code: `57014`. Message: `ERROR: canceling statement due to statement timeout`; se respondió 503.',
    ],
    [
      '/database/model-canceled',
      expect.stringMatching(/^La base de datos no atendió a tiempo \(SQLSTATE 57014\) en GET \/database\/model-canceled: ConnectorError\(.*statement timeout.*\); se respondió 503\.$/),
    ],
  ])('logs a request the database could not take in time (%s) as a warning, once, and answers the 503', async (url, warning) => {
    const response = await request(app.getHttpServer()).get(`${url}?q=Ana`);

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      message: 'El sistema está ocupado con otra operación y no se guardó nada. Intenta de nuevo en unos momentos.',
      error: 'Service Unavailable',
      statusCode: 503,
    });
    expect(warningsOf('PrismaExceptionFilter')).toEqual([[warning]]);
    expect(JSON.stringify(logs.warn.mock.calls)).not.toContain('Ana');
    expect(logs.error).not.toHaveBeenCalled();
  });

  it.each([
    ['committed', 'a committed transaction'],
    ['rolled-back', 'a transaction that was rolled back'],
  ])('logs the P2028 of work left running after its transaction (%s) as an error, a bug and not load', async (end, ended) => {
    const response = await request(app.getHttpServer()).get(`/late-work/${end}`);

    expect(response.status).toBe(503);
    expect(errorsOf('PrismaExceptionFilter')).toEqual([
      [
        `Una consulta llegó a una transacción que ya había terminado (P2028) en GET /late-work/${end}: ` +
          `Transaction API error: Transaction already closed: A query cannot be executed on ${ended}; se respondió 503. ` +
          'Es trabajo que la función de tenantTransaction dejó corriendo sin esperarlo (docs/multi-tenant.md 3.2).',
        expect.stringContaining('Invalid `prisma.company.create()` invocation'),
      ],
    ]);
    expect(logs.error).toHaveBeenCalledTimes(1);
    expect(warningsOf('PrismaExceptionFilter')).toEqual([]);
  });

  // Nothing of a read was stored, and a P2028 is a transaction undone or never started: the 503 says so.
  it.each([
    ['GET', '/prisma/P2024'],
    ['GET', '/database/model-canceled'],
    ['GET', '/late-work/committed'],
    ['HEAD', '/prisma/P2024'],
    ['POST', '/prisma/P2028'],
    ['PATCH', '/prisma/P2028'],
  ])('says that nothing was stored for %s %s', async (method, url) => {
    const response = await send(method, url);

    expect(response.status).toBe(503);
    // A HEAD has no body.
    if (method !== 'HEAD') expect(response.body).toEqual({ message: BUSY_MESSAGE, error: 'Service Unavailable', statusCode: 503 });
    expect(BUSY_MESSAGE).toBe('El sistema está ocupado con otra operación y no se guardó nada. Intenta de nuevo en unos momentos.');
  });

  // The P2024 or the 57014 of a write may come from the read after its commit (the new case that
  // TicketsService.create reads back), and work left running may fail after one: a retry would store
  // it twice.
  it.each([
    ['POST', '/prisma/P2024'],
    ['PATCH', '/database/raw-canceled'],
    ['POST', '/database/model-canceled'],
    ['DELETE', '/late-work/committed'],
  ])('promises nothing for a write it cannot tell was stored: %s %s', async (method, url) => {
    const response = await send(method, url);

    expect(response.status).toBe(503);
    expect(response.body).toEqual({ message: UNFINISHED_MESSAGE, error: 'Service Unavailable', statusCode: 503 });
    expect(UNFINISHED_MESSAGE).toBe('El sistema está ocupado y no pudo terminar la operación. Revisa si el cambio quedó guardado antes de intentarlo de nuevo.');
  });

  it('leaves any other Prisma error as the 500 of Nest', async () => {
    const response = await request(app.getHttpServer()).get('/prisma/P2000');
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

  it.each([
    ['raw-denied', 'permission denied for table _prisma_migrations', 'prisma.$queryRaw()'],
    ['model-denied', 'permission denied for table Company', 'prisma.company.findMany()'],
    ['policy-denied', 'new row violates row-level security policy for table "SystemModule"', 'prisma.systemModule.create()'],
  ])('logs that refusal (%s) as an error, once, with the route, what PostgreSQL said and the statement Prisma names, and not what the route was asked', async (failure, reason, statement) => {
    await request(app.getHttpServer()).get(`/database/${failure}?search=Ana%20P%C3%A9rez`);

    expect(errorsOf('PrismaExceptionFilter')).toEqual([
      [
        `La base de datos le negó un permiso a la API en GET /database/${failure} (SQLSTATE 42501): ${reason}; se respondió 404.`,
        expect.stringContaining(`Invalid \`${statement}\` invocation`),
      ],
    ]);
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

  // With the default of spaceId (docs/multi-tenant.md 3.4), a write without the context of a space.
  it('logs a column left without a value (P2011) as an error, once, and answers the 500 of any other failure', async () => {
    const response = await request(app.getHttpServer()).get('/null-column?q=Ana');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ statusCode: 500, message: 'Internal server error' });
    expect(errorsOf('PrismaExceptionFilter')).toEqual([
      [
        'Una escritura dejó sin valor una columna obligatoria (spaceId, P2011) en GET /null-column; se respondió 500. ' +
          'Si es spaceId, la escritura corrió sin el contexto de un espacio (docs/multi-tenant.md 3.4).',
        expect.stringContaining('Null constraint violation'),
      ],
    ]);
    expect(logs.error).toHaveBeenCalledTimes(1);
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

    expect(violatesUnique(repeated, 'SystemModule', 'nameKey')).toBe(true);
    expect(violatesUnique(repeated, 'SystemModule', 'parentId', 'nameKey')).toBe(true);
    expect(violatesUnique(failure('P2002', { modelName: 'SystemModule', target: 'SystemModule_parentId_nameKey_key' }), 'SystemModule', 'parentId', 'nameKey')).toBe(true);
  });

  // What the role of the API gets: the policies of the table make PostgreSQL leave the detail out.
  it('tells it by the model alone when Prisma cannot say the columns', () => {
    const hidden = failure('P2002', { modelName: 'User', target: null });

    expect(violatesUnique(hidden, 'User', 'username')).toBe(true);
    // Another table written in the same transaction.
    expect(violatesUnique(hidden, 'Membership', 'userId')).toBe(false);
  });

  it('is false for another index, another table or another error', () => {
    expect(violatesUnique(failure('P2002', { modelName: 'Company', target: ['sortKey'] }), 'Company', 'nameKey')).toBe(false);
    expect(violatesUnique(failure('P2002', { modelName: 'Company', target: ['nameKey'] }), 'Assignee', 'nameKey')).toBe(false);
    expect(violatesUnique(failure('P2025', { modelName: 'Assignee', target: ['nameKey'] }), 'Assignee', 'nameKey')).toBe(false);
    expect(violatesUnique(failure('P2002'), 'Assignee', 'nameKey')).toBe(false);
    expect(violatesUnique(new Error('P2002 nameKey'), 'Assignee', 'nameKey')).toBe(false);
  });
});
