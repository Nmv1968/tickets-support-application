import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { INestApplicationContext } from '@nestjs/common';
import { CliModule } from './cli.module';
import { planDbRoles } from './db-roles';
import { SpaceExporter } from './spaces/export/space-exporter';
import { ImportPlanner } from './spaces/import/import-plan';
import { SourceOpener } from './spaces/import/source-opener';
import { SpaceImporter } from './spaces/import/space-importer';
import { runCommand } from './spaces/space-commands';
import type { SpaceServices } from './spaces/space-commands';
import { TenantPrisma } from './spaces/tenant-prisma';

// The commands of the server (docs/multi-tenant.md 6.2): `node dist/cli.js --help` inside the container of the
// API, or after `npm run build` out of it. space-commands.ts has what each one does.

/**
 * The URL of the role of the API, which the policies that keep the spaces apart hold, and not the one of the
 * owner of the tables: `docker compose exec` gives the second one alone, as docker-compose.yml does. The start of
 * the API prepared that role. Nothing that comes after this has the other one.
 */
function connectAsTheApi(env: NodeJS.ProcessEnv): void {
  const { url } = planDbRoles(env).app;
  env.DATABASE_URL = url;
  env.DIRECT_DATABASE_URL = url;
  delete env.APP_DB_PASSWORD;
}

async function input(): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of process.stdin) parts.push(Buffer.from(part as Buffer));
  return Buffer.concat(parts).toString('utf8');
}

async function main(args: readonly string[]): Promise<number> {
  const stop = new AbortController();
  // What was begun is undone before the process ends.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort());
  let app: INestApplicationContext | undefined;
  const connect = async (): Promise<SpaceServices> => {
    await ConfigModule.envVariablesLoaded;
    connectAsTheApi(process.env);
    app = await NestFactory.createApplicationContext(CliModule, { logger: ['warn', 'error'] });
    return { prisma: app.get(TenantPrisma), exporter: app.get(SpaceExporter), opener: app.get(SourceOpener), planner: app.get(ImportPlanner), importer: app.get(SpaceImporter) };
  };
  try {
    const terminal = { out: (text: string) => console.log(text), err: (text: string) => console.error(text), env: process.env, input, signal: stop.signal };
    return await runCommand(args, terminal, connect);
  } finally {
    // The alerts and the last rows of the audit go out, and the connections close.
    await app?.close();
  }
}

// Only as the program, not when a test loads it.
if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
