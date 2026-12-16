import { fakeTenantPrisma, inSpace, TEST_SPACE } from '../common/testing';
import { CASE_PAGE, everyCase } from './every-case';

/** A space with `total` cases, numbered from 1, behind the pages of `everyCase`. */
function cases(total: number) {
  const numbers = Array.from({ length: total }, (_, index) => ({ number: index + 1 }));
  const db = fakeTenantPrisma({
    ticket: { findMany: jest.fn(({ skip, take }: { skip: number; take: number }) => Promise.resolve(numbers.slice(skip, skip + take))) },
  });
  const read = () => inSpace(TEST_SPACE, () => everyCase(db.client, (tx, page) => tx.ticket.findMany({ select: { number: true }, orderBy: { number: 'asc' }, ...page })));
  return { db, numbers, read };
}

describe('everyCase', () => {
  it.each([
    [0, 1],
    [3, 1],
    [CASE_PAGE - 1, 1],
    // A full page does not say whether there is more.
    [CASE_PAGE, 2],
    [2 * CASE_PAGE + 7, 3],
  ])('answers the %i cases of a selection, in order, in %i queries', async (total, queries) => {
    const { db, numbers, read } = cases(total);

    await expect(read()).resolves.toEqual(numbers);

    expect(db.ticket.findMany).toHaveBeenCalledTimes(queries);
    expect(db.ticket.findMany.mock.calls.map(([{ skip, take }]) => [skip, take])).toEqual(Array.from({ length: queries }, (_, page) => [page * CASE_PAGE, CASE_PAGE]));
  });

  // Each page on its own would skip a case, or read one twice, when somebody registers or deletes another in between.
  it('reads the pages in one transaction, which sees the cases as they were when it began', async () => {
    const { db, read } = cases(CASE_PAGE + 1);

    await read();

    expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(db.tenantTransaction.mock.calls[0][1]).toEqual({ isolationLevel: 'RepeatableRead', timeout: 120_000 });
  });
});
