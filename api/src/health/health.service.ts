import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';

/** The 503 of a health check whose query does not reach the database. */
export const DATABASE_DOWN_MESSAGE = 'La base de datos no responde.';

/** What `GET /api/health` answers while the API is up and reaches its database. No data of anybody. */
export interface HealthDto {
  status: 'ok';
  database: 'ok';
}

/**
 * The role of PostgreSQL the queries of the API run as (`current_user`), and the two attributes
 * that put it above row-level security. Both are read: a superuser skips it whatever its
 * `rolbypassrls` says, and that can be false.
 */
export interface DatabaseRole {
  user: string;
  superuser: boolean;
  bypassRls: boolean;
}

/** What the log says of the role: a warning when row-level security does not hold it. */
export function databaseRoleNotice({ user, superuser, bypassRls }: DatabaseRole): { warning: boolean; message: string } {
  if (!superuser && !bypassRls) {
    return { warning: false, message: `La API se conecta a la base de datos como «${user}», sin SUPERUSER ni BYPASSRLS.` };
  }
  const attribute = superuser ? 'que es superusuario' : 'que tiene BYPASSRLS';
  return {
    warning: true,
    message:
      `La API se conecta a la base de datos como «${user}», ${attribute}: la seguridad por filas (RLS) no se aplica a sus consultas. ` +
      'Usa un usuario sin SUPERUSER ni BYPASSRLS: el arranque de Docker crea uno cuando DATABASE_URL no está definida.',
  };
}

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  /** What the log last said of the role: it is said once, and again only when it changes. */
  private reported: string | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * One query, which reads none of the data of the application: the role the API connects as. A
   * 503 when the database does not answer it, whatever the reason. The answer does not name the
   * role, since the route needs no session; the log does, on the first check and whenever the role
   * changes. The healthcheck of Docker Compose asks every few seconds from the start, so the line
   * comes out as the API starts, and an `ALTER ROLE` made while it runs shows at the next check.
   */
  async check(): Promise<HealthDto> {
    let role: DatabaseRole | undefined;
    try {
      [role] = await this.prisma.$queryRaw<DatabaseRole[]>`
        SELECT current_user::text AS "user", rolsuper AS "superuser", rolbypassrls AS "bypassRls"
        FROM pg_roles WHERE rolname = current_user`;
    } catch {
      throw new ServiceUnavailableException(DATABASE_DOWN_MESSAGE);
    }
    if (role) this.report(role);
    return { status: 'ok', database: 'ok' };
  }

  private report(role: DatabaseRole): void {
    const { warning, message } = databaseRoleNotice(role);
    if (message === this.reported) return;
    this.reported = message;
    if (warning) this.logger.warn(message);
    else this.logger.log(message);
  }
}
