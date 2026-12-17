/**
 * The most text of a group of rows, in characters. Prisma takes some ten times as much memory to write it, and the
 * API of docker-compose.yml has 1.5 GB for everything.
 */
export const TEXT_PER_BATCH = 8 * 1024 * 1024;

/** The rows in groups of `size`, each one for a transaction, or of fewer once their texts reach `TEXT_PER_BATCH`. */
export async function* batches<T extends object>(rows: AsyncIterable<T>, size: number): AsyncGenerator<T[]> {
  let batch: T[] = [];
  let text = 0;
  for await (const row of rows) {
    batch.push(row);
    for (const value of Object.values(row)) if (typeof value === 'string') text += value.length;
    if (batch.length < size && text < TEXT_PER_BATCH) continue;
    yield batch;
    batch = [];
    text = 0;
  }
  if (batch.length) yield batch;
}
