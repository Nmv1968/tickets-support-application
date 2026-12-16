import type { DatabaseRole } from '../health/health.service';
import type { ScopedClient } from './tenant-prisma';

/** The role the queries of `db` run as, with the two attributes that put it above row-level security. */
export async function readDatabaseRole(db: Pick<ScopedClient, '$queryRaw'>): Promise<DatabaseRole> {
  const [role] = await db.$queryRaw<DatabaseRole[]>`
    SELECT current_user::text AS "user", rolsuper AS "superuser", rolbypassrls AS "bypassRls"
    FROM pg_roles WHERE rolname = current_user`;
  return role;
}

/** What whoever runs the installation does about a role the policies do not hold: the start-up makes the one of the API. */
export const OWN_ROLE_HINT = 'Cambia en el .env el nombre de la variable DATABASE_URL a DIRECT_DATABASE_URL, para que el arranque prepare un usuario propio de la API, y reinicia.';

/** Whether the policies of the database do not hold `role`: what keeps the data of the spaces apart is then the code alone. */
export const skipsRowSecurity = ({ superuser, bypassRls }: DatabaseRole): boolean => superuser || bypassRls;
