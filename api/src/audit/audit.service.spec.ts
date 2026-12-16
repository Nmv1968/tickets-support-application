import { Logger } from '@nestjs/common';
import { fakeTenantPrisma, inSpace, sqlText, testStore } from '../common/testing';
import { spaceContext } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { ANONYMOUS_ACTOR, SYSTEM_ACTOR } from './actions';
import type { AuditEvent } from './actions';
import { AuditService, MAX_WAITING, REPORT_EVERY_MS } from './audit.service';

// AuditService over fake tables. What PostgreSQL does with the rows (that they stay, who may write
// them, the function of the global ones) is in database/audit.db-spec.ts.

const ANA = { id: 2, username: 'ana', asSuperadmin: false };
const DELETED: AuditEvent = { action: 'ticket.deleted', target: { type: 'ticket', id: 7 }, details: { code: 'SOP-00007' } };
const FAILED_LOGIN: AuditEvent = {
  action: 'auth.login_failed',
  actor: ANONYMOUS_ACTOR,
  target: { type: 'user', id: 2 },
  details: { username: 'ana', reason: 'wrong_password' },
};

/** The values of a call of audit_insert_global, by the name of its parameter. */
const GLOBAL_COLUMNS = ['actorUserId', 'actorUsername', 'asSuperadmin', 'action', 'targetType', 'targetId', 'details', 'ip', 'userAgent', 'dedupeKey'];

function setup() {
  /** Every row written, in order, with the context of its transaction. */
  const rows: Record<string, unknown>[] = [];
  const contexts: (SpaceStore | undefined)[] = [];
  const db = fakeTenantPrisma({
    space: { findUnique: jest.fn(({ where }: { where: { id: number } }) => Promise.resolve({ slug: `espacio-${where.id}` })) },
    auditLog: {
      createMany: jest.fn(({ data }: { data: Record<string, unknown>[]; skipDuplicates?: boolean }) => {
        contexts.push(spaceContext.getStore());
        rows.push(...data);
        return Promise.resolve({ count: data.length });
      }),
    },
    $executeRaw: jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      expect(sqlText(strings)).toMatch(/^SELECT audit_insert_global\( NULL::text, \?::integer, /);
      contexts.push(spaceContext.getStore());
      rows.push({ spaceId: null, ...Object.fromEntries(values.map((value, i) => [GLOBAL_COLUMNS[i], value])) });
      return Promise.resolve(1);
    }),
  });
  const audit = new AuditService(db.client);
  return { db, audit, rows, contexts };
}

/** Runs `work` as a request of Ana in space 1, from a browser. */
const asAna = <T>(work: () => T | Promise<T>, more: Partial<SpaceStore> = {}): Promise<T> =>
  inSpace(1, work, { userId: 2, ip: '10.0.0.7', userAgent: 'Navegador/1.0', actor: ANA, ...more });

/** The detached writes of `audit`, done. */
const written = (audit: AuditService): Promise<void> => audit.onApplicationShutdown();

describe('AuditService.watchWith', () => {
  beforeEach(() => void jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('asks for what goes with each row, and writes it after it, in its transaction: with the copies too', async () => {
    const { db, audit, rows } = setup();
    const along: [number | null, number | null | undefined, unknown][] = [];
    const write = (tx: unknown, spaceId: number | null): Promise<void> => {
      along.push([spaceId, spaceContext.getStore()?.spaceId, tx]);
      rows.push({ along: spaceId });
      return Promise.resolve();
    };
    const seen = jest.fn(() => ({ write, ended: () => undefined }));
    audit.watchWith({ seen });

    await asAna(() => db.tenantTransaction((tx) => audit.record(tx, DELETED)));
    await asAna(() => audit.recordDetached(FAILED_LOGIN, () => Promise.resolve([3, 4])));
    await written(audit);

    // Once for each event, however many rows it has.
    expect(seen).toHaveBeenCalledTimes(2);
    expect(rows.map((row) => ('along' in row ? `con ${String(row.along)}` : row.spaceId))).toEqual([1, 'con 1', null, 'con null', 3, 'con 3', 4, 'con 4']);
    expect(along.map(([spaceId, context]) => [spaceId, context])).toEqual([
      [1, 1],
      [null, null],
      [3, 3],
      [4, 4],
    ]);
  });

  it('writes nothing with a row that was there already', async () => {
    const { db, audit } = setup();
    db.auditLog.createMany.mockResolvedValue({ count: 0 });
    const write = jest.fn().mockResolvedValue(undefined);
    audit.watchWith({ seen: () => ({ write, ended: () => undefined }) });

    await asAna(() => audit.recordDetached({ action: 'auth.space_entered', details: { viaSuperadmin: true }, dedupeKey: '2:1:9' }));
    await written(audit);

    expect(write).not.toHaveBeenCalled();
  });

  it('shows it too an event that gets no row, and writes only what goes with it, wherever its copies would be', async () => {
    const { audit, rows, contexts } = setup();
    const write = (_tx: unknown, spaceId: number | null): Promise<void> => {
      rows.push({ along: spaceId, context: spaceContext.getStore()?.spaceId });
      return Promise.resolve();
    };
    const seen = jest.fn().mockReturnValueOnce(null).mockReturnValue({ write, ended: () => undefined });
    audit.watchWith({ seen });
    const copies = jest.fn(() => Promise.resolve([3]));

    await asAna(() => audit.withoutRow(FAILED_LOGIN, copies));
    await written(audit);
    // Nothing goes with it: there is nothing to look for either.
    expect(copies).not.toHaveBeenCalled();

    await asAna(() => audit.withoutRow(FAILED_LOGIN, copies));
    await written(audit);
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'auth.login_failed', ip: '10.0.0.7', details: FAILED_LOGIN.details }));
    expect(rows).toEqual([
      { along: null, context: null },
      { along: 3, context: 3 },
    ]);
    expect(contexts).toEqual([]);
  });

  it('says once whether all that goes with an event is in the database, its copies too', async () => {
    const { db, audit } = setup();
    const ended = jest.fn<void, [boolean]>();
    audit.watchWith({ seen: () => ({ write: () => Promise.resolve(), ended }) });
    const record = async (copies?: () => Promise<number[]>): Promise<unknown[]> => {
      ended.mockClear();
      await asAna(() => audit.recordDetached(FAILED_LOGIN, copies));
      await written(audit);
      return ended.mock.calls;
    };

    expect(await record(() => Promise.resolve([3, 4]))).toEqual([[true]]);
    db.auditLog.createMany.mockRejectedValueOnce(new Error('espacio en purga'));
    expect(await record(() => Promise.resolve([3, 4]))).toEqual([[false]]);
    expect(await record(() => Promise.reject(new Error('no responde')))).toEqual([[false]]);

    // The transaction did its work, and could not be committed.
    const run = db.tenantTransaction.getMockImplementation()!;
    db.tenantTransaction.mockImplementationOnce(async (work, options) => {
      await run(work, options);
      throw new Error('transacción vencida');
    });
    expect(await record()).toEqual([[false]]);
    expect(await record()).toEqual([[true]]);
  });

  it('says that one there was no room for is not there', async () => {
    const { db, audit } = setup();
    const ended = jest.fn<void, [boolean]>();
    audit.watchWith({ seen: () => ({ write: () => Promise.resolve(), ended }) });
    let go: () => void = () => undefined;
    const run = db.tenantTransaction.getMockImplementation()!;
    db.tenantTransaction.mockImplementationOnce(async (work, options) => {
      await new Promise<void>((resolve) => (go = resolve));
      return run(work, options);
    });

    await asAna(() => {
      for (let i = 0; i < MAX_WAITING + 2; i++) audit.recordDetached(FAILED_LOGIN);
    });
    expect(ended.mock.calls).toEqual([[false], [false]]);
    await new Promise((resolve) => setImmediate(resolve));
    go();
    await written(audit);
    expect(ended.mock.calls.filter(([stored]) => stored)).toHaveLength(MAX_WAITING);
  });
});

describe('AuditService.record', () => {
  it('writes the row in the transaction of the change, with who, the space, its slug and where from, taken from the context', async () => {
    const { db, audit, rows, contexts } = setup();

    await asAna(() => db.tenantTransaction((tx) => audit.record(tx, DELETED)));

    expect(rows).toEqual([
      {
        spaceId: 1,
        spaceSlug: 'espacio-1',
        actorUserId: 2,
        actorUsername: 'ana',
        asSuperadmin: false,
        action: 'ticket.deleted',
        targetType: 'ticket',
        targetId: '7',
        details: { code: 'SOP-00007' },
        ip: '10.0.0.7',
        userAgent: 'Navegador/1.0',
        dedupeKey: null,
      },
    ]);
    expect(contexts[0]?.tx).toBe(db.tx);
    expect(db.auditLog.createMany.mock.calls[0][0].skipDuplicates).toBe(false);
  });

  it('says when they did it as a superadmin: without a role in the space, or from the console', async () => {
    const { db, audit, rows } = setup();
    const record = () => db.tenantTransaction((tx) => audit.record(tx, DELETED));

    await asAna(record, { actor: { ...ANA, asSuperadmin: true } });
    await asAna(record, { console: true });
    await asAna(() => db.tenantTransaction((tx) => audit.record(tx, { ...DELETED, actor: SYSTEM_ACTOR })), { console: true });

    expect(rows.map(({ actorUsername, asSuperadmin }) => ({ actorUsername, asSuperadmin }))).toEqual([
      { actorUsername: 'ana', asSuperadmin: true },
      { actorUsername: 'ana', asSuperadmin: true },
      // The API itself is nobody.
      { actorUsername: 'system', asSuperadmin: false },
    ]);
  });

  it('writes an event of the whole installation through the function of the database, whatever the space', async () => {
    const { db, audit, rows } = setup();

    await asAna(() => db.tenantTransaction((tx) => audit.record(tx, { action: 'auth.password_changed' })));
    await asAna(() => db.tenantTransaction((tx) => audit.record(tx, FAILED_LOGIN)));

    expect(db.auditLog.createMany).not.toHaveBeenCalled();
    expect(rows).toMatchObject([
      { spaceId: null, actorUserId: 2, actorUsername: 'ana', action: 'auth.password_changed', targetType: null, targetId: null, details: null, ip: '10.0.0.7' },
      { spaceId: null, actorUserId: null, actorUsername: 'anonymous', targetId: '2', details: '{"username":"ana","reason":"wrong_password"}' },
    ]);
  });

  // Its administrators read what the installation did with their space, and it stays once the space is gone.
  it('writes what is done to a space twice: for the whole installation and in that space', async () => {
    const { db, audit, rows } = setup();
    const suspended: AuditEvent = { action: 'space.suspended', target: { type: 'space', id: 1 }, details: { slug: 'espacio-1', name: 'Espacio 1' } };

    await asAna(() => db.tenantTransaction((tx) => audit.record(tx, suspended)), { console: true });

    const row = { action: 'space.suspended', targetType: 'space', targetId: '1', actorUsername: 'ana', asSuperadmin: true };
    expect(rows).toEqual([expect.objectContaining({ ...row, spaceId: null }), expect.objectContaining({ ...row, spaceId: 1, spaceSlug: 'espacio-1' })]);
  });

  it('writes the copies it is told in those spaces, each as of its own, in the transaction of the change', async () => {
    const { db, audit, rows, contexts } = setup();
    const before: unknown[] = [];
    db.$executeRaw.mockImplementation((strings, ...values) => {
      if (sqlText(strings).includes('set_config')) before.push(values[0]);
      else rows.push({ spaceId: null });
      return Promise.resolve(1);
    });
    const reset: AuditEvent = { action: 'user.password_reset', target: { type: 'user', id: 5 }, details: { username: 'beto' } };

    const after = await spaceContext.run(testStore(null, { actor: ANA, console: true }), () =>
      db.tenantTransaction(async (tx) => {
        await audit.record(tx, reset, [4, 9]);
        return spaceContext.getStore()?.spaceId;
      }),
    );

    expect(rows).toEqual([
      { spaceId: null },
      ...[4, 9].map((spaceId) => expect.objectContaining({ spaceId, spaceSlug: `espacio-${spaceId}`, action: 'user.password_reset' }) as unknown),
    ]);
    expect(contexts.map((store) => [store?.spaceId, store?.tx === db.tx])).toEqual([
      [4, true],
      [9, true],
    ]);
    // To each space and back, in the context and in the database.
    expect([before, after]).toEqual([['4', '', '9', ''], null]);
    // Only from the transaction in progress.
    await expect(spaceContext.run(testStore(null, { actor: ANA }), () => audit.record(db.tx, reset, [4]))).rejects.toThrow(
      'inOtherSpace va dentro de la tenantTransaction en curso',
    );
  });

  it('writes an event with a dedupeKey only if it is not there yet', async () => {
    const { db, audit } = setup();

    await asAna(() => db.tenantTransaction((tx) => audit.record(tx, { ...DELETED, dedupeKey: 'ticket.deleted:7' })));

    expect(db.auditLog.createMany.mock.calls[0][0]).toMatchObject({ data: [{ dedupeKey: 'ticket.deleted:7' }], skipDuplicates: true });
  });

  it('fails the change when it cannot write, or nobody says who did it, or an event of a space has none', async () => {
    const { db, audit, rows } = setup();
    const record = () => db.tenantTransaction((tx) => audit.record(tx, DELETED));

    await expect(inSpace(1, record)).rejects.toThrow('ticket.deleted no dice quién lo hizo');
    await expect(spaceContext.run(testStore(null, { actor: ANA }), record)).rejects.toThrow('El contexto no tiene un espacio');
    db.auditLog.createMany.mockRejectedValueOnce(new Error('sin permiso'));
    await expect(asAna(record)).rejects.toThrow('sin permiso');

    expect(rows).toEqual([]);
  });
});

describe('AuditService.recordDetached', () => {
  let error: jest.SpyInstance;

  beforeEach(() => {
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('writes nothing before the caller goes on, and then a row with the context of the request, in a transaction of its own', async () => {
    const { db, audit, rows, contexts } = setup();

    await asAna(async () => {
      audit.recordDetached({ ...DELETED });
      expect(db.tenantTransaction).not.toHaveBeenCalled();
      // Nor in the microtasks a route that only has to answer goes through.
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(db.tenantTransaction).not.toHaveBeenCalled();
    });
    await written(audit);

    expect(rows).toMatchObject([{ spaceId: 1, spaceSlug: 'espacio-1', actorUsername: 'ana', ip: '10.0.0.7', userAgent: 'Navegador/1.0' }]);
    // Nothing of the request is left in the context it is written in.
    expect(contexts).toEqual([{ ...testStore(1), tx: db.tx }]);
  });

  it('writes apart from the transaction it is called in', async () => {
    const { db, audit, rows } = setup();

    const failed = asAna(() =>
      db.tenantTransaction(() => {
        audit.recordDetached(FAILED_LOGIN);
        return Promise.reject(new Error('deshecho'));
      }),
    );
    await expect(failed).rejects.toThrow('deshecho');
    await written(audit);

    expect(rows).toMatchObject([{ action: 'auth.login_failed', spaceId: null }]);
  });

  it('keeps the events in the order they were told, one at a time, with the copies of each after it', async () => {
    const { audit, rows } = setup();
    const copies = jest.fn(() => {
      // Out of the request, like the rows.
      expect(spaceContext.getStore()).toEqual(testStore(null));
      return Promise.resolve([4, 5]);
    });

    await asAna(() => {
      audit.recordDetached(FAILED_LOGIN, copies);
      expect(copies).not.toHaveBeenCalled();
      audit.recordDetached({ action: 'auth.login_succeeded' });
    });
    await written(audit);

    expect(rows.map(({ action, spaceId, spaceSlug }) => [action, spaceId, spaceSlug])).toEqual([
      ['auth.login_failed', null, undefined],
      ['auth.login_failed', 4, 'espacio-4'],
      ['auth.login_failed', 5, 'espacio-5'],
      ['auth.login_succeeded', null, undefined],
    ]);
    expect(rows[1]).toMatchObject({ details: { username: 'ana', reason: 'wrong_password' }, actorUsername: 'anonymous', ip: '10.0.0.7' });
  });

  it('never throws: what is not written is said in the log, at once and then once a minute at most, with how many', async () => {
    const { db, audit, rows } = setup();
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    db.$executeRaw.mockRejectedValue(new Error('\nInvalid `prisma.$executeRaw()` invocation:\n\nno hay conexión'));

    await asAna(async () => {
      for (let i = 0; i < 3; i++) audit.recordDetached(FAILED_LOGIN);
      await written(audit);
      now += REPORT_EVERY_MS;
      audit.recordDetached(FAILED_LOGIN);
    });
    await written(audit);

    const failure = 'No se pudo escribir en la auditoría el evento auth.login_failed: no hay conexión';
    expect(error.mock.calls.map(([line]: unknown[]) => line)).toEqual([
      `${failure}. Lo que registra sí ocurrió.`,
      // The stop of the first `written`, which is the one of the API.
      '2 eventos de auditoría no se pudieron escribir desde el último aviso.',
      `${failure} (y otros 2 desde el último aviso). Lo que registra sí ocurrió.`,
    ]);

    // The next ones are written as always, and an event without a context, or without who did it, is only logged.
    db.$executeRaw.mockRestore();
    expect(() => audit.recordDetached(DELETED)).not.toThrow();
    await inSpace(1, () => expect(() => audit.recordDetached(DELETED)).not.toThrow());
    await asAna(() => audit.recordDetached(DELETED));
    await written(audit);
    expect(rows).toHaveLength(1);
  });

  it('goes on with the copies when one space fails', async () => {
    const { db, audit, rows } = setup();
    db.auditLog.createMany.mockRejectedValueOnce(new Error('espacio en purga'));

    await asAna(() => audit.recordDetached(FAILED_LOGIN, () => Promise.resolve([4, 5])));
    await written(audit);

    expect(rows.map(({ spaceId }) => spaceId)).toEqual([null, 5]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('tells who recorded an event that it was not written, and not that a copy was not', async () => {
    const { db, audit, rows } = setup();
    const lost = jest.fn();
    db.auditLog.createMany.mockRejectedValueOnce(new Error('sin permiso'));

    await asAna(() => audit.recordDetached(DELETED, undefined, lost));
    expect(lost).not.toHaveBeenCalled();
    await written(audit);
    expect(lost).toHaveBeenCalledTimes(1);
    // Nobody says who did it: there is no row to write.
    await inSpace(1, () => audit.recordDetached(DELETED, undefined, lost));
    expect(lost).toHaveBeenCalledTimes(2);

    await asAna(() => audit.recordDetached(DELETED, undefined, lost));
    await written(audit);
    db.auditLog.createMany.mockRejectedValueOnce(new Error('espacio en purga'));
    await asAna(() => audit.recordDetached(FAILED_LOGIN, () => Promise.resolve([4]), lost));
    await written(audit);

    expect(rows.map(({ action }) => action)).toEqual(['ticket.deleted', 'auth.login_failed']);
    expect(lost).toHaveBeenCalledTimes(2);
  });

  it('does not pile up events without end while the database does not answer, and stops without them', async () => {
    const { db, audit } = setup();
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'Date', 'queueMicrotask', 'nextTick'] });
    try {
      db.tenantTransaction.mockImplementation(() => new Promise(() => undefined));
      const lost = jest.fn();

      await asAna(() => {
        for (let i = 0; i < MAX_WAITING + 5; i++) audit.recordDetached(FAILED_LOGIN, undefined, lost);
      });
      expect(lost).toHaveBeenCalledTimes(5);
      const stopped = audit.onApplicationShutdown();
      await jest.advanceTimersByTimeAsync(3000);
      await stopped;

      expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
      expect(error.mock.calls.map(([line]: unknown[]) => line)).toEqual([
        `No se pudo escribir en la auditoría el evento auth.login_failed: ya hay ${MAX_WAITING} eventos esperando. Lo que registra sí ocurrió.`,
        `El API se detiene sin escribir ${MAX_WAITING} eventos de auditoría: la base de datos no respondió a tiempo.`,
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});
