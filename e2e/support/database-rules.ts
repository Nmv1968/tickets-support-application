import { expect } from '@playwright/test';
import { FIRST_SPACE } from './accounts';
import { queryJson, queryJsonLines, refusal, sqlInt } from './stack';

/**
 * What the database of an installation keeps by itself (docs/multi-tenant.md, phases 1E and 1F), on the
 * stack as the API left it: each space sees only its rows, and the audit is never rewritten. How each
 * policy and each trigger works is in the tests of the API (rls.db-spec.ts and audit.db-spec.ts).
 */

/** The role the API of a stack connects as: none of them has APP_DB_USER. */
const API_ROLE = 'support_app';

/** A row of the audit, all but its date. */
export interface AuditRow {
  spaceId: number | null;
  spaceSlug: string | null;
  actorUserId: number | null;
  actorUsername: string;
  asSuperadmin: boolean;
  action: string;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
  userAgent: string | null;
}

/** The rows of the audit that meet this condition of SQL, in the order they were written. */
export function auditRows(where: string): Promise<AuditRow[]> {
  const columns = ['spaceId', 'spaceSlug', 'actorUserId', 'actorUsername', 'asSuperadmin', 'action', 'targetType', 'targetId', 'details', 'ip', 'userAgent'];
  const row = `json_build_object(${columns.map((column) => `'${column}', "${column}"`).join(', ')})`;
  return queryJson<AuditRow[]>(`SELECT coalesce(json_agg(${row} ORDER BY id), '[]') FROM "AuditLog" WHERE ${where}`);
}

/** How many rows of this space each table has, whatever tables there come to be: read past any filter. */
export async function rowsOf(spaceId: number): Promise<Record<string, number>> {
  const tables = await queryJson<string[]>(
    `SELECT json_agg(c.relname ORDER BY c.relname) FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'spaceId' AND NOT a.attisdropped WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')`,
  );
  const counted = tables.map((name) => `'${name}', (SELECT count(*) FROM "${name}" WHERE "spaceId" = ${sqlInt(spaceId)})`);
  return queryJson<Record<string, number>>(`SELECT json_build_object(${counted.join(', ')})`);
}

/** The tables that still have a row of this space. */
export async function tablesWithRowsOf(spaceId: number): Promise<string[]> {
  return Object.entries(await rowsOf(spaceId)).flatMap(([name, rows]) => (rows > 0 ? [name] : []));
}

/** A table that row-level security has to hold: every one with a "spaceId", which the database itself lists, and the one of the users. */
interface GuardedTable {
  table: string;
  bySpace: boolean;
  enabled: boolean;
  /** The owner of the tables is held too, when it is not a superuser. */
  forced: boolean;
  policies: number;
}

const GUARDED_TABLES = `SELECT json_agg(json_build_object('table', t.name, 'bySpace', t.by_space, 'enabled', t.enabled, 'forced', t.forced, 'policies', t.policies) ORDER BY t.name)
  FROM (
    SELECT c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
      EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'spaceId' AND NOT a.attisdropped) AS by_space,
      (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
  ) t WHERE t.by_space OR t.name = 'User'`.replace(/\s+/g, ' ');

/**
 * Row-level security is on in every table of a space and in the one of the users, and it holds the role
 * of the API: without a space it reads nothing of theirs, with one it reads all of it, and nothing of
 * it from another. Read by SQL as that role, so no filter of the API has a part in it.
 */
export async function expectSpacesApart(): Promise<void> {
  const tables = await queryJson<GuardedTable[]>(GUARDED_TABLES);
  expect(tables.map(({ table }) => table)).toEqual(expect.arrayContaining(['AuditLog', 'Membership', 'SpaceRole', 'Ticket', 'User']));
  expect(tables.filter(({ enabled, forced, policies }) => !enabled || !forced || policies === 0)).toEqual([]);

  const names = tables.filter(({ bySpace }) => bySpace).map(({ table }) => table);
  const rows = (filter = ''): string => `SELECT json_build_object(${names.map((name) => `'${name}', (SELECT count(*) FROM "${name}"${filter})`).join(', ')})`;
  const space = sqlInt(FIRST_SPACE.id);
  const other = sqlInt(FIRST_SPACE.id + 1);
  // One look at the same rows, whatever the other tests write meanwhile.
  const [stored, without, inside, outside] = await queryJsonLines<Record<string, number>>([
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
    rows(` WHERE "spaceId" = ${space}`),
    `SET LOCAL ROLE ${API_ROLE}`,
    rows(),
    `SET LOCAL app.space_id = '${space}'`,
    rows(),
    `SET LOCAL app.space_id = '${other}'`,
    rows(),
    'ROLLBACK',
  ]);
  const none = Object.fromEntries(names.map((name) => [name, 0]));
  expect(stored.Membership, 'los usuarios del espacio').toBeGreaterThan(0);
  expect(without, 'sin un espacio').toEqual(none);
  expect(inside, 'en su espacio').toEqual(stored);
  expect(outside, 'en otro espacio').toEqual(none);
}

/**
 * Nobody changes, deletes nor empties the audit: not the role of the API, and not the owner of the
 * tables either, even in a session that turns off the triggers that are not ENABLE ALWAYS.
 */
export async function expectAuditKept(): Promise<void> {
  // A row to try it on, undone with the rest: an audit may have none yet.
  const row = `INSERT INTO "AuditLog" ("spaceId", "actorUsername", "action") VALUES (${sqlInt(FIRST_SPACE.id)}, 'e2e', 'e2e.prueba')`;
  const asApi = [`SET LOCAL ROLE ${API_ROLE}`, `SET LOCAL app.space_id = '${sqlInt(FIRST_SPACE.id)}'`];
  for (const change of [`UPDATE "AuditLog" SET "actorUsername" = 'otro'`, 'DELETE FROM "AuditLog"', 'TRUNCATE "AuditLog"']) {
    for (const session of [[], ['SET LOCAL session_replication_role = replica']]) {
      const refused = await refusal([...session, row, change]);
      expect(refused, [...session, change].join('; ')).toEqual({ code: '23514', message: expect.stringContaining('La auditoría no se puede cambiar ni borrar') });
    }
    expect((await refusal([...asApi, row, change])).code, `${change}, con el rol del API`).toBe('42501');
  }
}
