// Local PostgreSQL for development on machines without Docker.
// Docker Compose does not use this: it runs the real `db` service.
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const databaseDir = resolve(import.meta.dirname, '.pgdata');
const firstRun = !existsSync(resolve(databaseDir, 'PG_VERSION'));

const pg = new EmbeddedPostgres({
  databaseDir,
  user: 'support',
  password: 'support',
  port: 5433,
  persistent: true,
  // Without an explicit encoding, initdb on Windows picks the system code page (WIN1252).
  // The builtin C.UTF-8 locale behaves the same on every platform (same flags as docker-compose.yml).
  initdbFlags: ['--encoding=UTF8', '--locale=C', '--locale-provider=builtin', '--builtin-locale=C.UTF-8'],
  onLog: () => {},
});

if (firstRun) await pg.initialise();
await pg.start();
if (firstRun) await pg.createDatabase('support');

// The two connections of api/.env.example: the owner of the tables (user of this server, a
// superuser) migrates and creates the role of the API, which `npm run db:roles` prepares with the
// password of its URL. Only development values, the same in every checkout.
console.log(
  [
    'PostgreSQL de desarrollo listo en localhost:5433 (base "support"). Ctrl+C para detener.',
    '  Dueño de las tablas (DIRECT_DATABASE_URL): postgresql://support:support@localhost:5433/support?schema=public',
    '  Rol de la API (DATABASE_URL), lo prepara npm run db:roles: postgresql://support_app:support_app@localhost:5433/support?schema=public',
  ].join('\n'),
);

const shutdown = async () => {
  await pg.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
