import { caseTables, fakeTenantPrisma, inSpace, TEST_SPACE } from '../common/testing';
import type { FakeCase } from '../common/testing';
import { CASE_PAGE, eachCasePage, everyCase } from './every-case';
import type { CaseQuery } from './every-case';

/** A space with these cases behind `everyCase`. */
function space(cases: FakeCase[]) {
  const db = fakeTenantPrisma(caseTables(cases));
  const read = (more: Partial<CaseQuery<{ number: true }>> = {}) =>
    inSpace(TEST_SPACE, () => everyCase(db.client, { where: { spaceId: TEST_SPACE }, orderBy: { number: 'asc' }, select: { number: true }, ...more }));
  return { db, read };
}

/** `total` cases, numbered from 1, with ids that go the other way: what comes back in order does not go by id. */
const numbered = (total: number): FakeCase[] =>
  Array.from({ length: total }, (_, index) => ({ id: total - index, number: index + 1, company: { name: `Empresa ${index % 3}` } }));

describe('everyCase', () => {
  it.each([
    [0, 0],
    [3, 1],
    [CASE_PAGE, 1],
    [2 * CASE_PAGE + 7, 3],
  ])('answers the %i cases of a selection, in its order, in %i pages', async (total, pages) => {
    const { db, read } = space(numbered(total));

    const rows = await read();

    expect(rows.map(({ number }) => number)).toEqual(Array.from({ length: total }, (_, index) => index + 1));
    const [[ids], ...asked] = db.ticket.findMany.mock.calls;
    expect(ids).toEqual({ where: { spaceId: TEST_SPACE }, orderBy: { number: 'asc' }, select: { id: true } });
    expect(asked).toHaveLength(pages);
    expect(asked.every(([{ where }]) => (where?.id?.in.length ?? 0) <= CASE_PAGE)).toBe(true);
  });

  // Each query on its own would skip a case, or read one twice, when somebody registers or deletes another in between.
  it('reads them in one transaction, which sees the cases as they were when it began', async () => {
    const { db, read } = space(numbered(CASE_PAGE + 1));

    await read();

    expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(db.tenantTransaction.mock.calls[0][1]).toEqual({ isolationLevel: 'RepeatableRead', timeout: 120_000 });
  });

  it('puts on each case the names of its own company, module, responsibles and support types', async () => {
    const ana = { assignee: { name: 'Ana' } };
    const training = { supportType: { name: 'Capacitación', color: '#e5484d' } };
    const cases = [
      {
        number: 1,
        company: { name: 'ACME' },
        module: { name: 'Facturas', parent: { name: 'Ventas' } },
        assignees: [{ assignee: { name: 'Luis' } }, ana],
        supportTypes: [training],
      },
      { number: 2, company: { name: 'Corporación Ñandú' }, module: { name: 'Ventas', parent: null }, assignees: [ana], supportTypes: [] },
      { number: 3, company: { name: 'ACME' }, module: null, assignees: [], supportTypes: [] },
    ];

    const rows = await space(cases).read();

    expect(rows).toEqual(cases.map((row, index) => ({ id: index + 1, ...row })));
  });

  // Prisma would look for them by the pair (id, spaceId) of each case, the slow way: see `eachCasePage`.
  it('never asks for what a case has in the query of the cases', async () => {
    const { db, read } = space(numbered(3));

    await read();

    expect(db.ticket.findMany.mock.calls[1][0]).toEqual({ where: { id: { in: [3, 2, 1] } }, select: { number: true, id: true, companyId: true, moduleId: true } });
  });

  it('stops at the page that `before` refuses, without loading it', async () => {
    const { db, read } = space(numbered(3 * CASE_PAGE));
    const before = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('demasiado'));

    await expect(read({ before })).rejects.toThrow('demasiado');

    // The ids, and the first page.
    expect(db.ticket.findMany).toHaveBeenCalledTimes(2);
    expect(before.mock.calls.map(([, ids]: [unknown, number[]]) => ids.length)).toEqual([CASE_PAGE, CASE_PAGE]);
  });
});

describe('eachCasePage', () => {
  it('waits for what is done with a page before it reads the next one', async () => {
    const { db } = space(numbered(CASE_PAGE + 1));
    const seen: string[] = [];

    await inSpace(TEST_SPACE, () =>
      eachCasePage(db.client, { where: {}, orderBy: { number: 'asc' }, select: { number: true } }, async (rows) => {
        seen.push(`${rows.length} ${db.ticket.findMany.mock.calls.length}`);
        await new Promise((resolve) => setImmediate(resolve));
        seen.push(`${rows.length} ${db.ticket.findMany.mock.calls.length}`);
      }),
    );

    expect(seen).toEqual([`${CASE_PAGE} 2`, `${CASE_PAGE} 2`, '1 3', '1 3']);
  });
});
