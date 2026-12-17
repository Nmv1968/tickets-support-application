import { PrismaService, connectionLimit, transactionMaxWait } from './prisma.service';

// Closing the application, the server first answers the requests it had: only then do the
// connections to the database close, instead of being cut when the process ends.
describe('the client of the database', () => {
  it('disconnects as the last step of closing the application', async () => {
    const prisma = new PrismaService();
    const disconnect = jest.spyOn(prisma, '$disconnect').mockResolvedValue();

    await prisma.onApplicationShutdown();

    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});

// What may hold connections for long takes part of them only (dashboard/dashboard-readings.ts).
describe('the connections of the API', () => {
  const url = (query: string): string => `postgresql://support_app:clave@db:5432/support?${query}`;

  it('are the connection_limit of the URL, or the fewest Prisma would open without one', () => {
    expect(connectionLimit(url('schema=public&connection_limit=10&pool_timeout=10'))).toBe(10);
    expect(connectionLimit(url('connection_limit=10&connection_limit=4'))).toBe(4);
    for (const given of ['', 'no es una url', url('schema=public'), url('connection_limit=diez')]) expect(connectionLimit(given)).toBe(3);
  });
});

// A transaction waits for a connection as long as a single query does (docs/multi-tenant.md 3.3).
describe('the wait of a transaction for a free connection', () => {
  const url = (query: string): string => `postgresql://support_app:clave@db:5432/support?${query}`;

  it('is the pool_timeout of the URL, in milliseconds', () => {
    expect(transactionMaxWait(url('schema=public&connection_limit=10&pool_timeout=10'))).toBe(10_000);
    expect(transactionMaxWait(url('pool_timeout=30'))).toBe(30_000);
    // As Prisma reads it: the last one counts, and a "+" written as %2B is a sign.
    expect(transactionMaxWait(url('pool_timeout=10&pool_timeout=45'))).toBe(45_000);
    expect(transactionMaxWait(url('pool_timeout=%2B20'))).toBe(20_000);
  });

  it("is Prisma's default, 10 s, without a pool_timeout Prisma can read", () => {
    for (const given of ['', 'no es una url', url('schema=public'), url('pool_timeout=diez'), url('pool_timeout=-5'), url('pool_timeout=')]) {
      expect(transactionMaxWait(given)).toBe(10_000);
    }
  });

  // pool_timeout=0 waits for ever. A timer of Node longer than 2^31 - 1 ms would fire at once.
  it('has no practical limit with pool_timeout=0, and never goes past what a timer can wait', () => {
    expect(transactionMaxWait(url('pool_timeout=0'))).toBe(2_147_483_647);
    expect(transactionMaxWait(url('pool_timeout=18446744073709551615'))).toBe(2_147_483_647);
  });

  it('reads DATABASE_URL when it is given no URL, on each call', () => {
    const saved = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = url('pool_timeout=25');
      expect(transactionMaxWait()).toBe(25_000);
      process.env.DATABASE_URL = url('pool_timeout=12');
      expect(transactionMaxWait()).toBe(12_000);
    } finally {
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
    }
  });
});
