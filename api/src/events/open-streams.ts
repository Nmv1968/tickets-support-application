import { TooManyAttemptsException } from '../common/retry-after';
import { Slots } from '../common/slots';

/** Streams of events one user may have open at once, unless EVENTS_MAX_STREAMS says: one per tab of the web. */
export const DEFAULT_MAX_STREAMS = 10;

/** What the 429 of a stream too many says to wait. The web waits by itself, and no longer than this between two tries. */
export const FULL_RETRY_MS = 30_000;

/** The value of EVENTS_MAX_STREAMS: its default when it is not set, null when it is not a whole number from 1. */
export function maxStreamsValue(env: NodeJS.ProcessEnv): number | null {
  const raw = env.EVENTS_MAX_STREAMS?.trim();
  if (!raw) return DEFAULT_MAX_STREAMS;
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/**
 * How many streams of events each user has open, in any of their spaces: each one is a connection that
 * stays, with a query of its own every heartbeat, so a single user must not open them without end. One
 * too many is refused and the ones already open stay: ending the oldest would make two tabs take turns
 * at ending each other.
 */
export class OpenStreams {
  private readonly open: Slots;

  constructor(max: number) {
    this.open = new Slots(max);
  }

  /** Counts one more stream of the user, or throws the 429. Call what it returns when the stream ends. */
  claim(userId: number): () => void {
    const release = this.open.claim(userId);
    if (!release) {
      throw new TooManyAttemptsException(
        `Ya hay ${this.open.max} pestañas o ventanas abiertas con este usuario, las que pueden recibir los cambios al momento. Cierra alguna para recibirlos en esta.`,
        FULL_RETRY_MS,
      );
    }
    return release;
  }
}
