import { TEXT_PER_BATCH, batches } from './batches';

describe('the rows of an import, in batches', () => {
  async function* rowsOf<T>(...rows: T[]): AsyncGenerator<T> {
    for (const row of rows) yield await Promise.resolve(row);
  }
  const groups = async <T extends object>(rows: T[], size: number): Promise<T[][]> => {
    const all: T[][] = [];
    for await (const batch of batches(rowsOf(...rows), size)) all.push(batch);
    return all;
  };

  it('has as many rows in each as it is told, and the rest in the last one', async () => {
    const rows = [1, 2, 3, 4, 5].map((id) => ({ id, name: 'Empresa', note: null, at: new Date(0) }));
    expect((await groups(rows, 2)).map((batch) => batch.map(({ id }) => id))).toEqual([[1, 2], [3, 4], [5]]);
    expect(await groups(rows, 5)).toEqual([rows]);
    expect(await groups([], 5)).toEqual([]);
  });

  // 480 cases with 300 KB each, in a ZIP of 1.6 MB, were one batch: writing it took all the memory of the API.
  it('has fewer when their texts are long, all of the columns together', async () => {
    const half = 'a'.repeat(TEXT_PER_BATCH / 4);
    const rows = Array.from({ length: 5 }, (_, id) => ({ id, description: half, searchText: half }));
    expect((await groups(rows, 500)).map((batch) => batch.map(({ id }) => id))).toEqual([[0, 1], [2, 3], [4]]);
    // One that is longer than that goes on its own, and the ones after it start again.
    const [long, short] = [{ text: 'a'.repeat(TEXT_PER_BATCH + 1) }, { text: 'corto' }];
    expect((await groups([long, short, short], 500)).map((batch) => batch.length)).toEqual([1, 2]);
  });
});
