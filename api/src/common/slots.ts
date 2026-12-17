/**
 * How many of something each one has under way at once, up to `max`: the streams of events of a user,
 * the calls to the AI of a space, the bytes of their images. In memory: an API that starts again has none.
 */
export class Slots {
  private readonly taken = new Map<number, number>();

  constructor(readonly max: number) {}

  /** Takes `places` more of `id`, one unless given, or answers null when they have fewer left. Call what it returns to give them back. */
  claim(id: number, places = 1): (() => void) | null {
    const before = this.taken.get(id) ?? 0;
    if (before + places > this.max) return null;
    this.taken.set(id, before + places);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.taken.get(id) ?? places) - places;
      if (left > 0) this.taken.set(id, left);
      else this.taken.delete(id);
    };
  }
}
