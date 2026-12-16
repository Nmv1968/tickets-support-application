import type { ScopedTx, TenantPrisma } from '../spaces/tenant-prisma';

/**
 * How many cases each query of `everyCase` reads. Prisma loads what a case has (its responsibles, its
 * observations) by the pair (id, spaceId) of each one, and PostgreSQL takes that list as one OR per
 * case: with some 8 000 of them the query fails for lack of stack (SQLSTATE 54001), and from 4 000 on
 * it takes longer than the same cases in pages of this size.
 */
export const CASE_PAGE = 1_000;

/** How long all of it may take, as the import of a sheet, which stores as many. Each query is still cut at the 30 s of the role. */
const TIMEOUT_MS = 120_000;

/**
 * Every case of a selection, for what needs them all: the dashboard, its report and the exports.
 * `read` answers the cases from `skip` on, `take` at most, always in the same order, one that no two
 * cases share. In one transaction that sees the cases as they were when it began: one registered or
 * deleted meanwhile neither repeats a case nor skips one.
 */
export function everyCase<Row>(prisma: TenantPrisma, read: (tx: ScopedTx, page: { skip: number; take: number }) => Promise<Row[]>): Promise<Row[]> {
  return prisma.tenantTransaction(
    async (tx) => {
      const rows: Row[] = [];
      for (;;) {
        const page = await read(tx, { skip: rows.length, take: CASE_PAGE });
        rows.push(...page);
        if (page.length < CASE_PAGE) return rows;
      }
    },
    { isolationLevel: 'RepeatableRead', timeout: TIMEOUT_MS },
  );
}
