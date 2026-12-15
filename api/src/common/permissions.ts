import type { Permission, SystemRole } from '@prisma/client';

// The permissions of a role (docs/multi-tenant.md 4). The API and the web name each one by its key
// ('casos.ver'), which is also the text the database holds; the client of Prisma names them its own
// way (CASOS_VER, the enum Permission), and only what reads or writes SpaceRole.permissions sees that:
// `permissionKey` and `permissionValue` go from one to the other.

/** The 11 permissions: a fixed list, in the order the plan and the screens give them. */
export const PERMISSION_KEYS = [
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
] as const;

/** A permission as the API and the web name it. */
export type PermissionKey = (typeof PERMISSION_KEYS)[number];

/** The key of each permission of Prisma. A permission added to the schema does not compile until it is here. */
const KEY_OF: Readonly<Record<Permission, PermissionKey>> = {
  CASOS_VER: 'casos.ver',
  CASOS_EDITAR: 'casos.editar',
  CASOS_CERRAR: 'casos.cerrar',
  CASOS_ARCHIVAR: 'casos.archivar',
  CATALOGOS_EDITAR: 'catalogos.editar',
  USUARIOS_GESTIONAR: 'usuarios.gestionar',
  CONFIG_SLA: 'config.sla',
  CONFIG_IA: 'config.ia',
  IMPORTAR: 'importar',
  EXPORTAR: 'exportar',
  DASHBOARD_VER: 'dashboard.ver',
};

const VALUE_OF = Object.fromEntries(Object.entries(KEY_OF).map(([value, key]) => [key, value])) as Record<PermissionKey, Permission>;

/** The key of a permission as Prisma names it: CASOS_VER → 'casos.ver'. */
export const permissionKey = (value: Permission): PermissionKey => KEY_OF[value];

/** The permission of Prisma that `key` names, to write it in SpaceRole.permissions: 'casos.ver' → CASOS_VER. */
export const permissionValue = (key: PermissionKey): Permission => VALUE_OF[key];

/** The routes these permissions open answer the case they wrote, or read it: each one gives 'casos.ver' too (docs/multi-tenant.md 4). */
const NEED_TO_SEE_CASES: ReadonlySet<PermissionKey> = new Set(['casos.editar', 'casos.cerrar', 'casos.archivar', 'importar']);

/** `keys` with the permissions they imply, each once, in the order of PERMISSION_KEYS. */
export function normalizePermissions(keys: Iterable<PermissionKey>): PermissionKey[] {
  const given = new Set(keys);
  if ([...given].some((key) => NEED_TO_SEE_CASES.has(key))) given.add('casos.ver');
  return PERMISSION_KEYS.filter((key) => given.has(key));
}

/**
 * What each system role may do: an administrator, everything; an agent, what AGENT could in v1, which
 * is all but the users, the SLA, the reminders, the AI and the logo. It is here and not in
 * SpaceRole.permissions because no one may change the row of a system role (a trigger of
 * 20261215120000_roles_memberships): a permission given to one reaches every space with the update.
 */
export const SYSTEM_PERMISSIONS: Readonly<Record<SystemRole, readonly PermissionKey[]>> = {
  ADMIN: PERMISSION_KEYS,
  AGENT: ['casos.ver', 'casos.editar', 'casos.cerrar', 'casos.archivar', 'catalogos.editar', 'importar', 'exportar', 'dashboard.ver'],
};

/**
 * What `role` lets do, as keys and with what they imply: the one way to read the permissions of a
 * role. Those of a system role come from SYSTEM_PERMISSIONS, whatever its row says (it says none);
 * those of any other, from its row.
 */
export function rolePermissions(role: { systemKey: SystemRole | null; permissions: readonly Permission[] }): PermissionKey[] {
  return normalizePermissions(role.systemKey ? SYSTEM_PERMISSIONS[role.systemKey] : role.permissions.map(permissionKey));
}
