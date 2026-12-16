import type { AdminAssistant, AdminMembership, AdminSpace, AdminUser, AdminUsersPage } from '../core/admin-api';
import type { Role } from '../core/api';
import { SPACES, userRole } from './users';

/*
 * For specs of the console: what its API answers (api/src/admin/admin.dto.ts), about the two spaces of
 * testing/users.ts.
 */

/** A space of the list. Equipo Norte is the default one. */
export function adminSpace(slug: string, overrides: Partial<AdminSpace> = {}): AdminSpace {
  return { ...SPACES[slug], status: 'ACTIVE', createdAt: '2026-11-03T15:00:00.000Z', suspendedAt: null, isDefault: slug === 'norte', deleting: false, members: 3, cases: 42, ...overrides };
}

/** What a user is in the space `slug`. */
export function membership(slug: string, key: Role = 'AGENT', overrides: Partial<AdminMembership> = {}): AdminMembership {
  return { space: { ...SPACES[slug], status: 'ACTIVE' }, role: userRole(key), active: true, ...overrides };
}

/** A user of the installation. Luis, an agent of Equipo Norte. */
export function adminUser(overrides: Partial<AdminUser> = {}): AdminUser {
  return {
    id: 7,
    username: 'luis',
    name: 'Luis Mora',
    active: true,
    canLogin: true,
    superadmin: false,
    assistant: false,
    mustChangePassword: false,
    createdAt: '2026-11-03T15:00:00.000Z',
    memberships: [membership('norte')],
    ...overrides,
  };
}

/** A page of the list of users, with everyone there is unless `total` says there are more. */
export function usersPage(items: AdminUser[], overrides: Partial<AdminUsersPage> = {}): AdminUsersPage {
  return { items, total: items.length, page: 1, pageSize: 50, ...overrides };
}

/** The space `slug` in the list of assistants, without one. */
export function assistantEntry(slug: string, overrides: Partial<AdminAssistant> = {}): AdminAssistant {
  return { space: { ...SPACES[slug], status: 'ACTIVE', isDefault: slug === 'norte' }, fromEnv: false, assistant: null, suggestedUsername: `asistente-${slug}`, ...overrides };
}
