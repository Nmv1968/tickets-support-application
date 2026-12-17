import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Priority, SystemRole, TicketStatus } from '@prisma/client';
import { plainText } from '../../common/plain-text';
import { STORABLE } from '../../common/validation';
import { PERMISSION_KEYS } from '../../common/permissions';
import type { PermissionKey } from '../../common/permissions';
import { isDateOnly, isTimeOnly } from '../../common/labels';
import { MAX_MINUTES } from '../../tickets/ticket-input';

/*
 * The package of a space (docs/multi-tenant.md 6.2): what `SpaceExporter` writes and `PackageSource` reads,
 * and the only place that says what it is. A package is a ZIP (ZIP64 when it needs it) with:
 *
 *   data/<Table>.jsonl          the rows of each table of `TABLES`, one JSON object per line, by their key
 *   attachments/<storedName>    the file of each attachment, as it is, without compressing it again
 *   attachments.jsonl           the name, size and sha256 of each of those files (`FileFacts`), one per line
 *   manifest.json               `Manifest`: the versions, the space, and the rows, size and sha256 of every
 *                               .jsonl above. Written last, read first, and small: it is read whole
 *
 * or that same ZIP encrypted with a passphrase (package-cipher.ts). Times are ISO 8601 in UTC with
 * milliseconds, days are YYYY-MM-DD, permissions are their keys ('casos.ver') and the JSON of a preference
 * is its text, as the database holds it.
 *
 * Everything of a space travels but what `NOT_IN_PACKAGE` names, with its reason: package-format.spec.ts
 * fails for a table or a column of the schema that is in neither. So, to add one to the schema: put it here,
 * raise `PACKAGE_MIGRATION` (the same spec asks for it), and read and write it in the exporter, in the
 * importer and, if v1 had it, in v1-source.ts. `PACKAGE_VERSION` goes up only when a reader of the version
 * before would misread the package: a column that is new has a `fallback`, which an older package gets.
 *
 * A reader trusts nothing of a package: names, sizes, hashes and the kind of every value are checked before
 * a row is written (package-source.ts), and a column it does not know is dropped.
 */

/** What the manifest of every package says it is. */
export const PACKAGE_FORMAT = 'soporte-space';

/** The version of this format. A package of a later one is refused. */
export const PACKAGE_VERSION = 1;

/**
 * The last migration whose data this format carries: the one of this version of the application
 * (package-format.spec.ts compares it with the folder of the migrations, as the role the API connects with
 * cannot read the table of them). A package of a later migration is refused.
 */
export const PACKAGE_MIGRATION = '20261217110000_notices';

/** The last migration of v1.0.0, the only version of v1 whose backups are read. */
export const V1_MIGRATION = '20261118090000_ticket_assignees';

/** The version of this application, as package.json has it: it goes into the manifest, for the texts of who reads it. */
export const appVersion = (): string => (JSON.parse(readFileSync(join(__dirname, '../../../package.json'), 'utf8')) as { version: string }).version;

export const MANIFEST = 'manifest.json';
/** The entry with what each file of `attachments/` is. Apart from the manifest: there is one per attachment. */
export const FILE_LIST = 'attachments.jsonl';
/** The entry with the rows of `table`. */
export const dataEntry = (table: TableName): string => `data/${table}.jsonl`;
/** The entry with the file of the attachment `storedName`. */
export const attachmentEntry = (storedName: string): string => `attachments/${storedName}`;

/** What a column holds, and so how it is written and checked. A `time` is a moment, a `date` a day, and an `hour` a time of day, HH:mm. */
type Kind = 'id' | 'count' | 'text' | 'bool' | 'time' | 'date' | 'hour' | 'json' | 'permissions' | 'enum';

interface Column {
  kind: Kind;
  null?: true;
  /** For an `id`: the table it names a row of, which comes before in `TABLES` (or is the same one). */
  of?: string;
  /** For an `enum`: its values. */
  values?: readonly string[];
  /** What a package made before the column existed is read with. */
  fallback?: unknown;
  /** The most characters of a `text`, a `json` or an `hour`, which always have a limit. The highest a `count` may be. The last year of a `time`. */
  max?: number;
}

/**
 * The highest number of a case that is read. The counter of the space goes on from it, and the column ends at
 * 2,147,483,647: a package that said so would leave a space where no case can be registered.
 */
export const LAST_NUMBER_MAX = 2_000_000_000;

/**
 * The most minutes spent in a case: the ones a person may write, and all that timers may add to them. Not the most the
 * column holds: from there a timer cannot be stopped, nor the case closed.
 */
const SPENT_MAX = 100 * MAX_MINUTES;

/** The largest file of an attachment that is read. The application takes 15 MB. */
const ATTACHMENT_MAX_BYTES = 64 * 1024 * 1024;

/** The longest slug and the longest name of a space (`CreateSpaceDto`). */
const SLUG_MAX = 40;
const SPACE_NAME_MAX = 80;

const id = { kind: 'id' } as const;
const count = { kind: 'count' } as const;
/**
 * A text of a case, or any other one. The application takes 5,000 characters at most (`TEXT_MAX`), and the text
 * its search box looks in has those and the name of the company, with up to three for a letter of some alphabets.
 * What is longer was made by hand: a few hundred take all the memory of the API, here or in a later export.
 */
const text = { kind: 'text', max: 20_000 } as const;
/**
 * A text of one line: a name, or the key of a row. The application takes 200 characters at most. These are far
 * more, and still fit in an index of PostgreSQL, which holds 2,704 bytes.
 */
const short = { kind: 'text', max: 500 } as const;
const bool = { kind: 'bool' } as const;
const time = { kind: 'time' } as const;
const date = { kind: 'date' } as const;
const ref = <T extends string>(of: T) => ({ kind: 'id', of }) as const;
const oneOf = <V extends string>(values: Record<string, V>) => ({ kind: 'enum', values: Object.values<V>(values) }) as const;
const orNull = <C extends Column>(column: C) => ({ ...column, null: true }) as const;

interface Table {
  /** The columns that name one row, in the order the rows travel in. */
  key: readonly string[];
  /** Other columns that no two rows of a space have alike, all null aside: the unique keys of the schema (package-format.spec.ts). */
  unique?: readonly (readonly string[])[];
  columns: Readonly<Record<string, Column>>;
}

/**
 * The tables of a package, in the order they are written and read: a row only names rows of the ones before
 * it, or of its own table. The names and the columns are those of the models of the schema.
 */
export const TABLES = {
  /** Who is or was in the space, and who wrote something in it. Not the whole account: see `NOT_IN_PACKAGE`. */
  User: {
    key: ['id'],
    unique: [['username']],
    columns: {
      id,
      username: short,
      name: short,
      /** Null unless the package includes passwords (`Manifest.includes.passwords`). */
      passwordHash: orNull(short),
      active: bool,
      isAssistant: bool,
      mustChangePassword: bool,
      createdAt: time,
    },
  },
  SpaceRole: {
    key: ['id'],
    unique: [['nameKey'], ['systemKey']],
    columns: { id, name: short, nameKey: short, systemKey: orNull(oneOf(SystemRole)), permissions: { kind: 'permissions' } },
  },
  Membership: { key: ['userId'], columns: { userId: ref('User'), roleId: ref('SpaceRole'), active: bool, removedAt: orNull(time), createdAt: time } },
  Company: { key: ['id'], unique: [['sortKey']], columns: { id, name: short, sortKey: short, active: bool, createdAt: time } },
  /** `userId`: the member a responsible is linked to, which a package made before the link does not have. */
  Assignee: {
    key: ['id'],
    unique: [['nameKey'], ['userId']],
    columns: { id, name: short, nameKey: short, userId: { ...orNull(ref('User')), fallback: null }, active: bool, createdAt: time },
  },
  SupportType: { key: ['id'], unique: [['nameKey']], columns: { id, name: short, nameKey: short, color: { kind: 'text', max: 7 }, active: bool, createdAt: time } },
  SystemModule: { key: ['id'], unique: [['parentId', 'nameKey']], columns: { id, name: short, nameKey: short, parentId: orNull(ref('SystemModule')), active: bool } },
  SlaPolicy: { key: ['priority'], columns: { priority: oneOf(Priority), hours: count } },
  /** The longest value is a logo, of some 700,000 characters (`LOGO_MAX_BYTES`). */
  Setting: { key: ['key'], columns: { key: short, value: { kind: 'text', max: 1_000_000 }, updatedAt: time } },
  /** Without its key, which never travels: the provider arrives inactive (docs/multi-tenant.md 6.2). */
  AiProviderConfig: { key: ['provider'], columns: { provider: short, baseUrl: orNull(short), model: orNull(short), active: bool, updatedAt: time } },
  Ticket: {
    key: ['id'],
    unique: [['number']],
    columns: {
      id,
      number: { kind: 'count', max: LAST_NUMBER_MAX },
      date,
      time: orNull({ kind: 'hour', max: 5 }),
      companyId: ref('Company'),
      description: text,
      searchText: text,
      status: oneOf(TicketStatus),
      priority: orNull(oneOf(Priority)),
      estimatedMinutes: orNull({ kind: 'count', max: MAX_MINUTES }),
      spentMinutes: { kind: 'count', max: SPENT_MAX },
      timerStartedAt: orNull(time),
      moduleId: orNull(ref('SystemModule')),
      dueAt: orNull(time),
      promisedDate: orNull(date),
      resolvedAt: orNull(time),
      aiGenerated: bool,
      customerReply: orNull(text),
      createdById: orNull(ref('User')),
      // Its deadline runs from here, up to a year. One after 9999 cannot be written, and the case could not be given a
      // priority. The other moments may be of any year: the spreadsheet of a case says them, typing mistakes too.
      createdAt: { kind: 'time', max: 2999 },
      lastActivityAt: time,
      updatedAt: time,
      archivedAt: orNull(time),
    },
  },
  TicketAssignee: { key: ['ticketId', 'assigneeId'], columns: { ticketId: ref('Ticket'), assigneeId: ref('Assignee') } },
  TicketSupportType: { key: ['ticketId', 'supportTypeId'], columns: { ticketId: ref('Ticket'), supportTypeId: ref('SupportType') } },
  TicketNote: { key: ['id'], columns: { id, ticketId: ref('Ticket'), text, searchText: text, authorId: orNull(ref('User')), createdAt: time } },
  Attachment: {
    key: ['id'],
    unique: [['storedName']],
    columns: { id, ticketId: ref('Ticket'), filename: text, storedName: short, mime: text, size: { kind: 'count', max: ATTACHMENT_MAX_BYTES }, createdAt: time },
  },
  TicketHistory: {
    key: ['id'],
    columns: { id, ticketId: ref('Ticket'), userId: orNull(ref('User')), field: text, oldValue: orNull(text), newValue: orNull(text), createdAt: time },
  },
  /** Of the users of the package only, and never the one that names an alert (`NOT_IN_PACKAGE`). At most what `PreferencesService` saves. */
  UserPreference: { key: ['userId', 'key'], columns: { userId: ref('User'), key: short, value: { kind: 'json', max: 10_000 }, updatedAt: time } },
} as const satisfies Record<string, Table>;

export type TableName = keyof typeof TABLES;

/** The tables, in their order. */
export const TABLE_NAMES = Object.keys(TABLES) as TableName[];

type ValueOf<C> = C extends { kind: 'id' | 'count' }
  ? number
  : C extends { kind: 'bool' }
    ? boolean
    : C extends { kind: 'permissions' }
      ? PermissionKey[]
      : C extends { kind: 'enum'; values: readonly (infer V)[] }
        ? V
        : string;

/** A row of `table` as it travels: numbers, texts, true or false, and null where the column allows it. */
export type RowOf<T extends TableName> = {
  -readonly [K in keyof (typeof TABLES)[T]['columns']]: (typeof TABLES)[T]['columns'][K] extends infer C ? ValueOf<C> | (C extends { null: true } ? null : never) : never;
};

/**
 * What of the schema a package leaves out, and why: a whole model, or columns of one that travels. The
 * column `spaceId` of every table is left out too: a package is of one space, and the rows get the id of the
 * space they are imported into.
 */
export const NOT_IN_PACKAGE: Readonly<Record<string, string | Readonly<Record<string, string>>>> = {
  Space: 'The slug, the name and the counter go in the manifest. The status is of the source, and logoHash is made again from the logo.',
  AuditLog: 'The audit is of the installation it was written in: the new space starts its own.',
  Alert: 'The alerts are of the installation that raised them.',
  Notice: 'The notices of the bell told the people of the source what happened there: in the new space, nobody assigned them anything yet.',
  InstanceSetting: 'It is of the installation, and not of a space.',
  User: {
    isSuperadmin: 'Nobody arrives with powers over the installation.',
    tokenVersion: 'It is of the sessions of the source.',
    // So does the preference `READ_KEY` of each one in the space (src/alerts/alert-reader.ts), which is left out of
    // UserPreference: here it would name another alert, and the bell would say nothing until that many had passed.
    alertsReadId: 'It names an alert of the source.',
  },
  AiProviderConfig: { apiKeyEnc: 'A key of AI never leaves its installation.' },
};

/** What the manifest says of one table, and of the list of the files. */
export interface TableFacts {
  rows: number;
  bytes: number;
  sha256: string;
}

/** A line of `FILE_LIST`: the file of one attachment. */
export interface FileFacts {
  /** `Attachment.storedName`. */
  name: string;
  bytes: number;
  sha256: string;
}

export interface Manifest {
  format: typeof PACKAGE_FORMAT;
  version: number;
  /** The version of the application that made it (`appVersion`). */
  app: string;
  /** The last migration of that version (`PACKAGE_MIGRATION`). */
  migration: string;
  createdAt: string;
  space: {
    slug: string;
    name: string;
    /** The highest number a case ever got: the next case of the new space takes the one after it. */
    lastTicketNumber: number;
  };
  /** What of the sensitive data it carries. Passwords only in an encrypted package. */
  includes: { passwords: boolean };
  tables: Record<TableName, TableFacts>;
  /** Of `FILE_LIST`: a line per attachment whose file was there when the package was made. The rows of the others travel without it. */
  attachments: TableFacts;
}

/** A package or a backup that is not one, or that this version cannot read. Its text is for the person who chose the file. */
export class PackageError extends Error {
  /** `code`, for who can do something about it: ask for the passphrase, or ask for it again. */
  constructor(
    message: string,
    readonly code: 'PASSPHRASE_REQUIRED' | 'PASSPHRASE_WRONG' | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PackageError';
  }
}

/**
 * Limits of what a reader accepts. Far above what the application makes (docs/multi-tenant.md 6.2 asks for
 * 50,000 cases and 2 GB of attachments), and there for a file made by hand.
 */
export interface PackageLimits {
  /** Entries of the ZIP. What is known of each one, some 500 bytes, is in memory. */
  entries: number;
  /** It is in memory whole, and small values take there many times what they do in the text. The one of the exporter has some 3 KB. */
  manifestBytes: number;
  /** A line of the text of a dump of v1, with its escapes: one of a table of some other program too. A row of a package has the limit of its table (`rowBytes`). */
  dumpLineBytes: number;
  tableBytes: number;
  attachmentBytes: number;
  /** Everything that is read, once it is out of the ZIP. */
  totalBytes: number;
  /** A row count per table. */
  rows: number;
  /** How many times smaller an entry may be in the ZIP than out of it, above `ratioFloor` bytes. Text reaches 20. */
  ratio: number;
  ratioFloor: number;
}

const MB = 1024 * 1024;

export const PACKAGE_LIMITS: Readonly<PackageLimits> = {
  entries: 500_000,
  manifestBytes: MB,
  dumpLineBytes: 16 * MB,
  tableBytes: 4096 * MB,
  attachmentBytes: ATTACHMENT_MAX_BYTES,
  totalBytes: 100 * 1024 * MB,
  rows: 2_000_000,
  ratio: 200,
  ratioFloor: 10 * MB,
};

/** The most bytes a character takes in JSON: one of control, as `\u001f`. */
const CHARACTER_BYTES = 6;

/** Room in a line for all that is not a text with a limit: the names of the columns, the numbers, the permissions, and a column of another version. */
const SPARE_BYTES = 64 * 1024;

/** The most bytes of a line of `data/<table>.jsonl`: any row that `checkedRow` takes fits in them, with each text as long as it may be. */
export function rowBytes(table: TableName): number {
  return Object.values<Column>(TABLES[table].columns).reduce((bytes, { kind, max = 0 }) => bytes + (kind === 'text' || kind === 'json' ? max * CHARACTER_BYTES : 0), SPARE_BYTES);
}

/** The same of `FILE_LIST`, whose lines have a name, a size and a hash. */
export const FILE_LINE_BYTES = SPARE_BYTES;

/**
 * The most values in a line of a package (`isFlat`): a case has 22, and the rest is for the columns of another
 * version. Parsed, a line of 16 MB of tiny objects took 650 MB of memory, and two of those ended the API.
 */
export const MAX_VALUES = 200;

const MAX_INT = 2_147_483_647;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isInt = (value: unknown, min: number, max = MAX_INT): value is number => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
const isText = (value: unknown, max = Infinity): value is string => typeof value === 'string' && value.length <= max && STORABLE.test(value);
// PostgreSQL has no year 0.
const ISO_TIME = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isTime = (value: unknown, lastYear = 9999): value is string => typeof value === 'string' && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value)) && Number(value.slice(0, 4)) <= lastYear;

function isJson(value: unknown): boolean {
  if (!isText(value)) return false;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

/** Whether `value` is one of `column`, its `max` aside (`over`). */
function fits(column: Column, value: unknown): boolean {
  if (value === null) return column.null === true;
  switch (column.kind) {
    case 'id':
      return isInt(value, 1);
    case 'count':
      return isInt(value, 0);
    case 'text':
      return isText(value);
    case 'bool':
      return typeof value === 'boolean';
    case 'time':
      return isTime(value, column.max);
    case 'date':
      // Any day a person may have written.
      return isDateOnly(value) && !value.startsWith('0000');
    case 'hour':
      return isTimeOnly(value);
    case 'json':
      return isJson(value);
    case 'permissions':
      return Array.isArray(value) && value.every((key) => (PERMISSION_KEYS as readonly unknown[]).includes(key));
    case 'enum':
      return (column.values ?? []).includes(value as string);
  }
}

/** What is wrong with a value of `column` that passes its `max`, or null. */
function over({ max }: Column, value: unknown): string | null {
  if (max === undefined) return null;
  if (typeof value === 'string' && value.length > max) return `un texto demasiado largo («${plainText(value, 40)}»)`;
  return typeof value === 'number' && value > max ? `un número demasiado alto (${value})` : null;
}

/**
 * `value`, one line of `data/<table>.jsonl` already parsed, as the row number `line` of its table: the known
 * columns only, each with a value of its kind. Throws `PackageError` for anything else. Written by hand and
 * not as a DTO of class-validator: a package has hundreds of thousands of these.
 */
export function checkedRow<T extends TableName>(table: T, value: unknown, line: number): RowOf<T> {
  const wrong = (what: string) => new PackageError(`El paquete está dañado: la fila ${line} de ${dataEntry(table)} ${what}.`);
  if (!isObject(value)) throw wrong('no es un objeto');
  const row: Record<string, unknown> = {};
  for (const [name, column] of Object.entries<Column>(TABLES[table].columns)) {
    const given = Object.hasOwn(value, name) ? value[name] : column.fallback;
    if (given === undefined) throw wrong(`no tiene «${name}»`);
    const tooMuch = over(column, given);
    if (tooMuch) throw wrong(`tiene ${tooMuch} en «${name}»`);
    if (!fits(column, given)) throw wrong(`tiene un valor que no vale en «${name}»`);
    row[name] = given;
  }
  return row as RowOf<T>;
}

/** The columns of `table` that name a row of another one, or of itself, with the table each one names. */
export function references(table: TableName): [column: string, of: TableName][] {
  return Object.entries<Column>(TABLES[table].columns).flatMap(([name, column]) => (column.of ? [[name, column.of as TableName] as [string, TableName]] : []));
}

/** The columns that no two rows of `table` have alike, and that an import compares. Its ids are compared on their own. */
export function uniqueKeys(table: TableName): (readonly string[])[] {
  const { key, unique = [] }: Table = TABLES[table];
  return [...(key[0] === 'id' ? [] : [key]), ...unique];
}

/** `value`, one line of `FILE_LIST` already parsed, the number `line`. Throws `PackageError` for one that is not. */
export function checkedFile(value: unknown, line: number): FileFacts {
  if (!isObject(value) || !isText(value.name, 500) || !isSize(value.bytes) || !isHash(value.sha256)) {
    throw new PackageError(`El paquete está dañado: la línea ${line} de ${FILE_LIST} no dice qué archivo es.`);
  }
  return { name: value.name, bytes: value.bytes, sha256: value.sha256 };
}

const SHA256 = /^[0-9a-f]{64}$/;
const MIGRATION = /^\d{14}_[a-z0-9_]{1,200}$/;
const NOT_A_PACKAGE = 'El archivo no es un paquete de Soporte: su manifiesto no se puede leer.';

/** The text a package of a later version is refused with. `app` is the version that made it. */
const tooNew = (app: string): string =>
  `El paquete se hizo con una versión más nueva de Soporte (la ${app}). Actualiza esta instalación a la ${app} o a una posterior para importarlo.`;

/**
 * The manifest of a package, from its text. Refuses with `PackageError` the one of another format, of a later
 * version of it or of a later migration, with the version that can read it, and one that is not complete.
 */
export function checkedManifest(content: string): Manifest {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new PackageError(NOT_A_PACKAGE);
  }
  if (!isObject(value) || value.format !== PACKAGE_FORMAT || !isInt(value.version, 1)) throw new PackageError(NOT_A_PACKAGE);
  const app = typeof value.app === 'string' && /^[0-9a-zA-Z.+-]{1,40}$/.test(value.app) ? value.app : 'que lo creó';
  if (value.version > PACKAGE_VERSION) throw new PackageError(tooNew(app));
  if (typeof value.migration !== 'string' || !MIGRATION.test(value.migration)) throw new PackageError(NOT_A_PACKAGE);
  if (value.migration > PACKAGE_MIGRATION) throw new PackageError(tooNew(app));

  const damaged = (what: string) => new PackageError(`El paquete está dañado: ${what} en su manifiesto.`);
  const { space, includes, tables, attachments } = value;
  if (!isTime(value.createdAt)) throw damaged('falta la fecha');
  if (!isObject(space) || !isText(space.slug) || !isText(space.name) || !isInt(space.lastTicketNumber, 0)) throw damaged('faltan los datos del espacio');
  // The console shows them with each step of the import.
  if (space.slug.length > SLUG_MAX || space.name.length > SPACE_NAME_MAX) throw damaged(`el espacio tiene un identificador de más de ${SLUG_MAX} caracteres, o un nombre de más de ${SPACE_NAME_MAX},`);
  if (space.lastTicketNumber > LAST_NUMBER_MAX) throw damaged(`el número del último caso (${space.lastTicketNumber}) es demasiado alto`);
  if (!isObject(includes) || typeof includes.passwords !== 'boolean') throw damaged('falta lo que incluye');
  if (!isObject(tables)) throw damaged('faltan las tablas');
  const factsOf = (fact: unknown, what: string): TableFacts => {
    if (!isObject(fact) || !isInt(fact.rows, 0) || !isSize(fact.bytes) || !isHash(fact.sha256)) throw damaged(`faltan los datos de ${what}`);
    return { rows: fact.rows, bytes: fact.bytes, sha256: fact.sha256 };
  };
  return {
    format: PACKAGE_FORMAT,
    version: value.version,
    app,
    migration: value.migration,
    createdAt: value.createdAt,
    space: { slug: space.slug, name: space.name, lastTicketNumber: space.lastTicketNumber },
    includes: { passwords: includes.passwords },
    tables: Object.fromEntries(TABLE_NAMES.map((table) => [table, factsOf(tables[table], table)])) as Record<TableName, TableFacts>,
    attachments: factsOf(attachments, 'los adjuntos'),
  };
}

const isSize = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isHash = (value: unknown): value is string => typeof value === 'string' && SHA256.test(value);
