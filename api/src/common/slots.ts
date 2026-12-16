/**
 * How many of something each one has under way at once, up to `max`: the streams of events of a user,
 * the calls to the AI of a space. In memory: an API that starts again has none.
 */
export class Slots {
  private readonly taken = new Map<number, number>();

  constructor(readonly max: number) {}

  /** Takes one more place of `id`, or answers null when all of theirs are taken. Call what it returns to give it back. */
  claim(id: number): (() => void) | null {
    const before = this.taken.get(id) ?? 0;
    if (before >= this.max) return null;
    this.taken.set(id, before + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.taken.get(id) ?? 1) - 1;
      if (left > 0) this.taken.set(id, left);
      else this.taken.delete(id);
    };
  }
}
