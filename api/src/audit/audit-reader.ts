import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { allSpaces, asConsole } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { ANONYMOUS_ACTOR, SYSTEM_ACTOR } from './actions';

/** The rows of a page unless the query asks for others, and at most. */
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

/** The actions one query may name at most: more than there are. */
const MAX_ACTIONS = 200;

/** The largest id of a row: the one of a BIGINT. */
const MAX_ROW_ID = 2n ** 63n - 1n;
/** The largest one of a user or of a space: the one of an INTEGER. */
const MAX_INT_ID = 2 ** 31 - 1;

/** Who did it, as a query names them: a user, or one of the two that are none. */
export type ActorFilter = number | 'system' | 'anonymous';

/** What a page of the audit shows, as `parseAuditQuery` reads it. Null: whatever it is. */
export interface AuditQuery {
  from: Date | null;
  /** Not included. */
  to: Date | null;
  actor: ActorFilter | null;
  /** The codes of the actions, any of them. They may be ones this version does not know. */
  actions: string[] | null;
  /** Only the rows older than this one. */
  before: bigint | null;
  limit: number;
  /** Only in the console: the rows of one space, or the ones of none. */
  space: number | 'none' | null;
}

/** A moment, with its time zone: 2026-12-16T05:00:00.000Z. */
const MOMENT = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/;
const ACTION = /^[A-Za-z][A-Za-z0-9._]{0,99}$/;

/** The query string of the viewer. As in the list of cases, what is not valid counts as not sent. */
export function parseAuditQuery(query: Record<string, unknown>): AuditQuery {
  const text = (name: string): string => {
    const value: unknown = query[name];
    const first: unknown = Array.isArray(value) ? value[0] : value;
    return typeof first === 'string' ? first.trim() : '';
  };
  const moment = (name: string): Date | null => {
    const value = new Date(MOMENT.test(text(name)) ? text(name) : NaN);
    // Its time zone may take it out of the years of four digits, the only ones Prisma sends to the
    // database. NaN, for what is no date, is in none.
    const year = value.getUTCFullYear();
    return year >= 1 && year <= 9999 ? value : null;
  };
  const id = (value: string): number | null => (/^\d{1,10}$/.test(value) && Number(value) >= 1 && Number(value) <= MAX_INT_ID ? Number(value) : null);
  const actor = text('actor');
  const space = text('space');
  const before = /^\d{1,19}$/.test(text('before')) ? BigInt(text('before')) : null;
  const limit = /^\d{1,6}$/.test(text('limit')) ? Number(text('limit')) : 0;
  const actions = text('action')
    .split(',', MAX_ACTIONS)
    .filter((action) => ACTION.test(action));
  return {
    from: moment('from'),
    to: moment('to'),
    actor: actor === 'system' || actor === 'anonymous' ? actor : id(actor),
    actions: actions.length > 0 ? actions : null,
    before: before !== null && before <= MAX_ROW_ID ? before : null,
    limit: Math.min(limit || DEFAULT_PAGE, MAX_PAGE),
    space: space === 'none' ? space : id(space),
  };
}

/** A row of the audit, as the viewer reads it. */
export interface AuditRowDto {
  /** A text: the numbers of JavaScript do not reach as far as the ones of these rows. */
  id: string;
  createdAt: Date;
  action: string;
  actor: { id: number | null; username: string; asSuperadmin: boolean };
  /** `name`: the one an entry of a catalog has now, null for anything else and once it is gone. An edit keeps only what changed, which may not be its name. */
  target: { type: string; id: string; name: string | null } | null;
  /** As `AuditDetails` says of the action, without the hash of a name nobody has. */
  details: Record<string, unknown> | null;
  ip: string | null;
  userAgent: string | null;
}

export interface AuditPage<Row = AuditRowDto> {
  items: Row[];
  /** The `before` of the page that follows, null when this is the last one. */
  next: string | null;
}

/** A row in the console: with its space, by the name it has now. Null for one of the whole installation. */
export interface AdminAuditRowDto extends AuditRowDto {
  space: { id: number; slug: string; name: string } | null;
}

export interface AdminAuditPage extends AuditPage<AdminAuditRowDto> {
  /** What the table takes on the disk, its indexes included (docs/multi-tenant.md, Q17). */
  tableBytes: number;
}

/** Somebody the audit has rows of. `id` is null for the two that are no user. */
export interface AuditActorDto {
  id: number | null;
  username: string;
}

const ROW = {
  id: true,
  createdAt: true,
  action: true,
  actorUserId: true,
  actorUsername: true,
  asSuperadmin: true,
  targetType: true,
  targetId: true,
  details: true,
  ip: true,
  userAgent: true,
  spaceId: true,
  spaceSlug: true,
} satisfies Prisma.AuditLogSelect;
type Row = Prisma.AuditLogGetPayload<{ select: typeof ROW }>;

/** The names of the targets of a page, by `type:id`. */
type TargetNames = ReadonlyMap<string, string>;

/**
 * The viewer of the audit (docs/multi-tenant.md, phase 5): it only reads. A space reads its rows through
 * `TenantPrisma`, as any other data of it; the console, the ones of every space and of none.
 */
@Injectable()
export class AuditReader {
  constructor(private readonly prisma: TenantPrisma) {}

  /** A page of the rows of the space, the newest first. */
  async page(query: AuditQuery): Promise<AuditPage> {
    const { rows, next } = await this.read(whereOf(query), query.limit);
    const names = await this.namesOf(rows);
    return { items: rows.map((row) => rowDto(row, names)), next };
  }

  /** Who has rows in the space, by name: what the filter of the viewer offers. */
  actors(): Promise<AuditActorDto[]> {
    return this.actorsOf();
  }

  /** A page of the rows of every space and of the installation. */
  async consolePage({ space, ...query }: AuditQuery): Promise<AdminAuditPage> {
    const where = { ...whereOf(query), ...(space === null ? {} : { spaceId: space === 'none' ? null : space }) };
    const { rows, next, spaces, names } = await allSpaces(async () => {
      const page = await this.read(where, query.limit);
      const ids = [...new Set(page.rows.flatMap(({ spaceId }) => spaceId ?? []))];
      const spaces = await this.prisma.space.findMany({ where: { id: { in: ids } }, select: { id: true, slug: true, name: true } });
      return { ...page, spaces, names: await this.namesOf(page.rows) };
    });
    const spaceOf = ({ spaceId, spaceSlug }: Row): AdminAuditRowDto['space'] => {
      if (spaceId === null) return null;
      const slug = spaceSlug ?? String(spaceId);
      return spaces.find(({ id }) => id === spaceId) ?? { id: spaceId, slug, name: slug };
    };
    return { items: rows.map((row) => ({ ...rowDto(row, names), space: spaceOf(row) })), next, tableBytes: await this.tableBytes() };
  }

  consoleActors(): Promise<AuditActorDto[]> {
    return allSpaces(() => this.actorsOf());
  }

  /** The rows before one, by their key: the page 2000 costs the same as the first one. */
  private async read(where: Prisma.AuditLogWhereInput, limit: number): Promise<{ rows: Row[]; next: string | null }> {
    const rows = await this.prisma.auditLog.findMany({ where, select: ROW, orderBy: { id: 'desc' }, take: limit + 1 });
    const page = rows.slice(0, limit);
    return { rows: page, next: rows.length > limit ? String(page[limit - 1].id) : null };
  }

  private async namesOf(rows: readonly Row[]): Promise<TargetNames> {
    const read = async (type: string, find: (query: { where: { id: { in: number[] } }; select: { id: true; name: true } }) => Promise<{ id: number; name: string }[]>) => {
      const ids = new Set(rows.filter(({ targetType }) => targetType === type).map(({ targetId }) => Number(targetId)));
      const entries = ids.size > 0 ? await find({ where: { id: { in: [...ids] } }, select: { id: true, name: true } }) : [];
      return entries.map(({ id, name }): [string, string] => [`${type}:${id}`, name]);
    };
    const kinds = await Promise.all([
      read('company', (query) => this.prisma.company.findMany(query)),
      read('assignee', (query) => this.prisma.assignee.findMany(query)),
      read('supportType', (query) => this.prisma.supportType.findMany(query)),
      read('module', (query) => this.prisma.systemModule.findMany(query)),
    ]);
    return new Map(kinds.flat());
  }

  private async actorsOf(): Promise<AuditActorDto[]> {
    const groups = await this.prisma.auditLog.groupBy({ by: ['actorUserId', 'actorUsername'], _max: { id: true } });
    const actors = new Map<string, AuditActorDto>();
    // The last name of each, should a user ever have had two.
    for (const { actorUserId: id, actorUsername: username } of groups.sort((a, b) => Number((a._max.id ?? 0n) - (b._max.id ?? 0n)))) {
      actors.set(String(id ?? username), { id, username });
    }
    return [...actors.values()].sort((a, b) => a.username.localeCompare(b.username, 'es'));
  }

  private async tableBytes(): Promise<number> {
    const [{ bytes }] = await asConsole(() =>
      this.prisma.tenantTransaction((tx) => tx.$queryRaw<{ bytes: bigint }[]>`SELECT pg_total_relation_size('"AuditLog"'::regclass) AS bytes`),
    );
    return Number(bytes);
  }
}

function whereOf({ from, to, actor, actions, before }: Omit<AuditQuery, 'space'>): Prisma.AuditLogWhereInput {
  return {
    ...(before === null ? {} : { id: { lt: before } }),
    ...(from || to ? { createdAt: { gte: from ?? undefined, lt: to ?? undefined } } : {}),
    ...(actor === null ? {} : actorWhere(actor)),
    ...(actions ? { action: { in: actions } } : {}),
  };
}

const actorWhere = (actor: ActorFilter): Prisma.AuditLogWhereInput =>
  typeof actor === 'number' ? { actorUserId: actor } : { actorUserId: null, actorUsername: (actor === 'system' ? SYSTEM_ACTOR : ANONYMOUS_ACTOR).username };

function rowDto({ id, createdAt, action, actorUserId, actorUsername, asSuperadmin, targetType, targetId, details, ip, userAgent }: Row, names: TargetNames): AuditRowDto {
  return {
    id: String(id),
    createdAt,
    action,
    actor: { id: actorUserId, username: actorUsername, asSuperadmin },
    target: targetType !== null && targetId !== null ? { type: targetType, id: targetId, name: names.get(`${targetType}:${targetId}`) ?? null } : null,
    details: detailsDto(details),
    ip,
    userAgent,
  };
}

function detailsDto(details: Prisma.JsonValue): Record<string, unknown> | null {
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return null;
  return Object.fromEntries(Object.entries(details).filter(([name]) => name !== 'usernameHash'));
}
