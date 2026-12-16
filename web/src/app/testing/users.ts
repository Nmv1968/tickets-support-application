import type { Role, SessionAnswer, SessionUser, SpaceRole, User, UserRole } from '../core/api';
import { ROLE_PERMISSIONS } from '../core/auth';

/**
 * The roles of the space of the specs, as `GET /roles` answers them: the two every space has. Their
 * ids are not 1 and 2, which only the first space of an installation has.
 */
export const SPACE_ROLES: SpaceRole[] = [
  { id: 41, name: 'Administrador', systemKey: 'ADMIN', permissions: [...ROLE_PERMISSIONS.ADMIN] },
  { id: 42, name: 'Agente', systemKey: 'AGENT', permissions: [...ROLE_PERMISSIONS.AGENT] },
];

/** What a user carries of the role `key` of that space. */
export function userRole(key: Role): UserRole {
  const { id, name, systemKey } = SPACE_ROLES.find((role) => role.systemKey === key)!;
  return { id, name, systemKey };
}

/**
 * For specs: the user of the session as the server answers them, whole. Ana, an agent of the only
 * space there is. With `role`, what goes with that role comes with it: its name and its permissions.
 */
export function sessionUser(overrides: Partial<SessionUser> = {}): SessionUser {
  const role = overrides.role ?? 'AGENT';
  return {
    id: 1,
    username: 'ana',
    name: 'Ana',
    superadmin: false,
    mustChangePassword: false,
    space: { id: 1, slug: 'espacio-1', name: 'Espacio 1' },
    role,
    spaceRole: userRole(role),
    permissions: [...ROLE_PERMISSIONS[role]],
    viaSuperadmin: false,
    multiSpace: false,
    ...overrides,
  };
}

/** For specs: Ana in the space `slug` of an installation that has more than one, which the addresses and the requests then name. */
export function memberOf(slug: string, overrides: Partial<SessionUser> = {}): SessionUser {
  return sessionUser({ space: SPACES[slug], multiSpace: true, ...overrides });
}

/** For specs: Ana, logged in, before she chooses one of her spaces. */
export function withoutSpace(overrides: Partial<SessionUser> = {}): SessionUser {
  return sessionUser({ space: null, spaceRole: null, permissions: [], multiSpace: true, ...overrides, role: null });
}

/** For specs: what opening the session of `session` answers, the login and the change of an old token for the cookie. */
export function sessionAnswer({ multiSpace, ...user }: SessionUser): SessionAnswer & { space: SessionUser['space'] } {
  return { user, space: user.space, multiSpace };
}

/** Two spaces of an installation that has more than one. */
export const SPACES: Readonly<Record<string, { id: number; slug: string; name: string }>> = {
  norte: { id: 11, slug: 'norte', name: 'Equipo Norte' },
  sur: { id: 12, slug: 'sur', name: 'Equipo Sur' },
};

/** For specs: a user of the list of users, as whoever manages them reads it. Ana too, with a password and active. */
export function listedUser(overrides: Partial<User> = {}): User {
  const role = overrides.role ?? 'AGENT';
  return { id: 1, username: 'ana', name: 'Ana', superadmin: false, assistant: false, role, spaceRole: userRole(role), active: true, accountActive: true, accountEditable: true, canLogin: true, ...overrides };
}
