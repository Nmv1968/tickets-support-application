import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { sqlText } from '../common/testing';
import type { PrismaService } from '../prisma.service';
import { HealthController } from './health.controller';
import { DATABASE_DOWN_MESSAGE, HealthService, databaseRoleNotice } from './health.service';
import type { DatabaseRole } from './health.service';

/** The role the API connects as when the start of Docker made it. */
const APP_ROLE: DatabaseRole = { user: 'support_app', superuser: false, bypassRls: false };

/** The superuser of the official image of PostgreSQL (POSTGRES_USER), as PostgreSQL 17 reports it: with both attributes. */
const OWNER: DatabaseRole = { user: 'support', superuser: true, bypassRls: true };

const APP_ROLE_LINE = 'La API se conecta a la base de datos como «support_app», sin SUPERUSER ni BYPASSRLS.';

describe('the health check', () => {
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const controllerOn = (queryRaw: jest.Mock) => new HealthController(new HealthService({ $queryRaw: queryRaw } as unknown as PrismaService));

  it('says the API is up and reaches its database, after one query that reads only which role it connects as', async () => {
    const queryRaw = jest.fn().mockResolvedValue([APP_ROLE]);

    expect(await controllerOn(queryRaw).check()).toEqual({ status: 'ok', database: 'ok' });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [sql, ...values] = queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(sqlText(sql)).toBe(
      'SELECT current_user::text AS "user", rolsuper AS "superuser", rolbypassrls AS "bypassRls" FROM pg_roles WHERE rolname = current_user',
    );
    expect(values).toEqual([]);
  });

  // The route needs no session: whoever asks learns nothing of the database, not even when it is
  // the thing the log warns about.
  it('does not name the role in its answer, even one that row-level security does not hold', async () => {
    expect(await controllerOn(jest.fn().mockResolvedValue([OWNER])).check()).toEqual({ status: 'ok', database: 'ok' });
  });

  it('answers 503 in Spanish when the database does not answer, whatever the reason, and logs nothing of the role', async () => {
    for (const failure of [new Error("Can't reach database server at db:5432"), new Error('Timed out fetching a new connection from the connection pool')]) {
      await expect(controllerOn(jest.fn().mockRejectedValue(failure)).check()).rejects.toEqual(new ServiceUnavailableException(DATABASE_DOWN_MESSAGE));
    }
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  // Docker Compose asks every five seconds: a line each time would bury the rest of the log.
  it('logs the role it connects as once, not at every check', async () => {
    const controller = controllerOn(jest.fn().mockResolvedValue([APP_ROLE]));

    for (let check = 0; check < 3; check++) await controller.check();

    expect(log.mock.calls).toEqual([[APP_ROLE_LINE]]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once when row-level security does not hold the role', async () => {
    const controller = controllerOn(jest.fn().mockResolvedValue([OWNER]));

    for (let check = 0; check < 3; check++) await controller.check();

    expect(warn.mock.calls).toEqual([[databaseRoleNotice(OWNER).message]]);
    expect(log).not.toHaveBeenCalled();
  });

  it('says it again when the role changes while the API runs, as after an ALTER ROLE', async () => {
    const bypassing: DatabaseRole = { ...APP_ROLE, bypassRls: true };
    const queryRaw = jest.fn().mockResolvedValueOnce([APP_ROLE]).mockResolvedValueOnce([bypassing]).mockResolvedValueOnce([bypassing]).mockResolvedValue([APP_ROLE]);
    const controller = controllerOn(queryRaw);

    for (let check = 0; check < 4; check++) await controller.check();

    expect(log.mock.calls).toEqual([[APP_ROLE_LINE], [APP_ROLE_LINE]]);
    expect(warn.mock.calls).toEqual([[databaseRoleNotice(bypassing).message]]);
  });
});

describe('databaseRoleNotice', () => {
  it('only informs for a role without SUPERUSER or BYPASSRLS', () => {
    expect(databaseRoleNotice(APP_ROLE)).toEqual({ warning: false, message: APP_ROLE_LINE });
  });

  // A superuser skips row-level security even when its rolbypassrls is false, as one created with
  // `CREATE ROLE … SUPERUSER` alone reports it.
  it.each([
    [OWNER, 'que es superusuario'],
    [{ user: 'support', superuser: true, bypassRls: false }, 'que es superusuario'],
    [{ user: 'support_app', superuser: false, bypassRls: true }, 'que tiene BYPASSRLS'],
  ])('warns in Spanish for %o, and says how to fix it', (role, attribute) => {
    expect(databaseRoleNotice(role)).toEqual({
      warning: true,
      message:
        `La API se conecta a la base de datos como «${role.user}», ${attribute}: la seguridad por filas (RLS) no se aplica a sus consultas. ` +
        'Usa un usuario sin SUPERUSER ni BYPASSRLS: el arranque de Docker crea uno cuando DATABASE_URL no está definida.',
    });
  });
});
