/** Failed logins in a row from one address that lock a username for that address. */
export const MAX_FAILURES = 5;
/**
 * Failed logins of a username in `FAILURE_WINDOW_MS`, from wherever they come, that lock it for everybody
 * but who comes from an address it has logged in from (`KnownAddresses`). More than one address can make in
 * that time (`MAX_FAILURES` and then a minute locked, over and over): only somebody guessing from several
 * at once gets there. Over IPv6 that can be a single machine: an address is a /64 network here
 * (`clientAddress`), and a line or a server often has hundreds of them.
 */
export const MAX_FAILURES_EVERYWHERE = 100;
/** Addresses remembered of each username at most (`KnownAddresses`): an office, a home and some mobile networks. */
export const MAX_KNOWN_ADDRESSES = 20;
/** How long a locked username stays locked. */
export const LOCK_MS = 60_000;
/** A failure older than this no longer counts towards a lock. */
export const FAILURE_WINDOW_MS = 15 * 60_000;
/** Entries each count tracks at most, before the old ones make room for new ones. */
export const MAX_TRACKED = 5000;

interface Entry {
  /** Failures since the last lock. */
  count: number;
  /** Until when it is locked; 0 when it is not. */
  lockedUntil: number;
  /** From when the window counts: the last failure, or the first one (`FailureCount.window`). */
  since: number;
}

/** What one more failure did. */
interface Counted {
  /** It is the one that locks: once per lock. */
  locks: boolean;
  /** It was not a failure: it is as if it had never been counted, and the lock that it closed opens. */
  undo(): void;
}

/**
 * Failures per key, in memory: enough for one API instance. The `limit`-th locks the key for `LOCK_MS`.
 *
 * The map is bounded: when it is full, the expired entries go first, then the oldest ones that are not
 * locked. A locked one is never dropped, or failures with made-up usernames would unlock a real one.
 * Each lock takes several attempts, which the limit of failed logins per address keeps slow, and lasts
 * a minute: the map only goes past its size while that many are locked at once.
 */
class FailureCount {
  /** In the order of the last failure, the oldest first: each failure moves its entry to the end. */
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly limit: number,
    private readonly capacity: number,
    /** `last`: failures in a row, forgotten once none comes for `FAILURE_WINDOW_MS`. `first`: the ones of `FAILURE_WINDOW_MS` from the first, whatever comes after. */
    private readonly window: 'first' | 'last',
  ) {}

  get size(): number {
    return this.entries.size;
  }

  lockedFor(key: string, now: number): number {
    return Math.max(0, (this.entries.get(key)?.lockedUntil ?? 0) - now);
  }

  fail(key: string, now: number): Counted {
    const known = this.entries.get(key);
    // A request that started before the lock and failed after it leaves the lock as it is.
    if (known && known.lockedUntil > now) return { locks: false, undo: () => undefined };

    this.entries.delete(key);
    this.makeRoom(now);
    const entry = known && !this.expired(known, now) ? known : { count: 0, lockedUntil: 0, since: now };
    this.entries.set(key, entry);
    entry.count++;
    if (this.window === 'last') entry.since = now;
    const locks = entry.count >= this.limit;
    if (locks) Object.assign(entry, { count: 0, lockedUntil: now + LOCK_MS });
    return { locks, undo: () => this.takeBack(key, entry, locks) };
  }

  clear(key: string): void {
    this.entries.delete(key);
  }

  private takeBack(key: string, entry: Entry, locked: boolean): void {
    // Another one took its place since: the failure went with it.
    if (this.entries.get(key) !== entry) return;
    if (locked) Object.assign(entry, { count: this.limit - 1, lockedUntil: 0 });
    else if (entry.count > 0) entry.count--;
  }

  /** Neither locked nor holding a failure that still counts: the same as not being here. */
  private expired(entry: Entry, now: number): boolean {
    return entry.lockedUntil <= now && (entry.count === 0 || now - entry.since >= FAILURE_WINDOW_MS);
  }

  /** Leaves space for one more entry, if it can without dropping a locked one. */
  private makeRoom(now: number): void {
    if (this.entries.size < this.capacity) return;
    for (const [key, entry] of this.entries) {
      if (this.expired(entry, now)) this.entries.delete(key);
    }
    for (const [key, entry] of this.entries) {
      if (this.entries.size < this.capacity) return;
      if (entry.lockedUntil <= now) this.entries.delete(key);
    }
  }
}

/**
 * The last addresses each username logged in from, in memory: a restart of the API forgets them. Bounded
 * as the counts are, but only the right password writes here: nobody pushes out the addresses of somebody
 * else, nor fills it with made-up usernames.
 */
class KnownAddresses {
  /** The usernames, and the addresses of each one, in the order of their last login, the oldest first. */
  private readonly byUsername = new Map<string, Set<string>>();

  constructor(private readonly capacity: number) {}

  has(username: string, address: string): boolean {
    return this.byUsername.get(username)?.has(address) ?? false;
  }

  add(username: string, address: string): void {
    const addresses = this.byUsername.get(username) ?? new Set<string>();
    addresses.delete(address);
    addresses.add(address);
    dropFirst(addresses, MAX_KNOWN_ADDRESSES);
    this.byUsername.delete(username);
    this.byUsername.set(username, addresses);
    dropFirst(this.byUsername, this.capacity);
  }
}

/** Drops the first key of `keys` when it holds more than `most`. */
function dropFirst(keys: Set<string> | Map<string, unknown>, most: number): void {
  if (keys.size <= most) return;
  const [first] = keys.keys();
  keys.delete(first);
}

/** A login counted as failed before its password is compared (`LoginFailures.fail`). */
export interface CountedFailure {
  /** How many failures locked the username, when this is the one that did: once per lock. Null when it locks nothing. */
  readonly locked: number | null;
  /**
   * The password was right: the failures from its address start again from none, this one is not of anybody,
   * and the address is from now on one the username logs in from (`KnownAddresses`).
   */
  takeBack(): void;
  /** No password was compared after all: this one does not count, and tells nothing of its address. */
  undo(): void;
}

/**
 * Failed logins per username. A wrong current password in a change of the own password counts the same,
 * for the username of the session: one count and one lock for both routes. Usernames that do not exist
 * are counted too: counting only real ones would tell which exist.
 *
 * Two counts. The one of a username from one address locks it there, at the fifth in a row: whoever
 * fails with the name of another person on purpose stops only themselves, and not that person, a
 * superadmin least of all. The one of a username from every address locks it everywhere, at many more
 * (`MAX_FAILURES_EVERYWHERE`), for who guesses from a lot of addresses at once. Everywhere but where its
 * owner logs in from (`KnownAddresses`): there only the first count holds, or whoever has that many
 * addresses could keep them out for as long as they wanted. Nobody guesses any faster for it: from there
 * it is five a minute, as from anywhere.
 */
export class LoginFailures {
  private readonly byAddress: FailureCount;
  private readonly everywhere: FailureCount;
  private readonly known: KnownAddresses;

  constructor(capacity = MAX_TRACKED) {
    this.byAddress = new FailureCount(MAX_FAILURES, capacity, 'last');
    this.everywhere = new FailureCount(MAX_FAILURES_EVERYWHERE, capacity, 'first');
    this.known = new KnownAddresses(capacity);
  }

  /** Entries held by the larger of the two counts. */
  get size(): number {
    return Math.max(this.byAddress.size, this.everywhere.size);
  }

  /** Milliseconds left of the lock of the username for who comes from `address` (`clientAddress`); 0 when it is not locked for them. */
  lockedFor(username: string, address: string, now = Date.now()): number {
    const here = this.byAddress.lockedFor(pairKey(username, address), now);
    return this.known.has(username, address) ? here : Math.max(here, this.everywhere.lockedFor(username, now));
  }

  /** Counts a failed login of the username from `address`, in both counts. Called before the password is compared. */
  fail(username: string, address: string, now = Date.now()): CountedFailure {
    const pair = pairKey(username, address);
    const here = this.byAddress.fail(pair, now);
    const anywhere = this.everywhere.fail(username, now);
    return {
      locked: anywhere.locks ? MAX_FAILURES_EVERYWHERE : here.locks ? MAX_FAILURES : null,
      takeBack: () => {
        this.byAddress.clear(pair);
        anywhere.undo();
        this.known.add(username, address);
      },
      undo: () => {
        here.undo();
        anywhere.undo();
      },
    };
  }
}

/** A username at an address. An address has no spaces, so no two of them give the same key. */
const pairKey = (username: string, address: string): string => `${address} ${username}`;
