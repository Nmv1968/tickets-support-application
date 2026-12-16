import { fakeAudit, inRequest } from '../common/testing';
import { spaceContext } from '../spaces/space-context';
import { LoginAudit, ROWS_PER_MINUTE } from './login-audit';
import type { FailedLogin } from './login-audit';

describe('LoginAudit', () => {
  const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);
  const SECRET = 'secreto-de-las-pruebas-de-la-api-con-32-caracteres';

  beforeEach(() => {
    jest.useFakeTimers({ now: T0 });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const setup = (secret = SECRET) => {
    const audit = fakeAudit();
    const logins = new LoginAudit(audit.service, (userId) => Promise.resolve([userId * 10]), 20, secret);
    /** A failed login, in a request of its own. */
    const fail = (login: Partial<FailedLogin>) =>
      inRequest(() => logins.failed({ username: 'ana', userId: 2, reason: 'wrong_password', locked: null, blocked: false, ...login }), '10.0.0.7');
    const failTimes = async (times: number, login: Partial<FailedLogin>) => {
      for (let i = 0; i < times; i++) await fail(login);
    };
    const count = (action: string) => audit.events.filter((event) => event.action === action).length;
    return { audit, logins, fail, failTimes, count };
  };

  describe('a name nobody has', () => {
    const hashOf = async (username: string, secret?: string): Promise<unknown> => {
      const { audit, fail } = setup(secret);
      await fail({ username, userId: null, reason: 'unknown_user' });
      return audit.events[0].details;
    };

    it('is the same hash for the same name, and another one for another, so that an insistence shows', async () => {
      expect(await hashOf('pepe')).toEqual(await hashOf('pepe'));
      expect(await hashOf('pepe')).not.toEqual(await hashOf('pepa'));
    });

    // Somebody with a copy of the database would try every name of a list, if the hash were a plain one.
    it('cannot be looked for without the secret of the installation', async () => {
      expect(await hashOf('pepe', 'otro-secreto-de-otra-instalacion-de-32-caracteres')).not.toEqual(await hashOf('pepe'));
      // Nor is there one to look for when the installation has none.
      expect(await hashOf('pepe', '')).not.toEqual(await hashOf('pepe', ''));
    });
  });

  // The alerts count them (alerts/alert.service.spec.ts).
  describe('what gets no row', () => {
    it('is every failure past the ones of a minute, still with the spaces of its user', async () => {
      const { audit, fail, failTimes } = setup();
      await failTimes(ROWS_PER_MINUTE, {});
      expect(audit.withoutRow).not.toHaveBeenCalled();

      await fail({ username: 'beto', userId: 5 });
      await failTimes(ROWS_PER_MINUTE + 1, { username: 'inventado', userId: null, reason: 'unknown_user' });

      expect(audit.withoutRow).toHaveBeenCalledTimes(2);
      const [[known, copies], [unknown, none]] = audit.withoutRow.mock.calls;
      expect(known).toMatchObject({ action: 'auth.login_failed', target: { type: 'user', id: 5 }, details: { username: 'beto', reason: 'wrong_password' } });
      expect(await copies!()).toEqual([50]);
      expect(unknown.details).toMatchObject({ usernameLength: 9, reason: 'unknown_user' });
      expect(none).toBeUndefined();
    });

    it('is the failed login that a wrong current password is for the alerts, whose own row says another thing', async () => {
      const { audit, logins } = setup();

      await inRequest(() => logins.passwordChangeFailed({ id: 5, username: 'beto' }, null), '10.0.0.7');

      expect(audit.events.map(({ action }) => action)).toEqual(['auth.password_change_failed']);
      const [[event, copies]] = audit.withoutRow.mock.calls;
      expect(event).toEqual({ action: 'auth.login_failed', target: { type: 'user', id: 5 }, details: { username: 'beto', reason: 'wrong_password' } });
      expect(await copies!()).toEqual([50]);
    });
  });

  describe('past the rows of a minute', () => {
    const summary = (audit: ReturnType<typeof fakeAudit>) => audit.events.filter(({ action }) => action === 'auth.login_failed_summary');

    it('only counts the rest, in one row at the end of the minute', async () => {
      const { audit, fail, failTimes, count } = setup();
      await failTimes(ROWS_PER_MINUTE + 12, {});
      jest.setSystemTime(T0 + 30_000);
      await fail({ locked: 5, blocked: true });

      expect(count('auth.login_failed')).toBe(ROWS_PER_MINUTE);
      // Each kind has its own limit.
      expect(count('auth.username_locked')).toBe(1);
      expect(count('auth.address_blocked')).toBe(1);
      expect(summary(audit)).toEqual([]);

      jest.advanceTimersByTime(60_000);
      expect(summary(audit)).toEqual([
        {
          action: 'auth.login_failed_summary',
          actor: { id: null, username: 'system' },
          details: {
            from: '2026-12-15T10:00:00.000Z',
            to: '2026-12-15T10:01:00.000Z',
            knownUsers: 13,
            unknownUsers: 0,
            usernamesLocked: 0,
            addressesBlocked: 0,
          },
          spaceId: null,
          detached: true,
        },
      ]);
      // And the next minute starts from none.
      await fail({});
      expect(count('auth.login_failed')).toBe(ROWS_PER_MINUTE + 1);
      jest.advanceTimersByTime(120_000);
      expect(summary(audit)).toHaveLength(1);
    });

    it('keeps writing the failures of the users who exist through a flood of made-up names', async () => {
      const { audit, fail, failTimes } = setup();
      await failTimes(ROWS_PER_MINUTE * 5, { username: 'inventado', userId: null, reason: 'unknown_user' });
      await fail({});

      expect(audit.events.at(-1)).toMatchObject({ action: 'auth.login_failed', target: { type: 'user', id: 2 } });
    });

    it('writes no summary for a minute that left nothing out', async () => {
      const { audit, failTimes } = setup();
      await failTimes(ROWS_PER_MINUTE, {});

      jest.advanceTimersByTime(120_000);

      expect(summary(audit)).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('writes it as the API stops, with the part of the minute it has', async () => {
      const { audit, logins, failTimes } = setup();
      await failTimes(ROWS_PER_MINUTE + 1, {});
      jest.setSystemTime(T0 + 10_000);

      logins.flush();
      logins.flush();

      expect(summary(audit)).toMatchObject([{ details: { to: '2026-12-15T10:00:10.000Z', knownUsers: 1 } }]);
      expect(jest.getTimerCount()).toBe(0);
    });

    // The process was busy, and the first login after the minute came before the timer.
    it('writes it before the rows of the next minute when the timer is late, and not as one of that login', async () => {
      const { audit, fail, failTimes } = setup();
      await failTimes(ROWS_PER_MINUTE + 1, {});
      const stores: unknown[] = [];
      audit.recordDetached.mockImplementation(() => void stores.push(spaceContext.getStore()?.ip));
      jest.setSystemTime(T0 + 61_000);

      await fail({});

      expect(stores).toEqual([null, '10.0.0.7']);
      expect(audit.recordDetached.mock.calls.slice(-2).map(([event]) => event.action)).toEqual(['auth.login_failed_summary', 'auth.login_failed']);
    });
  });
});
