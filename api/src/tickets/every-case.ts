import type { Prisma } from '@prisma/client';
import type { ScopedTx, TenantPrisma } from '../spaces/tenant-prisma';

/** How many cases each query of `eachCasePage` reads. */
export const CASE_PAGE = 1_000;

/** How long all of it may take, as the import of a sheet, which stores as many. Each query is still cut at the 30 s of the role. */
const TIMEOUT_MS = 120_000;

/** What a case says of the catalogs, in the shape Prisma would give it. */
interface CaseNames {
  company: { name: string };
  /** With its parent, as the case shows it everywhere else: two submodules can share their own name. */
  module: { name: string; parent: { name: string } | null } | null;
  assignees: { assignee: { name: string } }[];
  supportTypes: { supportType: { name: string; color: string } }[];
}

/** A case with the columns of `Select`, its id and the names of what it has of the catalogs. */
export type CaseRow<Select extends Prisma.TicketSelect> = Prisma.TicketGetPayload<{ select: Select }> & CaseNames & { id: number };

export interface CaseQuery<Select extends Prisma.TicketSelect> {
  where: Prisma.TicketWhereInput;
  orderBy: Prisma.TicketOrderByWithRelationInput | Prisma.TicketOrderByWithRelationInput[];
  /** The columns of the case to read. The names of the catalogs come with every one (`CaseNames`). */
  select: Select;
  /** Runs before the cases `ids` are read: what it throws ends the reading, with none of them loaded. */
  before?: (tx: ScopedTx, ids: number[]) => Promise<void>;
}

/**
 * Hands `take` every case of a selection, in order, up to `CASE_PAGE` at a time, for what needs them
 * all: the dashboard, its report and the exports. In one transaction that sees the cases as they were
 * when it began: one registered or deleted meanwhile neither repeats a case nor skips one.
 *
 * The ids go first, all of them, and the names of the catalogs are put on each case here. Prisma looks
 * for what a case has by the pair (id, spaceId) of its foreign key, which PostgreSQL takes as one OR per
 * case: slow (11 s the dashboard of 100,000 cases, 3 s this way) and, with some 8,000 cases in a query,
 * a failure for lack of stack (SQLSTATE 54001).
 */
export function eachCasePage<Select extends Prisma.TicketSelect>(
  prisma: TenantPrisma,
  { where, orderBy, select, before }: CaseQuery<Select>,
  take: (rows: CaseRow<Select>[], tx: ScopedTx) => void | Promise<void>,
): Promise<void> {
  return prisma.tenantTransaction(
    async (tx) => {
      const ids = (await tx.ticket.findMany({ where, orderBy, select: { id: true } })).map(({ id }) => id);
      if (!ids.length) return;
      const catalogs = await readCatalogs(tx);
      const columns: Prisma.TicketSelect = { ...select, id: true, companyId: true, moduleId: true };
      for (let from = 0; from < ids.length; from += CASE_PAGE) {
        const page = ids.slice(from, from + CASE_PAGE);
        await before?.(tx, page);
        const [cases, assignees, supportTypes] = await Promise.all([
          tx.ticket.findMany({ where: { id: { in: page } }, select: columns }),
          tx.ticketAssignee.findMany({ where: { ticketId: { in: page } }, select: { ticketId: true, assigneeId: true } }),
          tx.ticketSupportType.findMany({ where: { ticketId: { in: page } }, select: { ticketId: true, supportTypeId: true } }),
        ]);
        const byId = new Map<number, CaseRow<Select>>();
        for (const { companyId, moduleId, ...row } of cases) {
          const names: CaseNames = {
            company: entry(catalogs.companies, companyId),
            module: moduleId === null ? null : entry(catalogs.modules, moduleId),
            assignees: [],
            supportTypes: [],
          };
          byId.set(row.id, Object.assign(row, names) as unknown as CaseRow<Select>);
        }
        for (const { ticketId, assigneeId } of assignees) entry(byId, ticketId).assignees.push(entry(catalogs.assignees, assigneeId));
        for (const { ticketId, supportTypeId } of supportTypes) entry(byId, ticketId).supportTypes.push(entry(catalogs.supportTypes, supportTypeId));
        await take(
          page.map((id) => entry(byId, id)),
          tx,
        );
      }
    },
    { isolationLevel: 'RepeatableRead', timeout: TIMEOUT_MS },
  );
}

/** Every case of a selection at once (`eachCasePage`), for a file that is made of them all: it counts them against a limit first. */
export async function everyCase<Select extends Prisma.TicketSelect>(prisma: TenantPrisma, query: CaseQuery<Select>): Promise<CaseRow<Select>[]> {
  const rows: CaseRow<Select>[] = [];
  await eachCasePage(prisma, query, (page) => void rows.push(...page));
  return rows;
}

/** The catalogs of the space by id, each entry as a case carries it. */
async function readCatalogs(tx: ScopedTx) {
  const name = (row: { name: string }): { name: string } => ({ name: row.name });
  const [companies, modules, assignees, supportTypes] = await Promise.all([
    tx.company.findMany({ select: { id: true, name: true } }),
    tx.systemModule.findMany({ select: { id: true, name: true, parentId: true } }),
    tx.assignee.findMany({ select: { id: true, name: true } }),
    tx.supportType.findMany({ select: { id: true, name: true, color: true } }),
  ]);
  const moduleNames = new Map(modules.map((module) => [module.id, name(module)]));
  return {
    companies: new Map(companies.map((company) => [company.id, name(company)])),
    modules: new Map(modules.map((module) => [module.id, { name: module.name, parent: module.parentId === null ? null : entry(moduleNames, module.parentId) }])),
    assignees: new Map(assignees.map((assignee) => [assignee.id, { assignee: name(assignee) }])),
    supportTypes: new Map(supportTypes.map((type) => [type.id, { supportType: { name: type.name, color: type.color } }])),
  };
}

/** What `map` has under `id`: the foreign keys of the database say it is there, in the same transaction. */
function entry<Entry>(map: Map<number, Entry>, id: number): Entry {
  const found = map.get(id);
  if (found === undefined) throw new Error(`A case names the row ${id}, which the transaction that reads the cases does not see`);
  return found;
}
