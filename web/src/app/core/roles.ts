import { inject } from '@angular/core';
import { Api } from './api';
import type { Permission, SpaceRole } from './api';
import { Live } from './live';
import { liveResource } from './loading';
import type { LiveResource } from './loading';
import { Toast } from './toast';
import { PERMISSION_GROUPS } from './ui';

// The rules of the roles that the API asks for (api/src/common/permissions.ts and api/src/users/managers.ts),
// for the screens not to offer what it would refuse.

/** The permissions a role has to have with `casos.ver`: what they let do is done on a case the person sees. */
export const NEED_TO_SEE_CASES: readonly Permission[] = ['casos.editar', 'casos.cerrar', 'casos.archivar', 'importar'];

/** `permissions` with the ones they need, each once, in the order the screens list them. */
export function withNeeded(permissions: readonly Permission[]): Permission[] {
  const all = new Set(permissions);
  if (permissions.some((permission) => NEED_TO_SEE_CASES.includes(permission))) all.add('casos.ver');
  return PERMISSION_GROUPS.flatMap((group) => group.permissions).filter((permission) => all.has(permission));
}

/** The roles of the space, for a field of a screen that lists them: read as it opens, and again when one of them changes elsewhere. */
export function rolesResource(): LiveResource<SpaceRole[]> {
  const api = inject(Api);
  const live = inject(Live);
  const toast = inject(Toast);
  return liveResource({ params: () => live.catalogs(), load: () => api.roles(), failed: (error) => toast.error(error) });
}

/** Who manages the roles and the users of a space, as their session says it (see Auth). */
interface Manager {
  isSpaceAdmin(): boolean;
  can(permission: Permission): boolean;
}

/**
 * Whether `me` may give the role to somebody, or change it, or change who has it: it lets do nothing that theirs
 * does not. Administrador lets do more than its permissions say (the logo, the audit), so only an
 * administrator and a superadmin reach it.
 */
export function withinReach(me: Manager, role: Pick<SpaceRole, 'systemKey' | 'permissions'>): boolean {
  return me.isSpaceAdmin() || (role.systemKey !== 'ADMIN' && role.permissions.every((permission) => me.can(permission)));
}
