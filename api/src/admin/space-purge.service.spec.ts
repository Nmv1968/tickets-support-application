import { Logger } from '@nestjs/common';
import { fakeAudit, fakeTenantPrisma, inSpace } from '../common/testing';
import { EventsService } from '../events/events.service';
import { spaceContext } from '../spaces/space-context';
import { RETRY_MS, SpacePurge } from './space-purge.service';

// When a purge runs, and what its failures and the end of the API do to it, over fake tables. What it
// takes, on a real PostgreSQL: database/space-purge.db-spec.ts.

/** Tables with nothing of any space left, and the spaces `deleted`, marked. `failures`: how many of the first transactions fail. */
function setup(deleted: number[] = [7], failures = 0) {
  const spaces = new Set(deleted);
  const notes = new Set<string>();
  const nothing = { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) };
  const db = fakeTenantPrisma({
    space: {
      findMany: jest.fn(() => Promise.resolve([...spaces].map((id) => ({ id })))),
      findUnique: jest.fn(({ where }: { where: { id: number } }) =>
        Promise.resolve(spaces.has(where.id) ? { id: where.id, slug: `equipo-${where.id}`, name: `Equipo ${where.id}`, deletedAt: new Date(0) } : null),
      ),
      deleteMany: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve({ count: Number(spaces.delete(where.id)) })),
    },
    instanceSetting: {
      findMany: jest.fn(() => Promise.resolve([...notes].map((key) => ({ key })))),
      upsert: jest.fn(({ where }: { where: { key: string } }) => Promise.resolve(notes.add(where.key))),
      deleteMany: jest.fn(({ where }: { where: { key: string } }) => Promise.resolve({ count: Number(notes.delete(where.key)) })),
    },
    ticket: { ...nothing, findMany: jest.fn().mockResolvedValue([]) },
    // The alerts go through a function of the database.
    $queryRaw: jest.fn().mockResolvedValue([{ purged: 0 }]),
    ...Object.fromEntries(
      ['company', 'assignee', 'supportType', 'systemModule', 'membership', 'spaceRole', 'setting', 'slaPolicy', 'aiProviderConfig', 'userPreference'].map((model) => [
        model,
        nothing,
      ]),
    ),
  });
  /** The space of each transaction, in order, with what the context says of who asks. */
  const contexts: unknown[] = [];
  const run = db.tenantTransaction.getMockImplementation()!;
  let failing = failures;
  db.tenantTransaction.mockImplementation((work, options) => {
    const { spaceId, console, userId, actor, ip } = spaceContext.getStore()!;
    contexts.push({ spaceId, console, userId, actor, ip });
    return failing-- > 0 ? Promise.reject(new Error('la base de datos no responde')) : run(work, options);
  });
  const audit = fakeAudit();
  const purge = new SpacePurge(db.client, new EventsService(), audit.service);
  return { db, audit, purge, spaces, contexts };
}

describe('SpacePurge', () => {
  let error: jest.SpyInstance;
  beforeEach(() => {
    // The purge looks at its folder of attachments, which answers through the real loop of events.
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    // A folder with no file in it: nothing of the machine that runs the tests is touched.
    process.env.UPLOAD_DIR = 'carpeta-que-no-existe';
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  const saved = process.env.UPLOAD_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = saved;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('runs after the caller goes on, in the space it purges, as the console and with nothing of the request', async () => {
    const { purge, contexts, audit } = setup();

    await inSpace(1, () => purge.start(7), { userId: 2, ip: '10.0.0.7', actor: { id: 2, username: 'ana', asSuperadmin: true } });
    expect(contexts).toEqual([]);
    await purge.settled();

    expect(contexts.length).toBeGreaterThan(0);
    expect(new Set(contexts.map((context) => JSON.stringify(context)))).toEqual(
      new Set([JSON.stringify({ spaceId: 7, console: true, userId: null, actor: null, ip: null })]),
    );
    expect(audit.events).toMatchObject([{ action: 'space.purged', spaceId: null, details: { slug: 'equipo-7', name: 'Equipo 7' } }]);
  });

  it('purges one space at a time, each one that a start finds marked', async () => {
    const { purge, contexts, spaces } = setup([7, 3, 9]);

    purge.onApplicationBootstrap();
    await purge.settled();

    const order = contexts.map((context) => (context as { spaceId: number }).spaceId);
    expect(order).toEqual([...order].sort((a, b) => [7, 3, 9].indexOf(a) - [7, 3, 9].indexOf(b)));
    expect([...spaces]).toEqual([]);
  });

  it('never throws: what fails is in the log, and it is tried again once, a little later', async () => {
    const { purge, spaces } = setup([7], 1);

    purge.start(7);
    await purge.settled();
    expect(error.mock.calls).toEqual([
      [
        'No se pudo terminar de eliminar el espacio 7. Se intenta otra vez en unos minutos y, si tampoco se puede, en el próximo arranque.',
        expect.stringContaining('la base de datos no responde'),
      ],
    ]);
    expect(spaces.has(7)).toBe(true);

    jest.advanceTimersByTime(RETRY_MS - 1);
    await purge.settled();
    expect(spaces.has(7)).toBe(true);
    jest.advanceTimersByTime(1);
    await purge.settled();

    expect(spaces.has(7)).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('leaves for the next start what fails twice, and goes on with the next space', async () => {
    const { purge, spaces } = setup([7, 8], 2);

    purge.start(7);
    await purge.settled();
    jest.advanceTimersByTime(RETRY_MS);
    await purge.settled();
    expect(error.mock.calls.map(([message]) => message as string)[1]).toBe('No se pudo terminar de eliminar el espacio 7. Se intenta otra vez en el próximo arranque.');

    purge.start(8);
    jest.advanceTimersByTime(RETRY_MS * 10);
    await purge.settled();
    expect([...spaces]).toEqual([7]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stops with the API: nothing more begins, and the purge waits for nobody', async () => {
    const { db, purge, spaces } = setup([7, 8], 1);
    purge.start(7);
    await purge.settled();
    const run = db.tenantTransaction.getMockImplementation()!;
    let finish!: () => void;
    // One transaction in progress as the API stops.
    db.tenantTransaction.mockImplementationOnce(async (work, options) => {
      await new Promise<void>((resolve) => (finish = resolve));
      return run(work, options);
    });
    purge.start(8);
    while (!finish) await new Promise((resolve) => setImmediate(resolve));
    const before = db.tenantTransaction.mock.calls.length;

    const stopped = purge.beforeApplicationShutdown();
    finish();
    await stopped;

    expect(db.tenantTransaction).toHaveBeenCalledTimes(before);
    expect([...spaces]).toEqual([7, 8]);
    // Neither an error of its own making nor the second try of the space that failed.
    expect(error).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    purge.start(8);
    await purge.settled();
    expect(db.tenantTransaction).toHaveBeenCalledTimes(before);
  });
});
