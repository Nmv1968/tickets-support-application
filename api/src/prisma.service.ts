import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/** What Prisma waits for a free connection when the URL gives no `pool_timeout`: 10 s. */
const DEFAULT_POOL_WAIT = 10_000;

/** The longest a timer of Node can wait, about 24.8 days: the wait of `pool_timeout=0`, which has no limit. */
const LONGEST_WAIT = 2_147_483_647;

/**
 * How long an interactive transaction (`$transaction(async (tx) => …)`) waits for a free connection
 * of the pool, in milliseconds: the `pool_timeout` of `url`, the URL the API connects with, as long as
 * a single query waits (docs/multi-tenant.md 3.3). The operator sets it with `DB_POOL_TIMEOUT`. With
 * Prisma's own default, 2 s, a transaction fails with P2028 (a 503) when the pool is busy, long before
 * a single query would. Its `timeout` is set by each use. `tenantTransaction` (spaces/tenant-prisma.ts) opens
 * every transaction of the API with it.
 *
 * Read on each use, not once as this module loads: in development the .env files are loaded after it
 * (ConfigModule). Of several `pool_timeout`, the last one counts, as for Prisma. Without one, or with
 * one Prisma could not read (the API would not have started), it is Prisma's default, 10 s. Bounded
 * by the longest wait of a timer: past it, Node would fire the timer at once.
 */
export function transactionMaxWait(url: string | undefined = process.env.DATABASE_URL): number {
  let given: string | undefined;
  try {
    given = url ? new URL(url).searchParams.getAll('pool_timeout').at(-1) : undefined;
  } catch {
    given = undefined;
  }
  if (given === undefined || !/^\+?[0-9]+$/.test(given)) return DEFAULT_POOL_WAIT;
  const seconds = Number(given);
  return seconds === 0 ? LONGEST_WAIT : Math.min(seconds * 1000, LONGEST_WAIT);
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  /**
   * The last step of closing the application, once the server has answered the requests it had:
   * the connections to the database close instead of being cut when the process ends.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}
