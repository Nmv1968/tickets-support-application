import { AsyncLocalStorage } from 'node:async_hooks';
import { TooManyAttemptsException } from './retry-after';
import { Turns } from './turns';
import type { TurnLimits, TurnOwner } from './turns';

const LIMITS: TurnLimits = { total: 1, places: 10, wait: 60_000, full: 'lleno', late: 'tarde', retry: 5_000 };

/** A `Turns` whose works say when they begin, and end when the test says so (`end`). */
function setup(limits: Partial<TurnLimits> = {}) {
  const turns = new Turns({ ...LIMITS, ...limits });
  const begun: string[] = [];
  const ends = new Map<string, (error?: Error) => void>();
  const ask = (owner: TurnOwner, name: string, left?: () => boolean): Promise<string> =>
    turns.run(
      owner,
      () => {
        begun.push(name);
        return new Promise<string>((resolve, reject) => ends.set(name, (error) => (error ? reject(error) : resolve(name))));
      },
      left,
    );
  /** Ends the works `names`, and lets the ones that come after them begin. */
  const end = async (...names: string[]): Promise<void> => {
    await settled();
    for (const name of names) {
      ends.get(name)!();
      await settled();
    }
  };
  return { turns, begun, ends, ask, end };
}
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const refusalOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe('Turns', () => {
  it('does up to total at once, and up to each of one owner: the others when one ends', async () => {
    const { begun, ask, end } = setup({ total: 3, each: 2 });
    const answers = ['a1', 'a2', 'a3'].map((name) => ask('a', name));
    answers.push(...['b1', 'b2'].map((name) => ask('b', name)));
    await settled();
    expect(begun).toEqual(['a1', 'a2', 'b1']);

    await end('b1');
    expect(begun).toEqual(['a1', 'a2', 'b1', 'b2']);
    await end('b2');
    // There is room for one more, and not for one more of a.
    expect(begun).toHaveLength(4);
    await end('a1', 'a2', 'a3');

    await expect(Promise.all(answers)).resolves.toEqual(['a1', 'a2', 'a3', 'b1', 'b2']);
  });

  it('gives a free place to the owner with fewest works under way, whoever came first', async () => {
    const { begun, ask, end } = setup({ total: 3 });
    const answers = ['a1', 'a2', 'a3', 'a4', 'a5'].map((name) => ask('a', name));
    answers.push(...['b1', 'b2'].map((name) => ask('b', name)));

    await end('a1', 'a2', 'a3', 'b1', 'a4', 'a5', 'b2');

    expect(begun).toEqual(['a1', 'a2', 'a3', 'b1', 'a4', 'b2', 'a5']);
    await Promise.all(answers);
  });

  it('serves the owners by turns, and the works of each in the order they came', async () => {
    const { begun, ask, end } = setup();
    const answers = ['a1', 'a2', 'a3', 'a4'].map((name) => ask('a', name));
    answers.push(ask('b', 'b1'), ask('b', 'b2'), ask('c', 'c1'));

    await end('a1', 'b1', 'c1', 'a2', 'b2', 'a3', 'a4');

    expect(begun).toEqual(['a1', 'b1', 'c1', 'a2', 'b2', 'a3', 'a4']);
    await Promise.all(answers);
  });

  it('goes on when a work fails, and tells its failure to who asked for it', async () => {
    const { ends, ask, end } = setup();
    const [first, second] = [refusalOf(ask('a', 'a1')), ask('a', 'a2')];
    await settled();

    const failure = new Error('sin memoria');
    ends.get('a1')?.(failure);
    await settled();
    await end('a2');

    expect(await first).toBe(failure);
    await expect(second).resolves.toBe('a2');
  });

  it('refuses one more than the places of an owner, and leaves the others theirs', async () => {
    const { begun, ask, end } = setup({ places: 2 });
    const answers = [ask('a', 'a1'), ask('a', 'a2')];

    const refused = await refusalOf(ask('a', 'a3'));

    expect(refused).toBeInstanceOf(TooManyAttemptsException);
    expect(refused).toMatchObject({ message: 'lleno', retryAfter: 5 });
    answers.push(ask('b', 'b1'));
    await end('a1', 'b1', 'a2');
    await Promise.all(answers);
    // Their places are given back.
    const later = ask('a', 'a4');
    await end('a4');
    await expect(later).resolves.toBe('a4');
    expect(begun).not.toContain('a3');
  });

  it('refuses one that waited too long, without doing it, and gives its place back', async () => {
    const { begun, ask, end } = setup({ wait: 20, places: 2 });
    const first = ask('a', 'a1');

    const refused = await refusalOf(ask('a', 'a2'));

    expect(refused).toBeInstanceOf(TooManyAttemptsException);
    expect(refused).toMatchObject({ message: 'tarde', retryAfter: 5 });
    const next = ask('a', 'a3');
    await end('a1', 'a3');
    await expect(Promise.all([first, next])).resolves.toEqual(['a1', 'a3']);
    expect(begun).toEqual(['a1', 'a3']);
  });

  it('never refuses for its time one that began', async () => {
    const { ask, end } = setup({ wait: 20 });
    const [first, second] = [ask('a', 'a1'), ask('a', 'a2')];
    await end('a1');
    await new Promise((resolve) => setTimeout(resolve, 40));
    await end('a2');

    await expect(Promise.all([first, second])).resolves.toEqual(['a1', 'a2']);
  });

  it('does not do the work of who left while it waited, whose place is free for another at once', async () => {
    const { begun, ask, end } = setup({ places: 2 });
    let left = false;
    const first = ask('a', 'a1');
    const gone = refusalOf(ask('a', 'a2', () => left));
    left = true;

    const third = ask('a', 'a3');
    expect(await gone).toMatchObject({ status: 499 });
    await end('a1', 'a3');

    await expect(Promise.all([first, third])).resolves.toEqual(['a1', 'a3']);
    expect(begun).toEqual(['a1', 'a3']);
  });

  it('does each work in the context it was asked in', async () => {
    const context = new AsyncLocalStorage<string>();
    const turns = new Turns(LIMITS);
    const asked = ['uno', 'dos', 'tres'].map((name) => context.run(name, () => turns.run('a', () => settled().then(() => context.getStore()))));

    await expect(Promise.all(asked)).resolves.toEqual(['uno', 'dos', 'tres']);
  });

  it('keeps nothing of who has nothing here', async () => {
    const { turns, ask, end } = setup({ wait: 10 });
    const first = ask('a', 'a1');
    await refusalOf(ask('b', 'b1'));
    await end('a1');
    await first;

    expect((turns as unknown as { owners: Map<TurnOwner, unknown> }).owners.size).toBe(0);
  });
});
