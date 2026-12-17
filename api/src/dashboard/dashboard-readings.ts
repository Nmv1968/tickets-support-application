import { Turns } from '../common/turns';
import { connectionLimit } from '../prisma.service';

/** Readings a space may have under way at once. */
export const SPACE_READINGS = 2;

const BUSY_MESSAGE = 'Hay demasiadas consultas del dashboard en curso. Espera unos segundos e intenta de nuevo.';

/** A reading whose turn has not come, and everyone who waits for it: whether each of them has left. */
interface Next<T> {
  answer: Promise<T>;
  left: (() => boolean)[];
}

/**
 * The readings of the cases for the numbers of the screen. Each one holds a connection to the database until it
 * ends, 3 s with 100,000 cases, and the dashboard of everybody who has it open asks again after each change of a
 * case: twelve at once took the ten connections of the API, and the other spaces got a 503. So a space has two
 * under way, and all of them together half of the connections. The others wait for their turn (`Turns`).
 *
 * Who asks for what another one already waits for gets the same answer: the ones of a space whose people have
 * the dashboard open are one reading, however many they are. Never one that began before they asked, which may
 * not have the change they ask for.
 */
export class DashboardReadings<T> {
  private readonly turns: Turns;
  private readonly next = new Map<string, Next<T>>();

  constructor(connections = connectionLimit()) {
    this.turns = new Turns({
      total: Math.max(1, Math.floor(connections / 2)),
      each: SPACE_READINGS,
      places: 20,
      // A screen: nobody looks at one that has not changed for longer.
      wait: 30_000,
      full: BUSY_MESSAGE,
      late: BUSY_MESSAGE,
      retry: 5_000,
    });
  }

  /** What `work` reads of `query` in the space `spaceId`, when its turn comes. `left` says whether who asks is gone. */
  read(spaceId: number, query: string, work: () => Promise<T>, left: () => boolean): Promise<T> {
    const key = `${spaceId} ${query}`;
    const waiting = this.next.get(key);
    if (waiting) {
      waiting.left.push(left);
      return waiting.answer;
    }
    const all = [left];
    /** From here on, nobody else joins it. */
    const closed = (): void => {
      if (this.next.get(key)?.left === all) this.next.delete(key);
    };
    const begin = (): Promise<T> => {
      closed();
      return work();
    };
    // Also when it never began: refused, or everyone left.
    const answer = this.turns.run(spaceId, begin, () => all.every((gone) => gone())).finally(closed);
    this.next.set(key, { answer, left: all });
    return answer;
  }
}
