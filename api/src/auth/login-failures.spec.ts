import { FAILURE_WINDOW_MS, LOCK_MS, LoginFailures, MAX_FAILURES, MAX_FAILURES_EVERYWHERE, MAX_KNOWN_ADDRESSES, MAX_TRACKED } from './login-failures';

describe('LoginFailures', () => {
  const T0 = 1_000_000;
  /** The address everything comes from, where a test does not say another. */
  const IP = '10.0.0.1';

  /** The `i`-th of many addresses. */
  const address = (i: number): string => `10.1.${i >> 8}.${i & 255}`;

  /** `times` failed logins of `username` at `now`. */
  const failTimes = (failures: LoginFailures, username: string, times: number, now = T0, address = IP): void => {
    for (let i = 0; i < times; i++) failures.fail(username, address, now);
  };

  describe('lock', () => {
    it('locks a username at the fifth failure in a row, not before', () => {
      const failures = new LoginFailures();

      failTimes(failures, 'ana', MAX_FAILURES - 1);
      expect(failures.isLocked('ana', IP, T0)).toBe(false);

      failures.fail('ana', IP, T0);
      expect(MAX_FAILURES).toBe(5);
      expect(failures.isLocked('ana', IP, T0)).toBe(true);
      // Only that username.
      expect(failures.isLocked('luis', IP, T0)).toBe(false);
    });

    // For the audit: `auth.username_locked`, once per lock.
    it('says how many failures locked it at the one that locks it, and at no other', () => {
      const failures = new LoginFailures();
      const answers = (now: number) => Array.from({ length: MAX_FAILURES + 2 }, () => failures.fail('ana', IP, now).locked);

      expect(answers(T0)).toEqual([null, null, null, null, MAX_FAILURES, null, null]);
      expect(answers(T0 + LOCK_MS)).toEqual([null, null, null, null, MAX_FAILURES, null, null]);
    });

    it('keeps the lock for a minute, and then counts five failures again', () => {
      const failures = new LoginFailures();
      failTimes(failures, 'ana', MAX_FAILURES);

      expect(LOCK_MS).toBe(60_000);
      expect(failures.isLocked('ana', IP, T0 + LOCK_MS - 1)).toBe(true);
      expect(failures.isLocked('ana', IP, T0 + LOCK_MS)).toBe(false);

      const after = T0 + LOCK_MS;
      failTimes(failures, 'ana', MAX_FAILURES - 1, after);
      expect(failures.isLocked('ana', IP, after)).toBe(false);
      failures.fail('ana', IP, after);
      expect(failures.isLocked('ana', IP, after)).toBe(true);
    });

    it('starts the count again after a successful login', () => {
      const failures = new LoginFailures();
      failTimes(failures, 'ana', MAX_FAILURES - 1);

      failures.fail('ana', IP, T0).takeBack();
      expect(failures.isLocked('ana', IP, T0)).toBe(false);
      failTimes(failures, 'ana', MAX_FAILURES - 1);

      expect(failures.isLocked('ana', IP, T0)).toBe(false);
      expect(failures.size).toBe(1);
    });

    it('forgets failures older than the window', () => {
      const failures = new LoginFailures();
      failTimes(failures, 'ana', MAX_FAILURES - 1);

      failures.fail('ana', IP, T0 + FAILURE_WINDOW_MS);
      expect(failures.isLocked('ana', IP, T0 + FAILURE_WINDOW_MS)).toBe(false);

      // That one counts from there.
      failTimes(failures, 'ana', MAX_FAILURES - 2, T0 + FAILURE_WINDOW_MS + 1);
      expect(failures.isLocked('ana', IP, T0 + FAILURE_WINDOW_MS + 1)).toBe(false);
      failures.fail('ana', IP, T0 + FAILURE_WINDOW_MS + 1);
      expect(failures.isLocked('ana', IP, T0 + FAILURE_WINDOW_MS + 1)).toBe(true);
    });

    // Two attempts that both passed the check before the lock, the second failing after it.
    it('leaves a lock as it is when a failure arrives during it', () => {
      const failures = new LoginFailures();
      failTimes(failures, 'ana', MAX_FAILURES);

      failures.fail('ana', IP, T0 + 1000);

      expect(failures.isLocked('ana', IP, T0 + 1000)).toBe(true);
      expect(failures.isLocked('ana', IP, T0 + LOCK_MS - 1)).toBe(true);
      expect(failures.isLocked('ana', IP, T0 + LOCK_MS)).toBe(false);
    });
  });

  // docs/multi-tenant.md 10.4: failing on purpose with the name of somebody else locked them out, the only
  // superadmin of an installation too, for as long as whoever did it wanted.
  describe('who comes from another address', () => {
    const OTHER = '10.0.0.9';

    it('is not locked by the failures of somebody else, nor are those forgotten when they log in', () => {
      const failures = new LoginFailures();
      failTimes(failures, 'ana', MAX_FAILURES);
      expect(failures.isLocked('ana', OTHER, T0)).toBe(false);
      expect(failures.lockedFor('ana', IP, T0)).toBe(LOCK_MS);

      failures.fail('ana', OTHER, T0).takeBack();

      expect(failures.isLocked('ana', IP, T0)).toBe(true);
      failTimes(failures, 'ana', MAX_FAILURES - 1, T0, OTHER);
      expect(failures.isLocked('ana', OTHER, T0)).toBe(false);
    });

    it('is locked too once the failures from every address are many, for a minute', () => {
      const failures = new LoginFailures();
      for (let i = 0; i < MAX_FAILURES_EVERYWHERE - 1; i++) expect(failures.fail('ana', address(i), T0).locked).toBeNull();
      expect(failures.isLocked('ana', OTHER, T0)).toBe(false);

      expect(MAX_FAILURES_EVERYWHERE).toBe(100);
      expect(failures.fail('ana', address(999), T0).locked).toBe(MAX_FAILURES_EVERYWHERE);

      expect(failures.lockedFor('ana', OTHER, T0)).toBe(LOCK_MS);
      expect(failures.isLocked('luis', OTHER, T0)).toBe(false);
      expect(failures.isLocked('ana', OTHER, T0 + LOCK_MS)).toBe(false);
    });

    it('is let in when the right password was the one that reached that number, and the rest still count', () => {
      const failures = new LoginFailures();
      for (let i = 0; i < MAX_FAILURES_EVERYWHERE - 1; i++) failures.fail('ana', address(i), T0);

      const right = failures.fail('ana', OTHER, T0);
      expect(right.locked).toBe(MAX_FAILURES_EVERYWHERE);
      right.takeBack();

      expect(failures.isLocked('ana', OTHER, T0)).toBe(false);
      expect(failures.fail('ana', address(999), T0).locked).toBe(MAX_FAILURES_EVERYWHERE);
    });

    // The lock of one address lasts a minute, over and over: what it can fail in the window has to stay under the other count.
    it('is never locked by one address alone, however long it goes on', () => {
      const failures = new LoginFailures();
      for (let now = T0; now < T0 + 4 * FAILURE_WINDOW_MS; now += 1000) {
        if (!failures.isLocked('ana', IP, now)) failures.fail('ana', IP, now);
        expect(failures.isLocked('ana', OTHER, now)).toBe(false);
      }
    });

    it('counts the failures of fifteen minutes from the first one, however many come after', () => {
      const failures = new LoginFailures();
      for (let i = 0; i < MAX_FAILURES_EVERYWHERE - 1; i++) failures.fail('ana', address(i), T0 + i);

      expect(failures.fail('ana', address(999), T0 + FAILURE_WINDOW_MS).locked).toBeNull();
      expect(failures.isLocked('ana', OTHER, T0 + FAILURE_WINDOW_MS)).toBe(false);
    });
  });

  // One machine has hundreds of addresses over IPv6: failing from each of them, it kept the only superadmin
  // out from everywhere, for as long as it went on.
  describe('where the username has logged in from', () => {
    const OFFICE = '192.0.2.200';
    /** Enough failures, each from an address of its own, to lock the username everywhere. */
    const lockEverywhere = (failures: LoginFailures, username: string, now = T0): void => {
      for (let i = 0; i < MAX_FAILURES_EVERYWHERE; i++) failures.fail(username, `2001:db8:77:${i.toString(16)}::`, now);
    };
    const logIn = (failures: LoginFailures, username: string, address: string): void => failures.fail(username, address, T0).takeBack();

    it('is not locked by the failures of other addresses, however long they go on', () => {
      const failures = new LoginFailures();
      logIn(failures, 'ana', OFFICE);

      for (let now = T0; now < T0 + 3 * LOCK_MS; now += LOCK_MS) {
        lockEverywhere(failures, 'ana', now);
        expect(failures.lockedFor('ana', OFFICE, now)).toBe(0);
        expect(failures.lockedFor('ana', IP, now)).toBe(LOCK_MS);
      }
    });

    it('is locked by its own failures as anywhere else, also while the others lock the rest', () => {
      const failures = new LoginFailures();
      logIn(failures, 'ana', OFFICE);
      lockEverywhere(failures, 'ana');

      failTimes(failures, 'ana', MAX_FAILURES - 1, T0, OFFICE);
      expect(failures.isLocked('ana', OFFICE, T0)).toBe(false);
      expect(failures.fail('ana', OFFICE, T0).locked).toBe(MAX_FAILURES);
      expect(failures.lockedFor('ana', OFFICE, T0)).toBe(LOCK_MS);
    });

    it('is of that username alone', () => {
      const failures = new LoginFailures();
      logIn(failures, 'luis', OFFICE);
      lockEverywhere(failures, 'ana');

      expect(failures.isLocked('ana', OFFICE, T0)).toBe(true);
    });

    it('are the last addresses of each one, and nobody makes room in the ones of somebody else', () => {
      const failures = new LoginFailures();
      logIn(failures, 'ana', OFFICE);
      for (let i = 0; i < MAX_KNOWN_ADDRESSES * 2; i++) logIn(failures, 'luis', address(i));
      for (let i = 1; i < MAX_KNOWN_ADDRESSES; i++) logIn(failures, 'ana', address(i));
      // Again from the first one: the oldest is address(1) now.
      logIn(failures, 'ana', OFFICE);
      logIn(failures, 'ana', address(0));
      lockEverywhere(failures, 'ana');

      const open = [OFFICE, ...Array.from({ length: MAX_KNOWN_ADDRESSES }, (_, i) => address(i))].filter((ip) => !failures.isLocked('ana', ip, T0));
      expect(open).toHaveLength(MAX_KNOWN_ADDRESSES);
      expect(open).toContain(OFFICE);
      expect(open).not.toContain(address(1));
    });

    it('are of the usernames that logged in last, as many as the counts hold', () => {
      const failures = new LoginFailures(2);
      for (const username of ['ana', 'luis', 'ana', 'eva']) logIn(failures, username, OFFICE);

      lockEverywhere(failures, 'ana');
      expect(failures.isLocked('ana', OFFICE, T0)).toBe(false);
      lockEverywhere(failures, 'luis');
      expect(failures.isLocked('luis', OFFICE, T0)).toBe(true);
    });
  });

  describe('when the map is full', () => {
    it('drops the expired entries first, even when they are not the oldest', () => {
      const failures = new LoginFailures(3);
      failTimes(failures, 'a', MAX_FAILURES - 1, T0);
      failTimes(failures, 'b', MAX_FAILURES - 1, T0);
      failTimes(failures, 'was-locked', MAX_FAILURES, T0 + 1);
      const later = T0 + 1 + LOCK_MS;

      failures.fail('c', IP, later);

      expect(failures.size).toBe(3);
      // The lock that is over made the room: a and b, older, keep their four failures.
      failures.fail('a', IP, later);
      failures.fail('b', IP, later);
      expect(failures.isLocked('a', IP, later)).toBe(true);
      expect(failures.isLocked('b', IP, later)).toBe(true);
    });

    it('then drops the ones that are not locked, the one that failed longest ago first', () => {
      const failures = new LoginFailures(3);
      failTimes(failures, 'a', 3, T0);
      failTimes(failures, 'b', 3, T0 + 1);
      failTimes(failures, 'c', 3, T0 + 2);
      // a fails again: b is the one whose last failure is the oldest now.
      failures.fail('a', IP, T0 + 3);

      failures.fail('new', IP, T0 + 4);

      expect(failures.size).toBe(3);
      // a and c kept their failures: they lock at the fifth.
      failures.fail('a', IP, T0 + 5);
      failTimes(failures, 'c', 2, T0 + 5);
      expect(failures.isLocked('a', IP, T0 + 5)).toBe(true);
      expect(failures.isLocked('c', IP, T0 + 5)).toBe(true);
      // b lost its three: two more do not lock it.
      failTimes(failures, 'b', 2, T0 + 6);
      expect(failures.isLocked('b', IP, T0 + 6)).toBe(false);
    });

    it('never drops a locked username, even the oldest', () => {
      const failures = new LoginFailures(3);
      failTimes(failures, 'ana', MAX_FAILURES, T0);
      failures.fail('x1', IP, T0 + 1);
      failures.fail('x2', IP, T0 + 2);

      for (let i = 0; i < 50; i++) failures.fail(`made-up-${i}`, IP, T0 + 10 + i);

      expect(failures.isLocked('ana', IP, T0 + 100)).toBe(true);
      expect(failures.size).toBe(3);
    });

    // Every entry locked: the map grows past its size instead of unlocking one. Each lock costs
    // five attempts and is over in a minute, so it cannot grow far.
    it('goes past its size rather than drop a lock', () => {
      const failures = new LoginFailures(2);
      failTimes(failures, 'ana', MAX_FAILURES);
      failTimes(failures, 'luis', MAX_FAILURES);

      failures.fail('third', IP, T0);

      expect(failures.size).toBe(3);
      expect(failures.isLocked('ana', IP, T0)).toBe(true);
      expect(failures.isLocked('luis', IP, T0)).toBe(true);

      // Once those locks are over, they are the first to go.
      failures.fail('fourth', IP, T0 + LOCK_MS);
      expect(failures.size).toBe(2);
    });

    // What happened before: past 5000 usernames the whole map was emptied, the locks with it.
    it('keeps a locked real username through a flood of made-up ones', () => {
      const failures = new LoginFailures();
      failTimes(failures, 'admin', MAX_FAILURES);

      for (let i = 0; i < MAX_TRACKED * 2; i++) failures.fail(`made-up-${i}`, IP, T0 + 1);

      expect(failures.isLocked('admin', IP, T0 + 1)).toBe(true);
      expect(failures.size).toBe(MAX_TRACKED);
    });
  });
});
