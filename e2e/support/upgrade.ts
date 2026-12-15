import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Role } from './api';
import { E2E_DIR, PROJECT, STACK_ENV, UPGRADE_SNAPSHOT } from './env';

/** One user, as scripts/upgrade-invariants.sql lists them. */
export interface InvariantUser {
  username: string;
  name: string;
  role: Role;
  active: boolean;
  hasPassword: boolean;
}

/** The fingerprint of one case, as scripts/upgrade-invariants.sql lists them ("cases"). */
export interface InvariantCase {
  code: string;
  status: string;
  priority: string | null;
  company: string;
  /** "Parent > Child" for a submodule; null without a module. */
  module: string | null;
  /** md5 of what the case says in its own columns: description, dates, times, client reply, creator... (see the file). */
  contentMd5: string;
  assignees: string[];
  supportTypes: string[];
  notes: number;
  /** md5 of the text, author and date of its notes in order; null without notes. */
  notesMd5: string | null;
  history: number;
  /** md5 of its history in order: field, old and new value, who and when; null without history. */
  historyMd5: string | null;
  timerRunning: boolean;
  archived: boolean;
}

/** What scripts/upgrade-invariants.sql answers: what an update must keep of the data of a v1 (see the file). */
export interface Invariants {
  counts: Record<string, number>;
  tickets: string[];
  archived: string[];
  cases: InvariantCase[];
  sequences: Record<string, number | null>;
  attachments: { id: number; case: string; filename: string; storedName: string; mime: string; size: number }[];
  migrations: string[];
  users: InvariantUser[];
  sla: Record<string, number>;
  settings: Record<string, string>;
  preferences: { user: string; key: string; value: string }[];
  ai: { provider: string; active: boolean; model: string | null; baseUrl: string | null; hasKey: boolean }[];
  catalogs: Record<string, { name: string; active: boolean; color?: string }[]>;
}

/** e2e/.upgrade-<project>.json, written by `node scripts/stack.mjs upgrade` before the API of this checkout started. */
export interface UpgradeSnapshot {
  format: 1;
  project: string;
  takenAt: string;
  dump: { path: string; sha256: string };
  uploads: string;
  /** fixture.json of the dump, from e2e/; null for a copy of a real installation. */
  fixture: string | null;
  variant: string | null;
  invariants: Invariants;
  /** The files of the folder of the attachments: stored name → sha256. */
  files: Record<string, string>;
  /** What Configuración > IA shows of each stored key ("…" and its last 4 characters), as the APP_SECRET opened it. */
  ai: { provider: string; keyHint: string | null }[];
  /**
   * The sessions open before the update: username → login token, as the API of the v1 signs it (its
   * claim `role` included) with the version of the sessions the user had then. One per user with a password.
   */
  sessions: Record<string, string>;
}

/** The parts of e2e/fixtures/v1/fixture.json (scripts/fixture-v1.mjs) the suite reads. */
export interface Fixture {
  format: 1;
  dump: { file: string; sha256: string };
  appSecret: string;
  admin: { username: string; password: string; name: string };
  mcpUser: { username: string; password: string; name: string };
  migrations: string[];
  counts: Record<string, number>;
  sequences: Record<string, number>;
  tickets: { codes: string[]; deletedCodes: string[]; lastSequenceValue: number; nextCode: string; runningTimer: string[]; archived: string[] };
  /** `canLogin` as the list of users gives it: whether the user has a password, active or not. */
  users: { id: number; username: string; name: string; role: Role; active: boolean; canLogin: boolean; password: string | null }[];
  sla: Record<string, number>;
  reminders: { staleHours: number; promiseSoonDays: number };
  preferences: { username: string; key: string; value: string }[];
  logo: { mime: string; version: string; bytes: number; sha256: string };
  ai: { provider: string; apiKey: string; baseUrl: string | null; model: string | null; active: boolean }[];
  attachments: { id: number; ticketId: number; filename: string; storedName: string; mime: string; size: number; code: string; sha256: string }[];
  /** The SQL of each variant, which `stack.mjs upgrade --variant` applies to the restored backup. */
  variants: Record<string, string>;
  /** What each variant does to the backup, measured by fixture-v1.mjs on a restored copy (tryVariants). */
  variantEffects: Record<string, VariantEffect>;
}

/** What a variant of the fixture does to the backup. */
export interface VariantEffect {
  /** Rows it adds, by table; a table it does not add to is not here. */
  added: Record<string, number>;
  /** The last value of each sequence once it is applied, as `sequences` of the fixture. */
  sequences: Record<string, number>;
  /** The cases it adds, numbered one after another from `first` to `last`; absent when it adds none. */
  newCases?: { count: number; first: string; last: string };
}

/** The code of a case by its number, as the app writes it (api/src/common/labels.ts, ticketCode): SOP- and 5 digits or more. */
export const caseCode = (number: number): string => `SOP-${String(number).padStart(5, '0')}`;

/** The snapshot of this project, or null when the stack was not made by `npm run stack:upgrade`. */
export function readSnapshot(): UpgradeSnapshot | null {
  return existsSync(UPGRADE_SNAPSHOT) ? (JSON.parse(readFileSync(UPGRADE_SNAPSHOT, 'utf8')) as UpgradeSnapshot) : null;
}

/** The snapshot of this project; the suite "upgrade" has nothing to compare without it. */
export function upgradeSnapshot(): UpgradeSnapshot {
  const snapshot = readSnapshot();
  if (!snapshot) {
    throw new Error(
      `No existe ${UPGRADE_SNAPSHOT}: la suite "upgrade" corre sobre una pila hecha con "npm run stack:upgrade:v1" (en e2e/, con E2E_PROJECT=${PROJECT}).`,
    );
  }
  return snapshot;
}

/** The fixture the snapshot was taken from, or null for a real copy. */
export function snapshotFixture(snapshot: UpgradeSnapshot): Fixture | null {
  if (!snapshot.fixture) return null;
  const file = isAbsolute(snapshot.fixture) ? snapshot.fixture : join(E2E_DIR, snapshot.fixture);
  return JSON.parse(readFileSync(file, 'utf8')) as Fixture;
}

/** What scripts/upgrade-invariants.sql answers now, read with `node scripts/stack.mjs psql` on the stack of this project. */
export function currentInvariants(): Invariants {
  const result = spawnSync(process.execPath, [join(E2E_DIR, 'scripts', 'stack.mjs'), 'psql', '-q', '-A', '-t', '-f', join(E2E_DIR, 'scripts', 'upgrade-invariants.sql')], {
    cwd: E2E_DIR,
    env: { ...process.env, E2E_PROJECT: PROJECT },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`stack.mjs psql falló:\n${result.stderr}`);
  return JSON.parse(result.stdout) as Invariants;
}

/** A username as the API stores and looks it up (api/src/users/credentials.ts, loginName). */
const loginName = (username: string): string => username.trim().toLowerCase();

/** An administrator of the space who can log in (api/src/users/admins.ts, workingSpaceAdmin). */
export const canAdminister = (user: InvariantUser): boolean => user.role === 'ADMIN' && user.active && user.hasPassword;

/** The accounts of a v1 once the API of this checkout has started on them for the first time. */
export interface AccountsAfterStart {
  /** By username. The role and the active state are those of the membership of space 1. */
  users: InvariantUser[];
  /** The usernames marked as superadmin: the admin of the .env, or nobody. */
  superadmins: string[];
  /** The usernames marked as the assistant of the MCP server: that of the .env, or nobody. */
  assistants: string[];
  /** Whose sessions from before the update are over. */
  sessionsEnded: string[];
}

/**
 * The accounts as the first start of the API after the update leaves them, from how they were and the
 * .env of the stack: the table of seedSuperadmin and the rules of seedAssistantUser in
 * docs/multi-tenant.md 6.1 (api/src/seed.service.ts). The migration marks nobody, so this start always
 * looks for a superadmin.
 *   - With MCP_PASSWORD, the user of MCP_USERNAME is the assistant, an agent with that password; made
 *     if missing. Its sessions end only if its role or its password had to be put back: the password of
 *     the backup is not known here, and it is taken as the one of the .env, as it is in the fixture.
 *   - The user of ADMIN_USERNAME, when it is an administrator who can log in, is the superadmin and
 *     its sessions go on. Missing, it is made with ADMIN_PASSWORD, as superadmin and administrator.
 *     In any other state it stays as it was while another administrator can log in, and then nobody is
 *     the superadmin; when none can, it becomes the superadmin and an active administrator, with its
 *     own password if it had one and with ADMIN_PASSWORD (and ADMIN_NAME) if not, and its sessions end.
 *     Without ADMIN_PASSWORD, what needs it is not done.
 * Nothing else of a user changes.
 */
export function accountsAfterStart(before: InvariantUser[], env: Readonly<Record<string, string>> = STACK_ENV): AccountsAfterStart {
  const users = before.map((user) => ({ ...user }));
  const superadmins: string[] = [];
  const assistants: string[] = [];
  const sessionsEnded: string[] = [];

  if (env.MCP_PASSWORD) {
    const username = loginName(env.MCP_USERNAME || 'claude');
    const assistant = users.find((user) => user.username === username);
    if (!assistant) users.push({ username, name: env.MCP_NAME || 'Claude', role: 'AGENT', active: true, hasPassword: true });
    else {
      if (assistant.role !== 'AGENT' || !assistant.hasPassword) sessionsEnded.push(username);
      Object.assign(assistant, { role: 'AGENT', hasPassword: true });
    }
    assistants.push(username);
  }

  const username = loginName(env.ADMIN_USERNAME || 'admin');
  const admin = users.find((user) => user.username === username);
  const fromEnv = { name: env.ADMIN_NAME || 'Administrador', hasPassword: true };
  if (!admin) {
    if (env.ADMIN_PASSWORD) {
      users.push({ username, role: 'ADMIN', active: true, ...fromEnv });
      superadmins.push(username);
    }
  } else if (canAdminister(admin)) {
    superadmins.push(username);
  } else if (!users.some(canAdminister) && (admin.hasPassword || env.ADMIN_PASSWORD)) {
    Object.assign(admin, { role: 'ADMIN', active: true, ...(admin.hasPassword ? {} : fromEnv) });
    superadmins.push(username);
    sessionsEnded.push(username);
  }

  users.sort((a, b) => (a.username < b.username ? -1 : a.username > b.username ? 1 : 0));
  return { users, superadmins, assistants, sessionsEnded };
}

/** The users of `accountsAfterStart`, for what does not look at the marks nor at the sessions. */
export function usersAfterStart(before: InvariantUser[], env: Readonly<Record<string, string>> = STACK_ENV): InvariantUser[] {
  return accountsAfterStart(before, env).users;
}

/**
 * Someone of the fixture who can administer after the start-up, with the password to log in: the
 * admin of the .env when it still can (no variant, or `no-active-admin`, where the start-up makes it
 * one again), the other administrator of the fixture when not (`env-admin-inactive`, `env-admin-agent`).
 */
export function fixtureAdmin(fixture: Fixture, snapshot: UpgradeSnapshot): { username: string; password: string; name: string } {
  const able = new Set(usersAfterStart(snapshot.invariants.users).filter(canAdminister).map((user) => user.username));
  const candidates = [fixture.admin, ...fixture.users.flatMap((user) => (user.password ? [{ username: user.username, password: user.password, name: user.name }] : []))];
  const found = candidates.find((user) => able.has(user.username));
  if (!found) throw new Error(`Ningún usuario del fixture puede administrar después del arranque (variante: ${snapshot.variant ?? 'ninguna'}).`);
  return found;
}
