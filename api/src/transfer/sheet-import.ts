import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Priority, TicketStatus } from '@prisma/client';
import { hash } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';
import { ASSIGNEES, ASSIGNEE_NAME_MAX, meansNobody } from '../assignees/assignees.service';
import type { AuditEventOf } from '../audit/actions';
import type { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../common/auth';
import { PRIORITIES, PRIORITY_LABEL, formatDateOnly, noteSearchKey, parseDateOnly, searchKey, ticketSearchKey, todayDateOnly } from '../common/labels';
import { tidyName } from '../common/named-catalog';
import type { PermissionKey } from '../common/permissions';
import { canceledStatement } from '../common/prisma-exception.filter';
import { COMPANIES, COMPANY_NAME_MAX } from '../companies/companies.service';
import { transactionMaxWait } from '../prisma.service';
import { currentSpaceId } from '../spaces/current-space';
import { readTransaction } from '../spaces/tenant-prisma';
import type { ScopedTx, TenantPrisma, TenantTransactionOptions } from '../spaces/tenant-prisma';
import { allocateTicketNumbers } from '../spaces/ticket-numbers';
import type { TicketSlot } from '../spaces/ticket-numbers';
import { SUPPORT_TYPES, SUPPORT_TYPE_NAME_MAX, meansNoType } from '../support-types/support-types.service';
import { originalName } from '../tickets/attachment-files';
import { CASE_PAGE } from '../tickets/every-case';
import { MAX_ASSIGNEES, MAX_SUPPORT_TYPES, TEXT_MAX } from '../tickets/ticket-input';
import { requiredTicketPermissions } from '../tickets/ticket-permissions';
import { activityStamp, slaDueAt } from '../tickets/ticket-update';
import { ModuleCatalog, NameCatalog, moduleKey } from './name-catalogs';
import type { CatalogEntry } from './name-catalogs';
import { HEADER_ROWS, MAX_IMPORT_ROWS } from './sheet-cells';
import { cellText, readTable, timeOfDateCell, toDateOnly, toStatus, toTimeOnly } from './sheet-reading';
import type { DateOrder, SheetFile } from './sheet-reading';

// The import of a sheet of cases: what each row says, checked against the catalogs, and the cases
// stored in one transaction. The file itself is read by sheet-reading.ts.

export type ColumnKey = 'date' | 'time' | 'company' | 'description' | 'status' | 'priority' | 'module' | 'assignees' | 'supportTypes' | 'note';

/** A case of the sheet as it will be stored. What comes from a catalog carries the name the catalog gives it. */
interface ParsedRow {
  date: string;
  /** Time of day of the case, `HH:mm`. Null when the sheet does not give one. */
  time: string | null;
  company: string;
  description: string;
  status: TicketStatus;
  priority: Priority | null;
  /** Full name of the module: "Ventas > Facturas". Null for a case without one. */
  module: string | null;
  /** Names of the responsibles. Empty for a case nobody is responsible for. */
  assignees: string[];
  supportTypes: string[];
  note: string | null;
}

/** Values of the sheet that are in no catalog, by catalog. One entry per value, as it is first written. */
export interface ImportUnknown {
  companies: string[];
  assignees: string[];
  supportTypes: string[];
  modules: string[];
  priorities: string[];
  /** What the "Estado" column says that is none of the three statuses. */
  statuses: string[];
}

export interface ImportResult {
  dryRun: boolean;
  /** The import was asked to add the companies, responsibles and support types the catalogs lack. */
  createMissing: boolean;
  /**
   * Spreadsheet header found for each field, or null when the column is missing. Several "tipo"
   * columns go together, separated by commas, and so do several "responsable" columns.
   */
  columns: Record<ColumnKey, string | null>;
  totalRows: number;
  skippedEmpty: number;
  duplicates: number;
  /** Rows that will be (dry run) or were created. The rejected ones are not among them. */
  toCreate: number;
  /** Rows that are not imported because of a value of theirs: almost always, one that is in no catalog. */
  rejected: number;
  /** The first rejected rows: the number each has in the sheet, and why it was left out. */
  rejectedSample: { row: number; reasons: string[] }[];
  unknown: ImportUnknown;
  /**
   * What `createMissing` adds to the catalogs, or would add in a dry run: of the unknown values,
   * the ones that rows to import name. Empty without `createMissing`.
   */
  created: Pick<ImportUnknown, 'companies' | 'assignees' | 'supportTypes'>;
  /** The first rows to import. */
  sample: ParsedRow[];
}

/** What the person chose for an import: see `importSheet`. */
export interface ImportOptions {
  dryRun: boolean;
  dateOrder: DateOrder;
  createMissing: boolean;
}

const HEADER_PATTERNS: Record<ColumnKey, RegExp> = {
  date: /^fecha/,
  time: /^hora/,
  company: /^(empresa|cliente|compania)/,
  description: /^(descrip|detalle|problema|caso)/,
  status: /^estado/,
  priority: /^priorid/,
  module: /^modulo/,
  // Every column that matches is read, not only the first: the template has a second one of each,
  // "Otro responsable" and "Otro tipo de soporte".
  assignees: /^(otros? )?(respons|asignad|tecnico)/,
  supportTypes: /^(otros? )?tipo/,
  note: /^(observ|nota|comentario)/,
};

/** Rejected rows the answer of the import lists with their reasons. The count covers them all. */
const REJECTED_SAMPLE = 20;
/**
 * Characters read of a cell that holds one name: a company, a module, a priority or a status. More than twice the
 * longest of them, for a file that writes each accent apart from its letter, or leaves spaces around.
 */
const NAME_CELL_MAX = 500;
/** Rows compared, or stored, in one go: the requests of the other spaces are answered in between. */
const ROWS_AT_ONCE = 1_000;
/**
 * Names one import may add to a catalog: as many as companies there can be in its rows. A cell holds up to
 * `MAX_ASSIGNEES` people, so a sheet of 3 MB can name 400,000, and nobody could open that catalog again.
 */
const MAX_NEW_NAMES = MAX_IMPORT_ROWS;
/** Colour of a support type the import creates. A person gives it its own in Configuración. */
const NEW_SUPPORT_TYPE_COLOR = '#64748b';

/**
 * Time limits of the transaction that stores an import. A `tenantTransaction` gets 5 s unless it is
 * given more, and a large sheet can take longer than that, above all on a slow server: with the
 * default, such an import would fail at its end every time, having stored nothing. Measured on
 * PostgreSQL 17 on a development machine, the heaviest sheet there can be, `MAX_IMPORT_ROWS` rows
 * each with an observation, two support types and a priority, adding 500 companies, took under
 * 5 s from upload to answer, because the cases are written in a few statements for the whole sheet
 * (see `storeCases`); one `create` per case took 5 s for 2,000. The limit is some twenty times
 * that, for a slow disk or a busy server. Whoever adds by hand, meanwhile, a name that the import
 * has just added waits that long at most: the unique index of the catalog holds the name until the
 * import ends. `maxWait` is the wait for a free connection of the pool, as for every transaction, read
 * on each use (`transactionMaxWait`).
 */
export const IMPORT_TRANSACTION: { readonly maxWait: number; readonly timeout: number } = {
  get maxWait(): number {
    return transactionMaxWait();
  },
  timeout: 120_000,
};

/** The `statement_timeout` of the import's own statements: as long as its transaction may last. */
export const IMPORT_STATEMENT_TIMEOUT = `${IMPORT_TRANSACTION.timeout}ms`;

/**
 * Time limit of the transaction that reads what an import compares the sheet with, in the preview
 * too: the four catalogs, and every case of the space (`storedCases`). Not the 5 s of a `tenantTransaction`:
 * those reads used to be queries of their own, each with the 30 s of the role (db-roles.ts), and a
 * space with many cases must not lose its import to the default. They keep those 30 s each
 * (`readTransaction`), one after the other on the connection of the transaction. They hold no lock a
 * person would wait for, and each statement is still cut at the 30 s.
 */
export const IMPORT_READS: TenantTransactionOptions = readTransaction(5);

/** Logs the imports that ran out of time: their 503 is an HttpException, which Nest does not log. */
const logger = new Logger('SheetImport');

/**
 * True when the transaction of an import ran out of its time: Prisma's timer expired it (P2028, "…
 * on an expired transaction"), or PostgreSQL cut its statement at the same time (57014,
 * `IMPORT_STATEMENT_TIMEOUT`). Not the P2028 of a transaction that got no connection in time
 * ("Unable to start a transaction"): that is the load of the server, not the size of the sheet.
 */
function outOfTime(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028') return /expired transaction/.test(error.message);
  return canceledStatement(error);
}

/** The priorities by the `searchKey` of their label, which is how a sheet writes them: "Crítica", "critica". */
const PRIORITY_BY_LABEL = new Map(PRIORITIES.map((priority) => [searchKey(PRIORITY_LABEL[priority]), priority]));

/**
 * What makes two cases the same one for the import: their day, their company and their description. A digest, because the
 * texts of every case of a space do not fit in the memory of the API.
 */
const caseKey = (date: string, companyKey: string | undefined, description: string): string =>
  hash('sha256', `${date}|${companyKey}|${searchKey(description)}`, 'base64');

/** The `caseKey` of every case of the space, read `CASE_PAGE` at a time. `companyKeys` has the key of the name of each company by its id. */
async function storedCases(tx: ScopedTx, companyKeys: Map<number, string>): Promise<Set<string>> {
  const keys = new Set<string>();
  for (let last = 0; ; ) {
    const page = await tx.ticket.findMany({
      where: { number: { gt: last } },
      orderBy: { number: 'asc' },
      take: CASE_PAGE,
      // Not the name of the company: Prisma would look them up one by one (see `eachCasePage`).
      select: { number: true, date: true, companyId: true, description: true },
    });
    for (const { date, companyId, description } of page) keys.add(caseKey(formatDateOnly(date), companyKeys.get(companyId), description));
    if (page.length < CASE_PAGE) return keys;
    last = page[page.length - 1].number;
  }
}

/** Why a row is rejected: it names something that is in no catalog. */
const notFound = (what: string, value: string): string => `${what} «${value}» no existe`;

/** Why a row is rejected: whoever imports could not register its case by hand, for lack of `permission`. */
const notAllowed = (permission: PermissionKey): string =>
  permission === 'casos.cerrar' ? 'El caso viene Resuelto y no tienes permiso para cerrar casos' : 'No tienes permiso para registrar un caso así';

/**
 * The support types a row names in its "tipo" cells, or the responsibles in its "responsable"
 * cells, each once. A cell may hold several, separated by commas or semicolons, which is how the
 * export writes them. `isEntry` says whether a text is the name of an entry of the catalog: a cell
 * that is one is not split, so a name with a comma in it can be written. `longest` is the longest name
 * the catalog keeps, and `means` says which texts are no name ("Sin asignar"). Null with more than
 * `most`, without reading on: the row is rejected, and its names are nobody's to look for.
 */
function namesWritten(
  cells: string[],
  isEntry: (text: string) => boolean,
  { longest, most, means = () => false }: { longest: number; most: number; means?: (text: string) => boolean },
): string[] | null {
  const written = new Map<string, string>();
  for (const cell of cells) {
    const whole = cell.length <= NAME_CELL_MAX && isEntry(cell);
    for (const [text] of whole ? [[cell]] : cell.matchAll(/[^,;]+/g)) {
      const name = tidyName(text.slice(0, NAME_CELL_MAX)).slice(0, longest);
      const key = searchKey(name);
      if (!name || means(name) || written.has(key)) continue;
      if (written.size === most) return null;
      written.set(key, name);
    }
  }
  return [...written.values()];
}

/** How the cases of an import get the ids of what they name, and the deadline of their priority. */
interface CaseLinks {
  company: (name: string) => number;
  assignee: (name: string) => number;
  supportType: (name: string) => number;
  /** By the full name of the module: "Ventas > Facturas". */
  module: (fullName: string) => number | null;
  /** Hours the SLA gives a priority, or null when it gives none. */
  slaHours: (priority: Priority) => number | null;
}

/**
 * The numbers of the cases of a real import, reserved before the transaction that stores it when the
 * space `spaceId` numbers its cases with a counter (docs/multi-tenant.md 3.9). The reservation holds
 * the row of the space until its transaction ends, and the one that stores the import may last
 * minutes (`IMPORT_TRANSACTION`): every case registered meanwhile, from the web or the MCP server,
 * would wait for the import. In a short transaction of its own, the row is held only for the
 * reservation. If the import fails after it, its numbers are left unused: gaps are accepted.
 *
 * Null when the space numbers by id: there the numbers are the ids of the cases, and they are
 * reserved in the transaction that stores them (`storeCases`), which holds the lock of the numbering
 * from the reservation to the insert, so that `number = id` holds for what is registered at the same
 * time. A space that leaves the numbering by id between this read and that transaction (phase 2)
 * gets its block there, from its counter: right too, only with its row held longer.
 */
async function reserveCounterBlock(prisma: TenantPrisma, spaceId: number, count: number): Promise<TicketSlot[] | null> {
  const space = await prisma.space.findUnique({ where: { id: spaceId }, select: { lastTicketNumber: true } });
  if (space?.lastTicketNumber == null) return null;
  // The limits of any transaction: a short one.
  return prisma.tenantTransaction((tx) => allocateTicketNumbers(tx, spaceId, count));
}

/**
 * Stores the cases of an import in `tx`, in the space `spaceId`: four statements for every
 * `ROWS_AT_ONCE` rows, the cases, their responsibles, their support types and their observations, where one
 * `create` per case took several for each. The cases take their numbers in the order of the sheet,
 * so their codes follow it, as they did case by case: the block `counterBlock` reserved for them,
 * or, in a space that numbers by id, the ids reserved here (`allocateTicketNumbers`).
 *
 * A case with responsibles, types or an observation cannot go in a `createMany` with them, so its
 * rows in those tables point at it by an id it gets beforehand: by id, the one its number is; with a
 * counter, one taken from the sequence of the table, in a single query, the same way the database
 * numbers a case it is given without one.
 */
async function storeCases(
  tx: ScopedTx,
  spaceId: number,
  rows: ParsedRow[],
  counterBlock: TicketSlot[] | null,
  createdById: number,
  links: CaseLinks,
): Promise<void> {
  const slots = counterBlock ?? (await allocateTicketNumbers(tx, spaceId, rows.length));
  const slotIds = slots.flatMap((slot) => (slot.id === undefined ? [] : [slot.id]));
  const ids = slotIds.length === slots.length ? slotIds : await reserveCaseIds(tx, rows.length);
  if (slots.length !== rows.length || ids.length !== rows.length) {
    throw new Error(`The import reserved ${slots.length} numbers and ${ids.length} ids for ${rows.length} cases`);
  }
  // As in a case registered by hand, the deadline of the priority runs from the registration: from now.
  const now = new Date();
  for (let from = 0; from < rows.length; from += ROWS_AT_ONCE) {
    const page = rows.slice(from, from + ROWS_AT_ONCE).map((row, index) => ({ ...row, id: ids[from + index], number: slots[from + index].number }));
    await storePage(tx, spaceId, page, now, createdById, links);
  }
}

/** Stores some of the cases of an import, each with the id and the number reserved for it. */
async function storePage(
  tx: ScopedTx,
  spaceId: number,
  rows: (ParsedRow & { id: number; number: number })[],
  now: Date,
  createdById: number,
  links: CaseLinks,
): Promise<void> {
  // Midday UTC keeps the calendar day of the case stable in any time zone.
  const reportedAt = (row: ParsedRow): Date => new Date(`${row.date}T12:00:00.000Z`);

  await tx.ticket.createMany({
    // The registration moment (`createdAt`) is left to the database: it is now, the time of the import.
    data: rows.map((row) => ({
      id: row.id,
      spaceId,
      number: row.number,
      date: parseDateOnly(row.date),
      time: row.time,
      companyId: links.company(row.company),
      description: row.description,
      searchText: ticketSearchKey(row.company, row.description),
      status: row.status,
      priority: row.priority,
      dueAt: slaDueAt(now, row.priority ? links.slaHours(row.priority) : null),
      moduleId: row.module ? links.module(row.module) : null,
      createdById,
      // Last activity is the day of the case, so old open cases show up as forgotten.
      ...activityStamp(reportedAt(row)),
    })),
  });
  // Each row in the space of its case: a row of another space could not point at it (docs/multi-tenant.md 3.7).
  const assignees = rows.flatMap((row) => row.assignees.map((person) => ({ spaceId, ticketId: row.id, assigneeId: links.assignee(person) })));
  if (assignees.length) await tx.ticketAssignee.createMany({ data: assignees });
  const supportTypes = rows.flatMap((row) => row.supportTypes.map((type) => ({ spaceId, ticketId: row.id, supportTypeId: links.supportType(type) })));
  if (supportTypes.length) await tx.ticketSupportType.createMany({ data: supportTypes });
  // The sheet does not date its observations; the day of the case is the closest known date.
  const notes = rows.flatMap((row) =>
    row.note ? [{ spaceId, ticketId: row.id, text: row.note, searchText: noteSearchKey(row.note), createdAt: reportedAt(row) }] : [],
  );
  if (notes.length) await tx.ticketNote.createMany({ data: notes });
}

/**
 * Ids for `count` new cases, in order, taken from the sequence of Ticket in a single query, the same
 * way the database numbers a case it is given without one.
 */
async function reserveCaseIds(tx: ScopedTx, count: number): Promise<number[]> {
  const reserved = await tx.$queryRaw<{ id: number }[]>`
    SELECT nextval(pg_get_serial_sequence('"Ticket"', 'id'))::int AS id FROM generate_series(1, ${count}::int)`;
  return reserved.map((row) => row.id).sort((a, b) => a - b);
}

/**
 * Reads a sheet of cases and stores them. A row that names a company, a responsible, a support
 * type, a module, a priority or a status that does not exist is rejected: it is not imported,
 * and the answer says which row it is and why. So is one whose case `user` could not register by hand
 * (`requiredTicketPermissions`): already resolved, for who may not close cases. `createMissing` adds to the catalogs the
 * companies, responsibles and support types they lack instead of rejecting those rows; a module,
 * a priority or a status is never created from a sheet. `dryRun` writes nothing: it reports what
 * would happen. Everything goes in the space of the context, the one of the request. A real import
 * leaves a row in the audit, with its cases; a preview leaves none.
 */
export async function importSheet(
  prisma: TenantPrisma,
  audit: AuditService,
  file: SheetFile,
  options: ImportOptions,
  user: AuthUser,
): Promise<ImportResult> {
  const table = await readTable(file);

  const headerIndex = table.slice(0, HEADER_ROWS).findIndex((row) => {
    const cells = row.cells.map((cell) => searchKey(cellText(cell)));
    return cells.some((c) => HEADER_PATTERNS.company.test(c)) && cells.some((c) => HEADER_PATTERNS.description.test(c));
  });
  if (headerIndex < 0) {
    throw new BadRequestException('No se encontró la fila de encabezados. Se necesitan al menos las columnas "Empresa" y "Descripción".');
  }

  const headers = table[headerIndex].cells.map((cell) => cellText(cell));
  /** Where each field is in a row. Only the responsibles and the support types are read from every column that matches. */
  const positions = {} as Record<ColumnKey, number[]>;
  const columns = {} as Record<ColumnKey, string | null>;
  for (const key of Object.keys(HEADER_PATTERNS) as ColumnKey[]) {
    const matching = headers.flatMap((header, index) => (HEADER_PATTERNS[key].test(searchKey(header)) ? [index] : []));
    positions[key] = key === 'supportTypes' || key === 'assignees' ? matching : matching.slice(0, 1);
    columns[key] = positions[key].map((index) => headers[index]).join(', ') || null;
  }

  const named = { select: { id: true, name: true } } as const;
  // One transaction for all the reads, one connection for them all (docs/multi-tenant.md 3.3).
  const [companyRows, personRows, typeRows, moduleRows, seen] = await prisma.tenantTransaction(async (tx) => {
    const catalogs = await Promise.all([
      tx.company.findMany(named),
      tx.assignee.findMany(named),
      tx.supportType.findMany(named),
      tx.systemModule.findMany({
        select: { id: true, name: true, parent: { select: { name: true } } },
        // Of two modules with the same name, a sheet means the active one.
        orderBy: [{ active: 'desc' }, { id: 'asc' }],
      }),
    ]);
    const companyKeys = new Map(catalogs[0].map(({ id, name }) => [id, searchKey(name)]));
    return [...catalogs, await storedCases(tx, companyKeys)] as const;
  }, IMPORT_READS);
  const companies = new NameCatalog(companyRows);
  const people = new NameCatalog(personRows);
  const types = new NameCatalog(typeRows);
  const modules = new ModuleCatalog(moduleRows);
  /** Modules, priorities and statuses of the sheet that do not exist, by key, as first written. */
  const unknownModules = new Map<string, string>();
  const unknownPriorities = new Map<string, string>();
  const unknownStatuses = new Map<string, string>();

  const rows: ParsedRow[] = [];
  const rejectedSample: ImportResult['rejectedSample'] = [];
  let rejected = 0;
  let skippedEmpty = 0;
  let duplicates = 0;
  let lastDate = formatDateOnly(todayDateOnly());
  const dataRows = table.slice(headerIndex + 1);
  // Refused in the preview too: it is where a person learns that the file has to be split.
  if (dataRows.length > MAX_IMPORT_ROWS) {
    throw new BadRequestException(
      `El archivo tiene ${dataRows.length} filas debajo de los encabezados y se pueden importar hasta ${MAX_IMPORT_ROWS} a la vez. Divídelo en varios archivos.`,
    );
  }

  for (const [index, { number, cells }] of dataRows.entries()) {
    if (index % ROWS_AT_ONCE === 0) await turn();
    const at = (key: ColumnKey): unknown => (positions[key].length ? cells[positions[key][0]] : null);
    const nameAt = (key: ColumnKey): string => cellText(at(key)).slice(0, NAME_CELL_MAX).trim();
    const company = tidyName(nameAt('company')).slice(0, COMPANY_NAME_MAX);
    const description = cellText(at('description')).slice(0, TEXT_MAX);
    if (!company || !description) {
      skippedEmpty++;
      continue;
    }
    // A blank date cell repeats the date of the row above, as people do in spreadsheets.
    lastDate = toDateOnly(at('date'), options.dateOrder) ?? lastDate;

    // Before anything else: a case that is already stored is left alone, whatever else its row says.
    const key = caseKey(lastDate, searchKey(company), description);
    if (seen.has(key)) {
      duplicates++;
      continue;
    }

    const reasons: string[] = [];
    /** The names of this row that their catalogs lack, to add if the row is imported. */
    const toAdd: [NameCatalog, string][] = [];
    /** The name the case gets for a name of the sheet. One the catalog lacks rejects the row, unless the import adds it. */
    const nameIn = (catalog: NameCatalog, written: string, what: string): string => {
      const { name, known } = catalog.read(written);
      if (!known && options.createMissing) toAdd.push([catalog, name]);
      else if (!known) reasons.push(notFound(what, written));
      return name;
    };

    const companyName = nameIn(companies, company, 'La empresa');
    const peopleOfRow = namesWritten(
      positions.assignees.map((index) => cellText(cells[index])),
      (text) => people.has(text),
      // "Sin asignar" in a cell is the same as leaving it empty: it is not a person to look for, or to add.
      { longest: ASSIGNEE_NAME_MAX, most: MAX_ASSIGNEES, means: meansNobody },
    );
    const assigneeNames = (peopleOfRow ?? []).map((person) => nameIn(people, person, 'El responsable'));
    if (!peopleOfRow) reasons.push(`Un caso no puede tener más de ${MAX_ASSIGNEES} responsables`);
    const typeNames: string[] = [];
    const typesOfRow = namesWritten(
      positions.supportTypes.map((index) => cellText(cells[index])),
      (text) => types.has(text),
      { longest: SUPPORT_TYPE_NAME_MAX, most: MAX_SUPPORT_TYPES },
    );
    for (const type of typesOfRow ?? []) {
      // "Sin tipo" is how the reports name the cases without a type. It is no type to look for,
      // and it cannot become one: the catalog refuses that name, whoever asks for it.
      if (meansNoType(type) && !types.has(type)) reasons.push(`«${type}» no es un tipo de soporte: deja la celda vacía si el caso no tiene ninguno`);
      else typeNames.push(nameIn(types, type, 'El tipo de soporte'));
    }
    if (!typesOfRow) reasons.push(`Un caso no puede tener más de ${MAX_SUPPORT_TYPES} tipos de soporte`);

    const moduleText = nameAt('module');
    const module = moduleText ? modules.find(moduleText) : null;
    if (moduleText && module === null) {
      if (!unknownModules.has(moduleKey(moduleText))) unknownModules.set(moduleKey(moduleText), moduleText);
      reasons.push(notFound('El módulo', moduleText));
    }
    if (Array.isArray(module)) {
      reasons.push(`Hay más de un módulo llamado «${moduleText}»: escribe su nombre completo, por ejemplo «${module[0]}»`);
    }

    const priorityText = nameAt('priority');
    const priority = PRIORITY_BY_LABEL.get(searchKey(priorityText)) ?? null;
    if (priorityText && !priority) {
      if (!unknownPriorities.has(searchKey(priorityText))) unknownPriorities.set(searchKey(priorityText), priorityText);
      reasons.push(notFound('La prioridad', priorityText));
    }

    const statusText = nameAt('status');
    const status = toStatus(statusText);
    if (status === null) {
      if (!unknownStatuses.has(searchKey(statusText))) unknownStatuses.set(searchKey(statusText), statusText);
      reasons.push(notFound('El estado', statusText));
    } else {
      const lacking = requiredTicketPermissions(null, { status }).filter((key) => !user.permissions.includes(key));
      reasons.push(...lacking.map(notAllowed));
    }

    // (A status that is not one is among the reasons already: it is named again for the compiler.)
    if (reasons.length || status === null) {
      rejected++;
      if (rejectedSample.length < REJECTED_SAMPLE) rejectedSample.push({ row: number, reasons });
      continue;
    }
    // Only now: a rejected row does not make a later one, with the same case, a duplicate of it.
    seen.add(key);
    for (const [catalog, name] of toAdd) catalog.want(name);

    rows.push({
      date: lastDate,
      // A column of its own, or the time written in the date cell. Unlike the date, it is not
      // taken from the row above.
      time: toTimeOnly(at('time')) ?? timeOfDateCell(at('date')),
      company: companyName,
      description,
      status,
      priority,
      module: module && !Array.isArray(module) ? module.fullName : null,
      assignees: assigneeNames,
      supportTypes: typeNames,
      note: cellText(at('note')).slice(0, TEXT_MAX) || null,
    });
  }

  const created = { companies: companies.toCreate, assignees: people.toCreate, supportTypes: types.toCreate };
  // In the preview too: it is where a person learns that a column is not the one they thought.
  for (const [names, what] of [[created.companies, 'empresas'], [created.assignees, 'responsables'], [created.supportTypes, 'tipos de soporte']] as const) {
    if (names.length <= MAX_NEW_NAMES) continue;
    throw new BadRequestException(
      `El archivo nombra ${names.length} ${what} que no existen y se pueden agregar hasta ${MAX_NEW_NAMES} a la vez. Revisa que esa columna tenga solo nombres.`,
    );
  }

  const result: ImportResult = {
    dryRun: options.dryRun,
    createMissing: options.createMissing,
    columns,
    totalRows: dataRows.length,
    skippedEmpty,
    duplicates,
    toCreate: rows.length,
    rejected,
    rejectedSample,
    unknown: {
      companies: companies.unknown,
      assignees: people.unknown,
      supportTypes: types.unknown,
      modules: [...unknownModules.values()],
      priorities: [...unknownPriorities.values()],
      statuses: [...unknownStatuses.values()],
    },
    created,
    sample: rows.slice(0, 5),
  };
  if (options.dryRun) return result;

  /** The row of this import in the audit, with the names it really added to the catalogs. */
  const completed = (newNames: ImportResult['created']): AuditEventOf<'import.completed'> => ({
    action: 'import.completed',
    details: { file: originalName(file), rows: result.totalRows, created: rows.length, rejected, duplicates, newNames },
  });
  // A real import without a case to store has nothing to add either: only rows to import add names.
  // With no change to go with, its row is written apart.
  if (!rows.length) {
    audit.recordDetached(completed(result.created));
    return result;
  }

  // Everything the import writes goes in the current space, and so do the numbers of its cases.
  const spaceId = currentSpaceId();
  // Read only for a sheet that gives priorities: they are what a deadline comes from. The hours of
  // its own space: each space has its own for each priority.
  const policies = rows.some((row) => row.priority) ? await prisma.slaPolicy.findMany({ where: { spaceId } }) : [];
  const slaHours = new Map(policies.map((policy) => [policy.priority, policy.hours]));
  const counterBlock = await reserveCounterBlock(prisma, spaceId, rows.length);

  // All or nothing: what the catalogs lacked and every case of the sheet go in one transaction.
  // Stored one by one, a failure halfway (a lost connection, the server stopping) left part of the
  // sheet in, with the companies it had added, and importing the file again skipped that part as
  // duplicates: nobody could tell which rows had gone in.
  const lacking = result.created;
  try {
    result.created = await prisma.tenantTransaction(async (tx) => {
      // The role the API connects as cuts any statement after 30 s (db-roles.ts), and a large sheet
      // on a slow server may need longer for one: its statements get the time of the whole import
      // instead, for this transaction only (set_config with true is SET LOCAL, as a parameter).
      await tx.$executeRaw`SELECT set_config('statement_timeout', ${IMPORT_STATEMENT_TIMEOUT}, true)`;
      // What the catalogs lacked joins them first, so the cases can point at it: one catalog after
      // the other, always in this order (see `addMissing`). The answer says what was really added.
      // The names added here are seen by nobody until the cases are stored too. They go in the space
      // of the cases, which can only point at entries of their own space.
      const created = {
        companies: await addMissing(companies, lacking.companies, {
          stored: () => tx.company.findMany(named),
          add: (names) =>
            tx.company.createManyAndReturn({ data: names.map((name) => ({ ...COMPANIES.newEntry(name), spaceId })), skipDuplicates: true, ...named }),
        }),
        // A name is all a responsible has: nobody becomes a user of the app by being named in a sheet.
        assignees: await addMissing(people, lacking.assignees, {
          stored: () => tx.assignee.findMany(named),
          add: (names) =>
            tx.assignee.createManyAndReturn({ data: names.map((name) => ({ ...ASSIGNEES.newEntry(name), spaceId })), skipDuplicates: true, ...named }),
        }),
        supportTypes: await addMissing(types, lacking.supportTypes, {
          stored: () => tx.supportType.findMany(named),
          add: (names) =>
            tx.supportType.createManyAndReturn({
              data: names.map((name) => ({ ...SUPPORT_TYPES.newEntry(name, { color: NEW_SUPPORT_TYPE_COLOR }), spaceId })),
              skipDuplicates: true,
              ...named,
            }),
        }),
      };
      await storeCases(tx, spaceId, rows, counterBlock, user.id, {
        company: (name) => companies.id(name),
        assignee: (name) => people.id(name),
        supportType: (name) => types.id(name),
        module: (fullName) => modules.id(fullName),
        slaHours: (priority) => slaHours.get(priority) ?? null,
      });
      await audit.record(tx, completed(created));
      return created;
    }, IMPORT_TRANSACTION);
  } catch (error) {
    // Out of time: Prisma has undone the transaction, nothing is in. Any other failure goes on to
    // PrismaExceptionFilter, which answers and logs it: a transaction that got no connection in time
    // too, a pool run out, which the log must show and a smaller file would not fix.
    if (outOfTime(error)) {
      logger.warn(`Una importación de ${rows.length} casos se pasó de su tiempo (${IMPORT_TRANSACTION.timeout} ms) y se deshizo; se respondió 503.`);
      throw new ServiceUnavailableException(
        'La importación tardó más de lo permitido y no se guardó nada: ningún caso ni ningún registro nuevo de los catálogos. ' +
          'Intenta de nuevo; si vuelve a pasar, divide el archivo en partes más pequeñas.',
      );
    }
    throw error;
  }
  return result;
}

/**
 * Adds to a catalog the names of the sheet that it lacked, and gives `catalog` the id of each.
 * The catalogs were read before the sheet was, and someone may have registered one of the names
 * since, or be registering it right now: the unique index of the catalog lets only one of the two
 * in. `add` skips a name whose key another entry has (`skipDuplicates`), after waiting for the
 * transaction that has just written it, if it has not ended yet. That entry is then read and used
 * as it is, as a person who finds the name registered would. Returns the names that were added,
 * in the order of the sheet.
 *
 * The names go in the order of their keys. Writing a key waits for whoever wrote it first and has
 * not ended: two imports that wanted two of the same names, each in the opposite order, would wait
 * for each other for ever (PostgreSQL would end one of them with an error). In one order, the one
 * that waits holds no name the other one has still to write. The catalogs go in one order too: see
 * `importSheet`.
 */
async function addMissing(
  catalog: NameCatalog,
  names: string[],
  table: {
    stored: () => Promise<CatalogEntry[]>;
    /** One statement for the names given, which skips one whose key another entry has. */
    add: (names: string[]) => Promise<CatalogEntry[]>;
  },
): Promise<string[]> {
  if (!names.length) return [];
  const inKeyOrder = names
    .map((name) => ({ name, key: searchKey(name) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((each) => each.name);
  const added: CatalogEntry[] = [];
  for (let from = 0; from < inKeyOrder.length; from += ROWS_AT_ONCE) added.push(...(await table.add(inKeyOrder.slice(from, from + ROWS_AT_ONCE))));
  const isAdded = new Set(added.map((entry) => searchKey(entry.name)));
  // The names that someone else registered: read now that they are in.
  const others = added.length < names.length ? await table.stored() : [];
  for (const entry of [...others, ...added]) catalog.add(entry.name, entry.id);
  return names.filter((name) => isAdded.has(searchKey(name)));
}
