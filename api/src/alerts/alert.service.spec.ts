import { Logger } from '@nestjs/common';
import { ANONYMOUS_ACTOR, SYSTEM_ACTOR } from '../audit/actions';
import type { AuditEvent } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { LoginAudit, ROWS_PER_MINUTE } from '../auth/login-audit';
import { fakeTenantPrisma, inSpace, spaceOf, sqlText } from '../common/testing';
import { EventsService } from '../events/events.service';
import { spaceContext } from '../spaces/space-context';
import { AlertService, LOOKS_MS, OWN_ALERTS } from './alert.service';
import type { AlertWebhook } from './alert-webhook';
import type { StoredAlert } from './alerts';

// What each event of the audit makes an alert of, over fake tables: the real AuditService, with the
// service of the alerts watching it. What PostgreSQL does with the rows is in database/alerts.db-spec.ts.

const ANA = { id: 2, username: 'ana', asSuperadmin: true };
const NOW = new Date('2026-12-16T12:00:00Z');

type Row = Pick<StoredAlert, 'id' | 'kind' | 'actorUserId' | 'actorUsername' | 'details'> & { spaceId: number | null; dedupeKey: string | null };

function setup(env: NodeJS.ProcessEnv = {}) {
  const variables = ['ALERT_USER_FAILURES', 'ALERT_ADDRESS_FAILURES', 'ALERT_WINDOW_MINUTES'];
  for (const name of variables) delete process.env[name];
  Object.assign(process.env, env);
  const alerts: Row[] = [];
  /** The ones whose transaction was undone, as far as a read of them knows. */
  const undone = new Set<number>();
  let lastId = 0;
  const add = (row: Omit<Row, 'id'>): number | null => {
    if (row.dedupeKey !== null && alerts.some(({ dedupeKey }) => dedupeKey === row.dedupeKey)) return null;
    alerts.push({ id: ++lastId, ...row });
    return lastId;
  };
  const db = fakeTenantPrisma({
    space: { findUnique: jest.fn(() => Promise.resolve({ slug: 'espacio' })) },
    auditLog: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      expect(sqlText(strings)).toMatch(/^SELECT app_alert_insert\(/);
      const [kind, actorUserId, actorUsername, details, dedupeKey] = values as [string, number | null, string | null, string, string | null];
      return Promise.resolve([{ id: add({ spaceId: null, kind, actorUserId, actorUsername, details: JSON.parse(details) as unknown, dedupeKey }) }]);
    }),
    alert: {
      createManyAndReturn: jest.fn(({ data }: { data: Omit<Row, 'id'>[] }) => {
        // In the space of its row, as the policies of the database ask.
        expect(spaceContext.getStore()?.spaceId).toBe(data[0].spaceId);
        const id = add(data[0]);
        return Promise.resolve(id === null ? [] : [{ id }]);
      }),
      findUnique: jest.fn(({ where }: { where: { id: number } }) => {
        const row = undone.has(where.id) ? undefined : alerts.find(({ id }) => id === where.id);
        return Promise.resolve(row ? { ...row, createdAt: NOW, space: row.spaceId === null ? null : spaceOf(row.spaceId) } : null);
      }),
    },
  });
  const audit = new AuditService(db.client);
  const events = new EventsService();
  const noticed: (number | null)[] = [];
  events.alerts$.subscribe(({ spaceId }) => noticed.push(spaceId));
  const sent: StoredAlert[] = [];
  const service = new AlertService(db.client, audit, events, { send: (alert: StoredAlert) => void sent.push(alert) } as unknown as AlertWebhook);
  service.onModuleInit();
  for (const name of variables) delete process.env[name];

  const record = (event: AuditEvent, spaceId: number | null = null, actor: typeof ANA | null = ANA): Promise<void> =>
    inSpace(spaceId, async () => void (await db.tenantTransaction((tx) => audit.record(tx, event))), { actor });
  const detach = (event: AuditEvent, { spaceId = null as number | null, ip = '203.0.113.9', copies = [] as number[], actor = null as typeof ANA | null } = {}) =>
    inSpace(spaceId, () => audit.recordDetached(event, () => Promise.resolve(copies)), { ip, actor });
  /** Everything written, and everybody told. */
  const settled = async (): Promise<void> => {
    await audit.onApplicationShutdown();
    for (const wait of LOOKS_MS) await jest.advanceTimersByTimeAsync(wait);
  };
  /** The next transaction does its work, and cannot be committed. */
  const undoNext = (): void => {
    const run = db.tenantTransaction.getMockImplementation()!;
    db.tenantTransaction.mockImplementationOnce(async (work, options) => {
      const before = alerts.length;
      await run(work, options);
      alerts.splice(before);
      throw new Error('transacción vencida');
    });
  };
  /** The failed logins as the API tells the audit of them: the user 5, «beto», is in the spaces 1 and 4, and any other user in none. */
  const logins = new LoginAudit(audit, (userId) => Promise.resolve(userId === 5 ? [1, 4] : []), 20, 'secreto-de-las-pruebas-de-la-api-con-32-caracteres');
  const fail = (username: string, userId: number | null, ip: string): Promise<void> =>
    inSpace(null, () => logins.failed({ username, userId, reason: userId === null ? 'unknown_user' : 'wrong_password', locked: null, blocked: false }), { ip, actor: null });
  return { db, alerts, undone, noticed, sent, record, detach, settled, undoNext, logins, fail };
}

const failed = (username = 'beto', more: Partial<AuditEvent> = {}): AuditEvent =>
  ({ action: 'auth.login_failed', actor: ANONYMOUS_ACTOR, target: { type: 'user', id: 5 }, details: { username, reason: 'wrong_password' }, ...more }) as AuditEvent;
const failedUnknown = (usernameHash: string, usernameLength = 8): AuditEvent => ({
  action: 'auth.login_failed',
  actor: ANONYMOUS_ACTOR,
  details: { usernameHash, usernameLength, reason: 'unknown_user' },
});

describe('AlertService', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('the failed logins', () => {
    it('of one user, from anywhere: one alert for the superadmins and a copy in each space they are in, once in a window', async () => {
      const { alerts, detach, settled, sent, noticed } = setup();

      for (let i = 0; i < 9; i++) await detach(failed(), { ip: `203.0.113.${i}`, copies: [1, 4] });
      await settled();
      expect(alerts).toEqual([]);
      for (let i = 9; i < 25; i++) await detach(failed(), { ip: `203.0.113.${i}`, copies: [1, 4] });
      await settled();

      const details = { failures: 10, minutes: 15, username: 'beto' };
      expect(alerts).toMatchObject([
        { spaceId: null, kind: 'login.user_failures', actorUserId: null, actorUsername: null, details },
        { spaceId: 1, kind: 'login.user_failures', details },
        { spaceId: 4, kind: 'login.user_failures', details },
      ]);
      expect(noticed.sort()).toEqual([1, 4, null]);
      // One call for the three.
      expect(sent).toMatchObject([{ kind: 'login.user_failures', space: null, details }]);
    });

    it('of a name nobody has: told from the others by its hash, which is in no alert, nor is the name', async () => {
      const { alerts, detach, settled } = setup();

      for (let i = 0; i < 12; i++) await detach(failedUnknown('a'.repeat(64)), { ip: `203.0.113.${i}` });
      for (let i = 0; i < 9; i++) await detach(failedUnknown('b'.repeat(64)), { ip: `198.51.100.${i}` });
      await settled();

      expect(alerts.map(({ kind, details }) => ({ kind, details }))).toEqual([{ kind: 'login.user_failures', details: { failures: 10, minutes: 15, usernameLength: 8 } }]);
      expect(JSON.stringify(alerts[0].details)).not.toContain('a'.repeat(64));
    });

    it('from one address, whatever the names: for the superadmins alone', async () => {
      const { alerts, detach, settled } = setup();

      for (let i = 0; i < 12; i++) await detach(failed(`usuario${i}`), { copies: [1] });
      await settled();

      expect(alerts).toMatchObject([{ spaceId: null, kind: 'login.address_failures', details: { failures: 10, minutes: 15, address: '203.0.113.9' } }]);
    });

    it('take the thresholds and the window of the .env', async () => {
      const { alerts, detach, settled } = setup({ ALERT_USER_FAILURES: '3', ALERT_ADDRESS_FAILURES: '50', ALERT_WINDOW_MINUTES: '2' });

      for (let i = 0; i < 2; i++) await detach(failed());
      jest.setSystemTime(NOW.getTime() + 121_000);
      for (let i = 0; i < 2; i++) await detach(failed());
      await settled();
      expect(alerts).toEqual([]);
      await detach(failed());
      await settled();

      expect(alerts).toMatchObject([{ details: { failures: 3, minutes: 2 } }]);
    });

    it('do not count when the password was the right one', async () => {
      const { alerts, detach, settled } = setup();

      for (let i = 0; i < 12; i++) await detach(failed('beto', { details: { username: 'beto', reason: 'no_space' } }));
      await settled();

      expect(alerts).toEqual([]);
    });

    // The audit writes ROWS_PER_MINUTE of them a minute: an attack from many addresses is most of it past those.
    it('count every one, also the ones without a row in the audit', async () => {
      const { db, alerts, fail, settled } = setup();

      // Somebody else uses up the rows of the minute.
      for (let i = 0; i < ROWS_PER_MINUTE; i++) await fail(`usuario${i}`, 100 + i, `198.51.100.${i}`);
      for (let i = 0; i < 9; i++) await fail('beto', 5, `203.0.113.${i}`);
      await settled();
      expect(db.$executeRaw).toHaveBeenCalledTimes(ROWS_PER_MINUTE);
      expect(alerts).toEqual([]);
      await fail('beto', 5, '203.0.113.9');
      await settled();

      const details = { failures: 10, minutes: 15, username: 'beto' };
      expect(alerts).toMatchObject([null, 1, 4].map((spaceId) => ({ spaceId, kind: 'login.user_failures', details })));
    });

    it('of a name nobody has, and of an address, count past the rows of the audit too', async () => {
      const { alerts, fail, settled } = setup();

      for (let i = 0; i < ROWS_PER_MINUTE; i++) await fail(`inventado-${i}`, null, `198.51.100.${i}`);
      for (let i = 0; i < 10; i++) await fail('otro', null, `203.0.113.${i}`);
      for (let i = 0; i < 10; i++) await fail(`uno-mas-${i}`, null, '192.0.2.1');
      await settled();

      expect(alerts).toMatchObject([
        { spaceId: null, kind: 'login.user_failures', details: { failures: 10, usernameLength: 4 } },
        { spaceId: null, kind: 'login.address_failures', details: { failures: 10, address: '192.0.2.1' } },
      ]);
    });

    // Five in a row lock it, here as in the login: with a threshold of five, the lock and the alert come at once.
    it('are also the wrong current passwords of who changes theirs, for their spaces too', async () => {
      const { alerts, logins, settled } = setup({ ALERT_USER_FAILURES: '5' });

      for (let i = 1; i <= 5; i++) {
        await inSpace(null, () => logins.passwordChangeFailed({ id: 5, username: 'beto' }, i === 5 ? 5 : null), { ip: '203.0.113.9', actor: { id: 5, username: 'beto', asSuperadmin: false } });
      }
      await settled();

      const details = { failures: 5, minutes: 15, username: 'beto' };
      expect(alerts).toMatchObject([null, 1, 4].map((spaceId) => ({ spaceId, kind: 'login.user_failures', details })));
    });

    it('that a login an error ended are not failures: nobody knows whether the password was right', async () => {
      const { alerts, logins, settled } = setup({ ALERT_USER_FAILURES: '1', ALERT_ADDRESS_FAILURES: '1' });

      await inSpace(null, () => logins.broken({ username: 'beto', locked: 100, blocked: true }), { ip: '203.0.113.9' });
      await settled();

      expect(alerts).toEqual([]);
    });

    it.each([
      ['with a row in the audit', 0],
      ['without one', ROWS_PER_MINUTE],
    ])('are told by the next one when the alert could not be stored, %s', async (_case, before) => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const { alerts, fail, settled, undoNext, sent } = setup();
      for (let i = 0; i < before; i++) await fail(`usuario${i}`, 100 + i, `198.51.100.${i}`);
      for (let i = 0; i < 9; i++) await fail('beto', 5, `203.0.113.${i}`);
      await settled();

      undoNext();
      await fail('beto', 5, '203.0.113.9');
      await settled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('transacción vencida'));
      // The ones of the spaces are in transactions of their own.
      expect(alerts.map(({ spaceId }) => spaceId)).toEqual([1, 4]);
      expect(sent).toEqual([]);

      await fail('beto', 5, '203.0.113.10');
      await fail('beto', 5, '203.0.113.11');
      await settled();
      expect(alerts).toMatchObject([{ spaceId: 1 }, { spaceId: 4 }, { spaceId: null, details: { failures: 11, username: 'beto' } }]);
      expect(sent).toHaveLength(1);
    });

    describe('of more than a few at once', () => {
      const tenFrom = async (fail: (username: string, userId: number | null, ip: string) => Promise<void>, address: string): Promise<void> => {
        for (let i = 0; i < 10; i++) await fail(`nadie-${address}-${i}`, null, address);
      };

      it('from many addresses: a few alerts of their own, and one more that says how many they are, once in a window', async () => {
        const { alerts, fail, settled, sent } = setup();

        for (let i = 1; i <= OWN_ALERTS + 10; i++) await tenFrom(fail, `203.0.113.${i}`);
        await settled();

        expect(alerts.map(({ kind }) => kind)).toEqual([...Array<string>(OWN_ALERTS).fill('login.address_failures'), 'login.many_failures']);
        expect(alerts.at(-1)).toMatchObject({ spaceId: null, actorUserId: null, details: { of: 'addresses', count: OWN_ALERTS + 1, failures: 10, minutes: 15 } });
        expect(sent).toHaveLength(OWN_ALERTS + 1);

        // Still going on once the window is over: how many there were in it.
        jest.setSystemTime(NOW.getTime() + 14 * 60_000);
        for (let i = 101; i <= 103; i++) await tenFrom(fail, `203.0.113.${i}`);
        jest.setSystemTime(NOW.getTime() + 15 * 60_000);
        for (let i = 104; i <= 104 + OWN_ALERTS; i++) await tenFrom(fail, `203.0.113.${i}`);
        await settled();
        expect(alerts.filter(({ kind }) => kind === 'login.many_failures').map(({ details }) => (details as { count: number }).count)).toEqual([OWN_ALERTS + 1, OWN_ALERTS + 4]);
      });

      it('of made-up names: they take the place of no user who exists', async () => {
        const { alerts, fail, settled } = setup({ ALERT_ADDRESS_FAILURES: '1000' });

        for (let name = 0; name <= OWN_ALERTS; name++) {
          for (let i = 0; i < 10; i++) await fail(`inventado-${name}`, null, `198.51.100.${i}`);
        }
        for (let i = 0; i < 10; i++) await fail('beto', 5, `203.0.113.${i}`);
        await settled();

        expect(alerts[OWN_ALERTS]).toMatchObject({ kind: 'login.many_failures', details: { of: 'unknownUsers', count: OWN_ALERTS + 1 } });
        expect(alerts.slice(OWN_ALERTS + 1)).toMatchObject([null, 1, 4].map((spaceId) => ({ spaceId, details: { username: 'beto' } })));
      });

      it('of many users who exist: the administrators of the spaces of each still have theirs', async () => {
        const { alerts, fail, settled, sent } = setup({ ALERT_ADDRESS_FAILURES: '1000' });

        for (let user = 0; user < OWN_ALERTS; user++) {
          for (let i = 0; i < 10; i++) await fail(`usuario${user}`, 100 + user, `198.51.100.${i}`);
        }
        for (let i = 0; i < 12; i++) await fail('beto', 5, `203.0.113.${i}`);
        await settled();

        const rest = alerts.slice(OWN_ALERTS);
        expect(rest).toMatchObject([
          { spaceId: null, kind: 'login.many_failures', details: { of: 'users', count: OWN_ALERTS + 1 } },
          { spaceId: 1, kind: 'login.user_failures', details: { failures: 10, username: 'beto' } },
          { spaceId: 4, kind: 'login.user_failures', details: { username: 'beto' } },
        ]);
        expect(rest).toHaveLength(3);
        expect(sent.map(({ space }) => space)).toEqual(Array(OWN_ALERTS + 1).fill(null));
      });

      it('are told by the next one of the same address when the alert that counts them was lost', async () => {
        jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        const { alerts, fail, settled, undoNext } = setup();
        for (let i = 1; i <= OWN_ALERTS; i++) await tenFrom(fail, `203.0.113.${i}`);
        for (let i = 0; i < 9; i++) await fail(`otro-${i}`, null, '203.0.113.99');
        await settled();

        undoNext();
        await fail('otro-9', null, '203.0.113.99');
        await settled();
        expect(alerts).toHaveLength(OWN_ALERTS);
        await fail('otro-10', null, '203.0.113.99');
        await settled();

        expect(alerts.at(-1)).toMatchObject({ kind: 'login.many_failures', details: { count: OWN_ALERTS + 1 } });
      });
    });

    it('are one alert in the same stretch of time also after a restart, which forgets the counts', async () => {
      const first = setup();
      for (let i = 0; i < 10; i++) await first.detach(failed(), { ip: `203.0.113.${i}` });
      await first.settled();
      const key = first.alerts[0].dedupeKey;

      const second = setup();
      jest.setSystemTime(NOW);
      for (let i = 0; i < 10; i++) await second.detach(failed(), { ip: `203.0.113.${i}` });
      await second.settled();

      expect(second.alerts[0].dedupeKey).toBe(key);
      expect(key).not.toBeNull();
    });
  });

  it('a superadmin in a space they are not a member of: for its administrators, once in a window for each space', async () => {
    const { alerts, detach, settled, sent, noticed } = setup();
    const enters = (spaceId: number, viaSuperadmin = true) => detach({ action: 'auth.space_entered', details: { viaSuperadmin } }, { spaceId, actor: ANA });

    await enters(3, false);
    await enters(1);
    await enters(1);
    await enters(4);
    await settled();

    expect(alerts).toMatchObject([
      { spaceId: 1, kind: 'space.entered', actorUserId: 2, actorUsername: 'ana', details: {} },
      { spaceId: 4, kind: 'space.entered' },
    ]);
    expect(noticed).toEqual([1, 4]);
    // The console shows these too, and the webhook gets them.
    expect(sent).toMatchObject([{ space: { id: 1 } }, { space: { id: 4 } }]);
  });

  it('who is a superadmin, and the spaces that close: each time, in the transaction of the change', async () => {
    const { db, alerts, record, settled, sent } = setup();

    await record({ action: 'superadmin.granted', target: { type: 'user', id: 5 }, details: { username: 'beto' } });
    await record({ action: 'superadmin.revoked', target: { type: 'user', id: 5 }, details: { username: 'beto' } });
    await record({ action: 'superadmin.granted', target: { type: 'user', id: 5 }, details: { username: 'beto' } });
    await record({ action: 'space.suspended', target: { type: 'space', id: 4 }, details: { slug: 'norte', name: 'Norte' } }, 4);
    await record({ action: 'space.deleted', target: { type: 'space', id: 4 }, details: { slug: 'norte', name: 'Norte', members: 3, cases: 12 } }, 4);

    expect(db.tenantTransaction).toHaveBeenCalledTimes(5);
    const actor = { actorUserId: 2, actorUsername: 'ana' };
    expect(alerts).toMatchObject([
      { spaceId: null, kind: 'superadmin.granted', details: { username: 'beto' }, ...actor },
      { spaceId: null, kind: 'superadmin.revoked', ...actor },
      { spaceId: null, kind: 'superadmin.granted', ...actor },
      { spaceId: null, kind: 'space.suspended', details: { slug: 'norte', name: 'Norte' }, ...actor },
      { spaceId: 4, kind: 'space.suspended', ...actor },
      // Not in the space, which goes.
      { spaceId: null, kind: 'space.deleted', details: { slug: 'norte', name: 'Norte', members: 3, cases: 12 }, ...actor },
    ]);
    await settled();
    expect(sent.map(({ kind }) => kind)).toEqual(['superadmin.granted', 'superadmin.revoked', 'superadmin.granted', 'space.suspended', 'space.deleted']);
  });

  // Everything of a space in one file (docs/multi-tenant.md 10.9): for the superadmins, and for its administrators.
  it('a whole copy of a space that goes out, and not one that comes in', async () => {
    const { alerts, record } = setup();
    const exported = { slug: 'norte', name: 'Norte', encrypted: true, passwords: true, cases: 12, attachments: 3, missingFiles: 0 };

    await record({ action: 'space.exported', target: { type: 'space', id: 4 }, details: exported }, 4);
    await record({ action: 'space.import_started', details: { slug: 'sur', name: 'Sur', source: 'v1', from: null, cases: 9, users: 8 } }, 5);
    await record({ action: 'space.import_failed', details: { slug: 'sur', name: 'Sur', reason: 'cancelled' } }, 5);

    const alert = { kind: 'space.exported', details: { slug: 'norte', name: 'Norte', cases: 12, passwords: true }, actorUserId: 2, actorUsername: 'ana' };
    expect(alerts).toMatchObject([
      { spaceId: null, ...alert },
      { spaceId: 4, ...alert },
    ]);
  });

  it('who the start makes a superadmin, but the one that a new installation, or one just updated from the v1, has to have', async () => {
    const { alerts, record } = setup();
    const start = (username: string, how: 'created' | 'marked' | 'restored', more: { inUse?: true } = {}) =>
      record({ action: 'seed.superadmin_restored', actor: SYSTEM_ACTOR, details: { username, how, ...more } }, null, null);

    for (const how of ['created', 'marked'] as const) await start('admin', how);
    expect(alerts).toEqual([]);
    await start('cerrada', 'restored');
    for (const how of ['created', 'marked', 'restored'] as const) await start(how, how, { inUse: true });

    const bySystem = { spaceId: null, kind: 'superadmin.granted', actorUserId: null, actorUsername: 'system' };
    expect(alerts).toMatchObject(['cerrada', 'created', 'marked', 'restored'].map((username) => ({ ...bySystem, details: { username } })));
  });

  it('nothing else is an alert', async () => {
    const { alerts, record, settled, noticed } = setup();

    await record({ action: 'ticket.deleted', details: { code: 'SOP-00007' } }, 1);
    await record({ action: 'auth.password_changed' });
    await record({ action: 'space.created', details: { slug: 'sur', name: 'Sur' } }, 4);
    await settled();

    expect(alerts).toEqual([]);
    expect(noticed).toEqual([]);
  });

  it('tells nobody of one whose transaction was undone', async () => {
    const { undone, record, settled, sent, noticed } = setup();

    undone.add(1);
    await record({ action: 'superadmin.granted', details: { username: 'beto' } });
    await settled();

    expect(sent).toEqual([]);
    expect(noticed).toEqual([]);
  });

  it('waits for a transaction that takes a while to end', async () => {
    const { undone, record, settled, sent } = setup();

    undone.add(1);
    await record({ action: 'superadmin.granted', details: { username: 'beto' } });
    await jest.advanceTimersByTimeAsync(LOOKS_MS[0] + LOOKS_MS[1]);
    undone.clear();
    await settled();

    expect(sent).toHaveLength(1);
  });

  it('says in the log that it could not tell of one, and the change goes on', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { db, record, settled, alerts } = setup();
    db.alert.findUnique.mockRejectedValue(new Error('la base de datos no responde'));

    await record({ action: 'superadmin.granted', details: { username: 'beto' } });
    await settled();

    expect(alerts).toHaveLength(1);
    expect(error).toHaveBeenCalledWith('No se pudo avisar de la alerta 1, que sí quedó guardada.', expect.any(String));
  });
});
