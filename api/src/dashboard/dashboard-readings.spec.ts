import { DashboardReadings, SPACE_READINGS } from './dashboard-readings';

const here = (): boolean => false;
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The readings of an API with `connections`. Each begins when it can, and ends with the number of the order it began in when `end` is called. */
function setup(connections = 10) {
  const readings = new DashboardReadings<number>(connections);
  const begun: string[] = [];
  const ends: (() => void)[] = [];
  const read = (spaceId: number, query: string, left = here): Promise<number> =>
    readings.read(
      spaceId,
      query,
      () => {
        const order = begun.push(`${spaceId} ${query}`);
        return new Promise((resolve) => ends.push(() => resolve(order)));
      },
      left,
    );
  const end = async (): Promise<void> => {
    ends.shift()?.();
    await settled();
  };
  return { begun, read, end };
}

describe('DashboardReadings', () => {
  it('has two readings of a space under way, and half of the connections between all of them', async () => {
    const { begun, read, end } = setup();
    const asked = [1, 2, 3].flatMap((space) => ['a', 'b', 'c'].map((query) => read(space, query)));
    await settled();

    expect(SPACE_READINGS).toBe(2);
    expect(begun).toEqual(['1 a', '1 b', '2 a', '2 b', '3 a']);
    for (let i = 0; i < 9; i++) await end();
    await expect(Promise.all(asked)).resolves.toHaveLength(9);
  });

  // DB_CONNECTION_LIMIT may be small, and one connection is the least there is.
  it.each([
    [4, 2],
    [3, 1],
    [1, 1],
  ])('with %i connections, has %i under way', async (connections, underWay) => {
    const { begun, read } = setup(connections);
    void read(1, 'a');
    void read(1, 'b');
    void read(2, 'a');
    await settled();

    expect(begun).toHaveLength(underWay);
  });

  it('gives one reading to everyone who asks for the same before it begins, and never one that had begun', async () => {
    const { begun, read, end } = setup(2);
    const first = read(1, 'a');
    await settled();
    // After it began: its answer may not have what changed since.
    const [second, third, other, elsewhere] = [read(1, 'a'), read(1, 'a'), read(1, 'b'), read(2, 'a')];

    for (let i = 0; i < 4; i++) await end();

    expect(begun).toEqual(['1 a', '2 a', '1 a', '1 b']);
    await expect(Promise.all([first, second, third, other, elsewhere])).resolves.toEqual([1, 3, 3, 4, 2]);
  });

  it('does one whose first asker left while another one waits for it, and not one that nobody waits for', async () => {
    const { begun, read, end } = setup(2);
    const gone = (): boolean => true;
    const first = read(1, 'a');
    await settled();
    const shared = [read(1, 'b', gone), read(1, 'b')];
    const left = read(1, 'c', gone).catch((error: unknown) => error);

    for (let i = 0; i < 3; i++) await end();

    await expect(Promise.all([first, ...shared])).resolves.toEqual([1, 2, 2]);
    expect(await left).toMatchObject({ status: 499 });
    expect(begun).toEqual(['1 a', '1 b']);
    // Asked for again, it is read.
    const again = read(1, 'c');
    await settled();
    await end();
    await expect(again).resolves.toBe(3);
  });

  it('answers 429 to who asks for too many, and not to who joins one that waits', async () => {
    const { read, end } = setup(2);
    const asked = Array.from({ length: 20 }, (_, i) => read(1, String(i)));

    await expect(read(1, 'otra')).rejects.toMatchObject({
      status: 429,
      retryAfter: 5,
      message: 'Hay demasiadas consultas del dashboard en curso. Espera unos segundos e intenta de nuevo.',
    });
    asked.push(read(1, '19'));
    const elsewhere = read(2, 'a');
    await settled();

    for (let i = 0; i < 21; i++) await end();
    await expect(Promise.all(asked)).resolves.toHaveLength(21);
    await elsewhere;
  });
});
