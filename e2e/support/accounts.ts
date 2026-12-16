import { expect } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import type { Role, User } from './api';
import { queryJson, sqlInt } from './stack';

/**
 * The spaces, roles and memberships of an installation (docs/multi-tenant.md, phase 1D), as the API
 * answers them and as the database holds them. `support/api.ts` keeps the shapes of the v1, which the
 * API still answers inside these.
 */

/** The 11 permissions, which are those of an administrator and of a superadmin, in the order of the plan (docs/multi-tenant.md 1). */
export const ADMIN_PERMISSIONS = [
  'casos.ver',
  'casos.editar',
  'casos.cerrar',
  'casos.archivar',
  'catalogos.editar',
  'usuarios.gestionar',
  'config.sla',
  'config.ia',
  'importar',
  'exportar',
  'dashboard.ver',
];

/** What an agent could do in the v1, as permissions (docs/multi-tenant.md 4). */
export const AGENT_PERMISSIONS = ADMIN_PERMISSIONS.filter((key) => !['usuarios.gestionar', 'config.sla', 'config.ia'].includes(key));

/**
 * The only space of an installation of one team: the one the migration makes, with all the data of the
 * v1. In the suite "chromium" there are more, and it is where a test works unless it makes its own.
 */
export const FIRST_SPACE = { id: 1, slug: 'espacio-1', name: 'Espacio 1' };

/** The roles every space has, by the role of the v1 each one is. */
export const SYSTEM_ROLES: Readonly<Record<Role, string>> = { ADMIN: 'Administrador', AGENT: 'Agente' };

/** The role of a user in the space, as a session and the list of users give it. */
export interface UserRole {
  id: number;
  name: string;
  systemKey: Role | null;
}

/** A role of the space (GET /roles). */
export interface SpaceRole extends UserRole {
  permissions: string[];
}

/** Who is logged in (POST /auth/login and GET /auth/me). */
export interface SessionUser {
  id: number;
  username: string;
  name: string;
  superadmin: boolean;
  mustChangePassword: boolean;
  space: { id: number; slug: string; name: string } | null;
  role: Role | null;
  spaceRole: UserRole | null;
  permissions: string[];
  viaSuperadmin: boolean;
}

/** A user of the space, as whoever manages the users reads it (GET /users). */
export interface SpaceUser extends User {
  canLogin: boolean;
  superadmin: boolean;
  assistant: boolean;
  spaceRole: UserRole;
}

/** What a session of a member says in the first space, all but the ids: `role`, the one of the v1, names its role there. */
export function sessionOf(user: { username: string; name: string; role: Role; superadmin?: boolean }): Record<string, unknown> {
  const { username, name, role, superadmin = false } = user;
  return {
    id: expect.any(Number),
    username,
    name,
    superadmin,
    mustChangePassword: false,
    space: FIRST_SPACE,
    role,
    spaceRole: { id: expect.any(Number), name: SYSTEM_ROLES[role], systemKey: role },
    permissions: role === 'ADMIN' || superadmin ? ADMIN_PERMISSIONS : AGENT_PERMISSIONS,
    // A member of the space comes in as such, a superadmin too.
    viaSuperadmin: false,
  };
}

/** GET of the API with this token, in the space named or in the one that needs no choice; fails with its answer when it is refused. */
export async function getJson<T>(request: APIRequestContext, token: string, path: string, space?: string): Promise<T> {
  const response = await request.get(path, { headers: { Authorization: `Bearer ${token}`, ...(space && { 'X-Space': space }) } });
  expect(response.ok(), `${path} → ${response.status()} ${await response.text()}`).toBe(true);
  return (await response.json()) as T;
}

/** What the database holds of the spaces, their roles and who is in them. */
export interface StoredAccounts {
  spaces: { id: number; slug: string; name: string; status: string; deleted: boolean; isDefault: boolean }[];
  roles: { spaceId: number; name: string; systemKey: Role | null; permissions: string[] }[];
  /** By username. `active` is the state of the account in the whole installation; each membership has its own. */
  users: {
    username: string;
    active: boolean;
    superadmin: boolean;
    assistant: boolean;
    memberships: { spaceId: number; role: Role | null; active: boolean; removed: boolean }[];
  }[];
}

/** Read as the owner of the tables: the passwords stay out of what it answers. */
export async function storedAccounts(): Promise<StoredAccounts> {
  const stored = await queryJson<StoredAccounts>(
    `SELECT json_build_object(
      'spaces', (SELECT coalesce(json_agg(json_build_object(
          'id', s.id, 'slug', s.slug, 'name', s.name, 'status', s.status, 'deleted', s."deletedAt" IS NOT NULL,
          'isDefault', EXISTS (SELECT 1 FROM "InstanceSetting" i WHERE i.key = 'defaultSpaceId' AND i.value::text = s.id::text)
        ) ORDER BY s.id), '[]') FROM "Space" s),
      'roles', (SELECT coalesce(json_agg(json_build_object(
          'spaceId', r."spaceId", 'name', r.name, 'systemKey', r."systemKey", 'permissions', to_json(r.permissions)
        ) ORDER BY r."spaceId", r.name), '[]') FROM "SpaceRole" r),
      'users', (SELECT coalesce(json_agg(json_build_object(
          'username', u.username, 'active', u.active, 'superadmin', u."isSuperadmin", 'assistant', u."isAssistant",
          'memberships', (SELECT coalesce(json_agg(json_build_object(
              'spaceId', m."spaceId", 'role', r."systemKey", 'active', m.active, 'removed', m."removedAt" IS NOT NULL
            ) ORDER BY m."spaceId"), '[]') FROM "Membership" m JOIN "SpaceRole" r ON r.id = m."roleId" WHERE m."userId" = u.id)
        )), '[]') FROM "User" u))`.replace(/\s+/g, ' '),
  );
  // Sorted here: the order of the database and the one of this code could differ.
  stored.users.sort((a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1 : 0));
  return stored;
}

/** What `storedAccounts` answers in an installation of one team, from who is in it. */
export function oneTeam(users: { username: string; role: Role; active: boolean; superadmin?: boolean; assistant?: boolean }[]): StoredAccounts {
  return {
    spaces: [{ ...FIRST_SPACE, status: 'ACTIVE', deleted: false, isDefault: true }],
    // The permissions of these two come from the code of the API: their rows say none.
    roles: (['ADMIN', 'AGENT'] as const).map((systemKey) => ({ spaceId: FIRST_SPACE.id, name: SYSTEM_ROLES[systemKey], systemKey, permissions: [] })),
    users: users
      .map(({ username, role, active, superadmin = false, assistant = false }) => ({
        username,
        active,
        superadmin,
        assistant,
        memberships: [{ spaceId: FIRST_SPACE.id, role, active, removed: false }],
      }))
      .sort((a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1 : 0)),
  };
}

/**
 * Makes a user of a test a superadmin, or the assistant of the MCP server, with the password and the
 * spaces it has. In the database: the console makes an assistant only with a user and a password of its
 * own, and what a test of the rest of the API needs is no business of the console (`newSuperadmin` of
 * the fixtures goes through it). The ones of the .env are the ones the rest of the tests work with: a
 * test that tries to take an account over tries it on one of its own.
 */
export async function markUser(id: number, as: 'isSuperadmin' | 'isAssistant'): Promise<void> {
  const marked = await queryJson<number[]>(`WITH marked AS (UPDATE "User" SET "${as}" = true WHERE id = ${sqlInt(id)} RETURNING id) SELECT json_agg(id) FROM marked`);
  expect(marked).toEqual([id]);
}
