import { HttpException } from '@nestjs/common';
import { TooManyAttemptsException } from './retry-after';

/** What a `Turns` lets go on at once, and what it says to the ones it does not take. */
export interface TurnLimits {
  /** Works under way at once, of everybody. */
  total: number;
  /** Of those, the ones of the same owner. All of them unless given. */
  each?: number;
  /** Works an owner may have here, under way or waiting. One more is a 429 with `full`. */
  places: number;
  /** How long a work waits for its turn, in milliseconds. Past it, a 429 with `late`. */
  wait: number;
  full: string;
  late: string;
  /** What both 429 say to wait before asking again, in milliseconds. */
  retry: number;
}

/** Whose a work is, for the fair share of the turns: the id of a space or of a user, the address of a client. */
export type TurnOwner = string | number;

interface Waiting {
  owner: TurnOwner;
  /** Whether nobody waits for the answer any more. */
  left: () => boolean;
  begin: () => void;
  refuse: (why: HttpException) => void;
}

/** What a work nobody waits for any more ends with. Nobody reads it: the connection is closed. */
const abandoned = (): HttpException => new HttpException('La solicitud se canceló antes de que llegara su turno.', 499);

/**
 * Work that has to go a few at a time, whoever asks for it: the others wait, each owner up to a number of them
 * and for a time, and then are refused. The owners take turns: a free place is for the one with fewest works
 * under way, then for the one served longest ago, and the works of each go in the order they came. So, one that
 * asks without end makes the others wait for what is under way, and not for all it asked. A work whose client
 * has left by then is not done. In memory, as `Slots`, which is for what is refused at once instead.
 */
export class Turns {
  /** Of the owners with something here: the works under way, and when the last one of them began. */
  private readonly owners = new Map<TurnOwner, { underWay: number; served: number }>();
  private waiting: Waiting[] = [];
  private underWay = 0;
  private served = 0;

  constructor(private readonly limits: TurnLimits) {}

  /** Does `work` when its turn comes, in the context it was asked in. `left` says whether who asked for it is gone. */
  async run<T>(owner: TurnOwner, work: () => Promise<T>, left: () => boolean = () => false): Promise<T> {
    await this.turn(owner, left);
    try {
      return await work();
    } finally {
      this.end(owner);
    }
  }

  /** Settles when the work may begin, counted as under way from that moment. */
  private async turn(owner: TurnOwner, left: () => boolean): Promise<void> {
    const { places, wait, full, late, retry } = this.limits;
    this.dropLeft();
    if (this.of(owner).underWay + this.waitingOf(owner) >= places) throw new TooManyAttemptsException(full, retry);
    // Nobody who waits could have begun in its place: `next` begins every one that may.
    if (this.free(owner)) return this.begin(owner);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((other) => other !== waiting);
        waiting.refuse(new TooManyAttemptsException(late, retry));
      }, wait).unref();
      const waiting: Waiting = {
        owner,
        left,
        begin: () => {
          clearTimeout(timer);
          resolve();
        },
        refuse: (why) => {
          clearTimeout(timer);
          this.forget(owner);
          reject(why);
        },
      };
      this.waiting.push(waiting);
    });
  }

  private begin(owner: TurnOwner): void {
    this.underWay++;
    this.owners.set(owner, { underWay: this.of(owner).underWay + 1, served: ++this.served });
  }

  private end(owner: TurnOwner): void {
    this.underWay--;
    this.of(owner).underWay--;
    this.forget(owner);
    this.next();
  }

  /** Begins every one that waits and may go on now. */
  private next(): void {
    this.dropLeft();
    for (;;) {
      const able = this.waiting.filter(({ owner }) => this.free(owner));
      if (!able.length) return;
      const first = able.reduce((best, other) => (this.before(other.owner, best.owner) ? other : best));
      this.waiting = this.waiting.filter((other) => other !== first);
      this.begin(first.owner);
      first.begin();
    }
  }

  /** Whether a free place is for `owner` sooner than for `other`. */
  private before(owner: TurnOwner, other: TurnOwner): boolean {
    const [one, two] = [this.of(owner), this.of(other)];
    return one.underWay === two.underWay ? one.served < two.served : one.underWay < two.underWay;
  }

  /** The ones whose client is gone give their place back, and are never done. */
  private dropLeft(): void {
    const gone = this.waiting.filter(({ left }) => left());
    if (!gone.length) return;
    this.waiting = this.waiting.filter((other) => !gone.includes(other));
    for (const { refuse } of gone) refuse(abandoned());
  }

  private free(owner: TurnOwner): boolean {
    const { total, each = total } = this.limits;
    return this.underWay < total && this.of(owner).underWay < each;
  }

  private of(owner: TurnOwner): { underWay: number; served: number } {
    return this.owners.get(owner) ?? { underWay: 0, served: 0 };
  }

  private waitingOf(owner: TurnOwner): number {
    return this.waiting.filter((other) => other.owner === owner).length;
  }

  /** An owner with nothing left here: as one who never asked. */
  private forget(owner: TurnOwner): void {
    if (!this.of(owner).underWay && !this.waitingOf(owner)) this.owners.delete(owner);
  }
}
