import type { Priority } from '@prisma/client';
import type { PermissionKey } from '../common/permissions';
import type { TicketFilters } from '../tickets/ticket-filters';

// What the audit records (docs/multi-tenant.md 5): each action, and what its `details` say. A detail
// that is not in the shape of its action does not compile, so no service can put a password, a key or
// a text of a case in a row by passing the wrong object; `sanitizeDetails` checks the values again.
// A phase that adds an action adds it here, in `AuditDetails` and in `AUDIT_SCOPES`.

/** The fields a change touched, only those, as they were and as they are now. */
export interface Edited<Fields> {
  before: Partial<Fields>;
  after: Partial<Fields>;
}

/**
 * The name a failed login was tried with. Of a user that exists, the name. Of one that does not, never
 * the text, which may be anything somebody typed in the wrong box, a password included: its HMAC, the
 * same for the same name, and its length (`login-audit.ts`).
 */
export type AttemptedName = { username: string } | { usernameHash: string; usernameLength: number };

/**
 * Why a login failed. `no_space`: the password was right, and they are in no space they can work in, or
 * the login named one that is not there for them (or somebody ended their sessions at that very moment).
 */
export type LoginFailureReason = 'unknown_user' | 'inactive' | 'no_password' | 'wrong_password' | 'no_space';

/** A role of the space, as it was called then. */
export interface AuditRole {
  id: number;
  name: string;
}

/**
 * An entry of a catalog of names. `color`, of the support types. `userId` and `userName`, of the responsibles:
 * the user one is linked to, as they were called then, null for none.
 */
export interface CatalogEntry {
  name: string;
  active: boolean;
  color?: string;
  userId?: number | null;
  userName?: string | null;
}

/** A module, with the one it is inside of, as it was called then. */
export interface ModuleEntry {
  name: string;
  active: boolean;
  parent: { id: number; name: string } | null;
}

/** The catalogs of names that share `NamedCatalogService`. */
export type NamedCatalogEntity = 'company' | 'assignee' | 'supportType';

/** The events of the catalogs of names: the same shapes for the three, so their common service writes them. */
type NamedCatalogDetails = { [Entity in NamedCatalogEntity as `catalog.${Entity}.created`]: CatalogEntry } & {
  /** `reindexedCases`: how many cases got their search text again, when a company changed its name. */
  [Entity in NamedCatalogEntity as `catalog.${Entity}.updated`]: Edited<CatalogEntry> & { reindexedCases?: number };
} & { [Entity in NamedCatalogEntity as `catalog.${Entity}.deleted`]: CatalogEntry };

/** The settings of an AI provider that are not its key. */
export interface AiSettings {
  model: string | null;
  baseUrl: string | null;
  active: boolean;
}

/** What an import was made from: a package of this version, or a backup of v1 (docs/multi-tenant.md 6.2). */
export type ImportSourceKind = 'package' | 'v1';

/**
 * Why an import did not end: the API stopped in the middle of it (`restart`), somebody cancelled it, what it
 * read was not what the preview had checked (`invalid`), or anything else (`error`), which the log tells.
 */
export type ImportFailureReason = 'restart' | 'cancelled' | 'invalid' | 'error';

/**
 * Each action with the shape of its details, null for one that needs none: who, where and when are in
 * the columns of every row, and what it was done to in `target`.
 */
export interface AuditDetails extends NamedCatalogDetails {
  // The sessions.
  'auth.login_succeeded': null;
  'auth.login_failed': AttemptedName & { reason: LoginFailureReason };
  /** The events of the logins over the limit of a minute, only counted: `from` and `to` say which minute. */
  'auth.login_failed_summary': { from: string; to: string; knownUsers: number; unknownUsers: number; usernamesLocked: number; addressesBlocked: number };
  /** Once per lock, at the failed attempt that closes it. */
  'auth.username_locked': AttemptedName & { failures: number };
  /** Once per window of an address, at the failed login that reaches the limit. The address is in `ip`. */
  'auth.address_blocked': { failures: number };
  'auth.password_changed': null;
  /** The current password was not the right one. */
  'auth.password_change_failed': null;
  /** In the space they went in to: at a login that leads to it or when they choose it, and for a superadmin at the first request of each session there. */
  'auth.space_entered': { viaSuperadmin: boolean };

  // The users of the space. `passwordReset`: an administrator gave them another password, which is nowhere here.
  'users.created': { username: string; name: string; role: AuditRole };
  'users.updated': Edited<{ name: string }> & { username: string; passwordReset?: true };
  /** An administrator asked for a new user with a name somebody has already, maybe in another space: the 409 tells them so. */
  'users.create_conflict': { username: string };
  /** Put in the space from the console of the superadmin. */
  'memberships.added': { username: string; role: AuditRole };
  /** Taken out of it, from there or by who manages its users. */
  'memberships.removed': { username: string; role: AuditRole };
  'memberships.role_changed': { username: string; before: AuditRole; after: AuditRole };
  'memberships.deactivated': { username: string };
  /** `accountActivated`: their account was closed for the whole installation, and it opened it too. */
  'memberships.reactivated': { username: string; accountActivated?: true };

  // The roles the team makes, with their permissions as the API names them. Who has one is in the rows of the users.
  'roles.created': { name: string; permissions: PermissionKey[] };
  /** `name`: what it was called before the edit. Only the permissions that changed. */
  'roles.updated': Edited<{ name: string }> & { name: string; granted: PermissionKey[]; revoked: PermissionKey[] };
  'roles.deleted': { name: string; permissions: PermissionKey[] };

  // The accounts of the installation, from the console of the superadmin: the same one in every space.
  /** `assistant`: the user of the MCP server of a space. The spaces they are put in have their own `memberships.added`. */
  'user.created': { username: string; name: string; assistant?: true };
  'user.updated': Edited<{ name: string }> & { username: string };
  /** Another password, which is nowhere here. With a copy in each space they are in (`AuditService.record`). */
  'user.password_reset': { username: string };
  /** Out of every space, and their sessions over. */
  'user.deactivated': { username: string };
  'user.reactivated': { username: string };
  'superadmin.granted': { username: string };
  'superadmin.revoked': { username: string };

  // The spaces of the installation. Nothing of another space goes in the details: the space has a copy.
  'space.created': { slug: string; name: string };
  'space.renamed': Edited<{ name: string }> & { slug: string };
  'space.suspended': { slug: string; name: string };
  'space.reactivated': { slug: string; name: string };
  /** The one that is the default space from then on. The one before it is in the row before this one. */
  'space.default_changed': { slug: string; name: string };
  /** Closed for good, with what it had then. `space.purged` says when nothing of it was left. */
  'space.deleted': { slug: string; name: string; members: number; cases: number };
  /** By the API itself, once the rows of the space are gone: there is no space to keep a copy. */
  'space.purged': { slug: string; name: string };
  /** A whole copy of it went out in a file. `passwords`: with the hashes of the passwords of its users, only ever in an encrypted one. */
  'space.exported': { slug: string; name: string; encrypted: boolean; passwords: boolean; cases: number; attachments: number; missingFiles: number };
  /** `slug` and `name` are the ones of the new space. `from`: how the one in the package was called, null for v1, which had none. */
  'space.import_started': { slug: string; name: string; source: ImportSourceKind; from: string | null; cases: number; users: number };
  /** The accounts it made have their own `user.created`, and the ones it linked their `memberships.added`. */
  'space.import_completed': {
    slug: string;
    name: string;
    source: ImportSourceKind;
    from: string | null;
    cases: number;
    attachments: number;
    missingFiles: number;
    /** The files that do not weigh what the row of their attachment said. */
    damagedFiles: number;
    usersCreated: number;
    usersLinked: number;
  };
  /** What there was of the space goes: `space.purged` says when. */
  'space.import_failed': { slug: string; name: string; reason: ImportFailureReason };

  // The catalogs: the ones of names, above, and the modules, which are never deleted.
  'catalog.module.created': ModuleEntry;
  'catalog.module.updated': Edited<ModuleEntry>;

  // The settings of the space. Only the priorities whose hours changed.
  'config.sla.updated': Edited<Record<Priority, number>>;
  'config.reminders.updated': Edited<{ staleHours: number; promiseSoonDays: number }>;
  /** The versions of the logo (`Logo.version`), never its bytes. */
  'config.branding.logo_changed': { before: string | null; after: string };
  'config.branding.logo_removed': { before: string };
  /** `keyChange`: what happened to its key, never anything of it. `deactivatedProvider`: the one that stopped being the active one. */
  'config.ai.updated': Edited<AiSettings> & { provider: string; keyChange: 'set' | 'removed' | 'unchanged'; deactivatedProvider: string | null };

  // What goes in and out in files. An import that only checks the sheet is not recorded.
  'import.completed': {
    file: string;
    rows: number;
    created: number;
    rejected: number;
    duplicates: number;
    /** The names the import added to each catalog. */
    newNames: { companies: string[]; assignees: string[]; supportTypes: string[] };
  };
  'export.cases': { format: 'xlsx' | 'pdf'; filters: Omit<TicketFilters, 'page' | 'pageSize'>; count: number };
  'export.dashboard_report': { format: 'xlsx' | 'pdf'; period: { from: string | null; to: string | null }; archived: 'include' | 'exclude'; count: number };

  // The cases: the rest of what happens to one is in its own history, which goes with it.
  'ticket.deleted': { code: string };

  // What the start-up does with the accounts of the .env.
  /**
   * `how`: the account was made, an administrator's was marked, or a closed one was opened again. `inUse`: not by the
   * first start of the installation, nor the first one after the update from a version without superadmins (`SeedService`).
   */
  'seed.superadmin_restored': { username: string; how: 'created' | 'marked' | 'restored'; inUse?: true };
  /** What ended its sessions: the password of the .env, the role it had. `adopted`: it was the account of somebody else until then. */
  'seed.assistant_reset': { username: string; passwordReset: boolean; madeAgent: boolean; adopted: boolean };
}

export type AuditAction = keyof AuditDetails;

/**
 * Where the row of an action goes: `space`, the space of the work in progress, whose administrators see
 * it; `global`, no space, the whole installation; `both`, one of each, for what is done to a space from
 * outside of it.
 */
export const AUDIT_SCOPES: Readonly<Record<AuditAction, 'space' | 'global' | 'both'>> = {
  'auth.login_succeeded': 'global',
  'auth.login_failed': 'global',
  'auth.login_failed_summary': 'global',
  'auth.username_locked': 'global',
  'auth.address_blocked': 'global',
  'auth.password_changed': 'global',
  'auth.password_change_failed': 'global',
  'auth.space_entered': 'space',
  'users.created': 'space',
  'users.updated': 'space',
  'users.create_conflict': 'space',
  'memberships.added': 'space',
  'memberships.removed': 'space',
  'memberships.role_changed': 'space',
  'memberships.deactivated': 'space',
  'memberships.reactivated': 'space',
  'roles.created': 'space',
  'roles.updated': 'space',
  'roles.deleted': 'space',
  'user.created': 'global',
  'user.updated': 'global',
  'user.password_reset': 'global',
  'user.deactivated': 'global',
  'user.reactivated': 'global',
  'superadmin.granted': 'global',
  'superadmin.revoked': 'global',
  'space.created': 'both',
  'space.renamed': 'both',
  'space.suspended': 'both',
  'space.reactivated': 'both',
  'space.default_changed': 'both',
  'space.deleted': 'both',
  'space.purged': 'global',
  'space.exported': 'both',
  'space.import_started': 'both',
  'space.import_completed': 'both',
  'space.import_failed': 'both',
  'catalog.company.created': 'space',
  'catalog.company.updated': 'space',
  'catalog.company.deleted': 'space',
  'catalog.assignee.created': 'space',
  'catalog.assignee.updated': 'space',
  'catalog.assignee.deleted': 'space',
  'catalog.supportType.created': 'space',
  'catalog.supportType.updated': 'space',
  'catalog.supportType.deleted': 'space',
  'catalog.module.created': 'space',
  'catalog.module.updated': 'space',
  'config.sla.updated': 'space',
  'config.reminders.updated': 'space',
  'config.branding.logo_changed': 'space',
  'config.branding.logo_removed': 'space',
  'config.ai.updated': 'space',
  'import.completed': 'space',
  'export.cases': 'space',
  'export.dashboard_report': 'space',
  'ticket.deleted': 'space',
  'seed.superadmin_restored': 'global',
  'seed.assistant_reset': 'global',
};

/** What an action was done to: the kind of thing and its id (the code of a provider of AI, for one). */
export interface AuditTarget {
  type: 'user' | 'role' | 'company' | 'assignee' | 'supportType' | 'module' | 'ticket' | 'aiProvider' | 'space';
  id: number | string;
}

/** Who did it, for an event the context cannot say: a login, the start-up. */
export interface AuditActor {
  /** Null for who is no user, `SYSTEM_ACTOR` and `ANONYMOUS_ACTOR`. */
  id: number | null;
  username: string;
  asSuperadmin?: boolean;
}

/** The API itself: the start-up, a timer. */
export const SYSTEM_ACTOR: AuditActor = { id: null, username: 'system' };

/** Somebody who has not logged in: whoever fails a login is not the user they say they are. */
export const ANONYMOUS_ACTOR: AuditActor = { id: null, username: 'anonymous' };

/** The details of an action that has some, and none for one that does not. */
type DetailsOf<Action extends AuditAction> = AuditDetails[Action] extends null ? { details?: undefined } : { details: AuditDetails[Action] };

/** One event of each of `Action`: what a service tells `AuditService`. */
export type AuditEventOf<Action extends AuditAction> = {
  [One in Action]: {
    action: One;
    target?: AuditTarget;
    /** Who did it, when it is not who makes the request (`SpaceStore.actor`). */
    actor?: AuditActor;
    /** The event is written once, however many times it is told with the same key. */
    dedupeKey?: string;
  } & DetailsOf<One>;
}[Action];

/** Anything the audit records. */
export type AuditEvent = AuditEventOf<AuditAction>;
