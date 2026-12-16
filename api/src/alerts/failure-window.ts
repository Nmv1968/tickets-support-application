/** Subjects each window follows at most: past it, the one that has gone longest without anything is forgotten. */
export const MAX_SUBJECTS = 5000;

interface Entry {
  /** When each one happened, those of the window, the oldest first. */
  times: number[];
  /** When the last alert of the subject was due. */
  alertedAt: number;
  /** When one that was not written in the end was first due. */
  lostSince: number;
}

/** It is time for an alert of the subject, and no other of it is due until a window from now. */
export interface Due {
  /** How many there are in the window. */
  count: number;
  /** When it was first due: before now when the one of then was lost. */
  since: number;
  /** The alert was not written: the next one that happens to the subject is due again. */
  lost: () => void;
}

/**
 * What happens again and again to a subject (a user, an address), in memory: enough for one API instance.
 * Once there are `limit` in a window of time, it is time for an alert, and only for one in that time,
 * however many more there are. A restart of the API forgets it all, and the `dedupeKey` of the alerts
 * still keeps most of the second ones out.
 */
export class FailureWindow {
  /** In the order of the last thing that happened to each, the oldest first. */
  private readonly subjects = new Map<string, Entry>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly capacity = MAX_SUBJECTS,
  ) {}

  get size(): number {
    return this.subjects.size;
  }

  /** Counts one more for `subject`. */
  add(subject: string, now = Date.now()): Due | null {
    const entry = this.entry(subject, now);
    entry.times.push(now);
    if (entry.times.length < this.limit || now - entry.alertedAt < this.windowMs) return null;
    const since = now - entry.lostSince < this.windowMs ? entry.lostSince : now;
    Object.assign(entry, { alertedAt: now, lostSince: -Infinity });
    return { count: entry.times.length, since, lost: () => Object.assign(entry, { alertedAt: -Infinity, lostSince: since }) };
  }

  private entry(subject: string, now: number): Entry {
    const entry = this.subjects.get(subject) ?? { times: [], alertedAt: -Infinity, lostSince: -Infinity };
    entry.times = entry.times.filter((time) => time > now - this.windowMs);
    this.subjects.delete(subject);
    this.subjects.set(subject, entry);
    if (this.subjects.size > this.capacity) {
      const [oldest] = this.subjects.keys();
      this.subjects.delete(oldest);
    }
    return entry;
  }
}

/**
 * Which subjects get an alert of their own: the first `most` of a window of time. An attack from hundreds of
 * addresses would fill the lists with alerts that say the same, and leave out of them the ones of something else.
 */
export class FirstSubjects {
  /** The subjects of the window, the oldest first: when each came, and whether it was of the first. */
  private readonly subjects = new Map<string, { at: number; first: boolean }>();

  constructor(
    private readonly most: number,
    private readonly windowMs: number,
  ) {}

  /** How many there are in the window, of the first or not. */
  get size(): number {
    return this.subjects.size;
  }

  /** Whether `subject` is one of them. The same answer for as long as it is in the window. */
  has(subject: string, now = Date.now()): boolean {
    let first = 0;
    for (const [key, known] of this.subjects) {
      if (known.at <= now - this.windowMs) this.subjects.delete(key);
      else if (known.first) first++;
    }
    const known = this.subjects.get(subject) ?? { at: now, first: first < this.most };
    this.subjects.set(subject, known);
    if (this.subjects.size > MAX_SUBJECTS) {
      const [oldest] = this.subjects.keys();
      this.subjects.delete(oldest);
    }
    return known.first;
  }
}
